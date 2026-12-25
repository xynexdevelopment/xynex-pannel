/* Real Docker / Podman smoke test.  Run it ON THE HOST that will run customer servers:

     npm run smoke:docker                       # core checks (~1 min, pulls alpine once)
     npm run smoke:docker -- --strict-caps      # also verify CONTAINER_CAP_DROP_STRICT behaviour
     npm run smoke:docker -- --minecraft        # + boot a real itzg/minecraft-server under the hardened profile

   It uses the SAME socket detection and the SAME option builders as the panel (runtimeHardening, buildResourceLimits,
   buildPortConfig, validateMountPaths), so a pass means the daemon really accepts and enforces what the panel sends -
   not what a unit test assumed. It only creates and removes containers it created itself (label xynex-smoke).

   Exit code: 0 all good (warnings allowed) | 1 at least one FAIL | 2 no container runtime reachable. */
import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import { docker, engineMode, buildResourceLimits, buildPortConfig } from "../src/server/services/docker";
import { runtimeHardening, validateMountPaths } from "../src/server/utils/containerSecurity";
import {
  Row, Status, checkCapabilities, decodeCaps, exitCodeFor, formatReport, parseCgroupNumber, parseProcStatus,
} from "./lib/smokeHelpers";

const args = new Set(process.argv.slice(2));
const STRICT = args.has("--strict-caps");
const MINECRAFT = args.has("--minecraft");
const KEEP = args.has("--keep");
const IMAGE = process.env.SMOKE_IMAGE || "alpine:3.20";
const RUN = `${Date.now().toString(36)}`;
const rows: Row[] = [];
const created: any[] = [];

const record = (name: string, status: Status, detail: string) => {
  rows.push({ name, status, detail });
  console.log(`${status.padEnd(4)}  ${name}  ${detail}`);
};

async function ensureImage(image: string) {
  try { await docker.getImage(image).inspect(); return; } catch { /* not present */ }
  console.log(`pulling ${image} ...`);
  await new Promise<void>((resolve, reject) => {
    docker.pull(image, (err: any, stream: any) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (e: any) => (e ? reject(e) : resolve()));
    });
  });
}

type Ctx = { container: any; exec: (cmd: string[]) => Promise<{ code: number; out: string }>; warnings: string[] };

async function withContainer(
  label: string,
  opts: { hostConfig: Record<string, any>; cmd?: string[]; env?: string[]; exposed?: Record<string, {}>; image?: string },
  fn: (c: Ctx) => Promise<void>,
) {
  const container = await docker.createContainer({
    Image: opts.image ?? IMAGE,
    name: `xynex-smoke-${RUN}-${label}`,
    Cmd: opts.cmd ?? ["sh", "-c", "sleep 300"],
    Env: opts.env,
    ExposedPorts: opts.exposed,
    Labels: { "xynex-smoke": RUN },
    HostConfig: opts.hostConfig,
  } as any);
  created.push(container);
  const warnings: string[] = (container as any).Warnings || (container as any).warnings || [];
  await container.start();
  const exec = async (cmd: string[]) => {
    const e = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream: NodeJS.ReadableStream = await e.start({ hijack: true, stdin: false });
    let out = "";
    await new Promise<void>((resolve) => {
      const sink = { write: (b: Buffer) => { out += b.toString("utf8"); } } as any;
      docker.modem.demuxStream(stream, sink, sink);
      stream.on("end", () => resolve());
      stream.on("close", () => resolve());
    });
    const info = await e.inspect();
    return { code: info.ExitCode ?? -1, out: out.trim() };
  };
  try { await fn({ container, exec, warnings }); }
  finally {
    if (!KEEP) await container.remove({ force: true }).catch(() => undefined);
  }
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, "0.0.0.0", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  s.on("error", reject);
});
const canConnect = (port: number, timeoutMs = 4000) => new Promise<boolean>((resolve) => {
  const sock = net.connect({ host: "127.0.0.1", port });
  const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
  sock.setTimeout(timeoutMs, () => done(false));
  sock.on("connect", () => done(true));
  sock.on("error", () => done(false));
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); }
  catch (e: any) { record(name, "FAIL", `threw: ${e?.message || e}`); }
}

/** cgroup v2 first, then v1. */
const cg = async (ctx: Ctx, v2: string, v1: string) => {
  for (const f of [v2, v1]) {
    const r = await ctx.exec(["sh", "-c", `cat ${f} 2>/dev/null`]);
    if (r.code === 0 && r.out) return r.out;
  }
  return null;
};

async function main() {
  console.log(`XyneX Docker smoke test  (panel engine detection: ${engineMode}, image: ${IMAGE})\n`);
  try { await docker.ping(); }
  catch (e: any) {
    console.error(`No container runtime reachable (${e?.message || e}). Start Docker/Podman or set DOCKER_SOCKET_PATH, then re-run.`);
    process.exit(2);
  }
  const info: any = await docker.info();
  record("daemon", "INFO", `${info.Name} - ${info.ServerVersion}, cgroup v${info.CgroupVersion || "1"}, ${info.NCPU} CPUs, rootless=${(info.SecurityOptions || []).some((o: string) => o.includes("rootless"))}`);
  record("daemon security", "INFO", (info.SecurityOptions || []).join(", ") || "none reported");
  if (engineMode !== "docker") record("panel engine", "WARN", `the panel itself would use "${engineMode}" on this machine - check the socket path the panel can see`);
  await ensureImage(IMAGE);

  const hardening = runtimeHardening({ ...(STRICT ? { CONTAINER_CAP_DROP_STRICT: "true" } : {}) });
  const limits = buildResourceLimits({ ram: 0.25, cpu: 50, swap: 0, cpuPinning: "0", blockIoWeight: 500, oomKiller: true });

  /* 1 ─ the options the panel generates are accepted, and the daemon's own inspect output reflects them */
  await check("limits+hardening accepted", async () => {
    await withContainer("opts", { hostConfig: { ...limits, ...hardening } }, async ({ container, warnings }) => {
      const hc = (await container.inspect()).HostConfig;
      const problems: string[] = [];
      const eq = (what: string, got: any, want: any) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); };
      eq("Memory", hc.Memory, limits.Memory);
      eq("MemorySwap", hc.MemorySwap, limits.MemorySwap);
      eq("NanoCpus", hc.NanoCpus, limits.NanoCpus);
      eq("CpusetCpus", hc.CpusetCpus, "0");
      eq("PidsLimit", hc.PidsLimit, hardening.PidsLimit);
      eq("Privileged", hc.Privileged, false);
      if (!(hc.SecurityOpt || []).some((s: string) => s.startsWith("no-new-privileges"))) problems.push("SecurityOpt lacks no-new-privileges");
      const dropped = (hc.CapDrop || []).map((c: string) => c.replace(/^CAP_/, "").toUpperCase());
      for (const c of hardening.CapDrop) if (!dropped.includes(c)) problems.push(`CapDrop lacks ${c}`);
      if (hc.BlkioWeight !== limits.BlkioWeight) problems.push(`BlkioWeight: got ${hc.BlkioWeight}, want ${limits.BlkioWeight} (kernel may lack the io controller)`);
      record("limits+hardening accepted", problems.length ? "FAIL" : "PASS", problems.length ? problems.join("; ") : "daemon reports every option as applied");
      // Docker returns kernel-capability warnings on create; they mean a limit is NOT enforced.
      if (warnings.length) record("daemon warnings on create", "WARN", warnings.join(" | "));
    });
  });

  /* 2 ─ what the container can actually do (measured from inside) */
  await check("in-container enforcement", async () => {
    await withContainer("inside", { hostConfig: { ...limits, ...hardening } }, async (ctx) => {
      const st = parseProcStatus((await ctx.exec(["cat", "/proc/self/status"])).out);
      record("no-new-privileges", st.noNewPrivs === 1 ? "PASS" : "FAIL", `NoNewPrivs=${st.noNewPrivs}`);

      if (st.capEff) {
        const eff = decodeCaps(st.capEff);
        const res = checkCapabilities(eff, hardening.CapDrop, ["CHOWN", "SETUID", "SETGID", "KILL"]);
        record("capabilities", res.ok ? "PASS" : "FAIL", res.ok ? `effective: ${[...eff].sort().join(",")}` : res.problems.join("; "));
      } else record("capabilities", "FAIL", "could not read CapEff");

      const nofile = (await ctx.exec(["sh", "-c", "ulimit -n"])).out;
      record("open-file limit", Number(nofile) === hardening.Ulimits[0].Soft ? "PASS" : "FAIL", `ulimit -n = ${nofile}, expected ${hardening.Ulimits[0].Soft}`);

      const mem = await cg(ctx, "/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes");
      const memN = mem === null ? null : parseCgroupNumber(mem);
      record("memory limit enforced", memN === limits.Memory ? "PASS" : memN === null ? "WARN" : "FAIL", `cgroup says ${mem ?? "unreadable"}, expected ${limits.Memory}`);

      const swap = await cg(ctx, "/sys/fs/cgroup/memory.swap.max", "/sys/fs/cgroup/memory/memory.memsw.limit_in_bytes");
      record("swap disabled", swap === null ? "WARN" : (swap.trim() === "0" || Number(swap) === limits.Memory) ? "PASS" : "FAIL", `cgroup says ${swap ?? "unreadable (kernel may lack swap accounting - then the swap setting is NOT enforced)"}`);

      const cpuMax = await cg(ctx, "/sys/fs/cgroup/cpu.max", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
      record("cpu limit enforced", cpuMax === null ? "WARN" : /^50000( 100000)?$/.test(cpuMax.trim()) ? "PASS" : "FAIL", `cgroup says ${cpuMax ?? "unreadable"}, expected a 50% quota`);

      const pids = await cg(ctx, "/sys/fs/cgroup/pids.max", "/sys/fs/cgroup/pids/pids.max");
      record("pid limit enforced", pids === null ? "WARN" : Number(pids) === hardening.PidsLimit ? "PASS" : "FAIL", `cgroup says ${pids ?? "unreadable"}, expected ${hardening.PidsLimit}`);

      const cpus = (await ctx.exec(["sh", "-c", "grep Cpus_allowed_list /proc/self/status"])).out;
      record("cpu pinning", /:\s*0\s*$/.test(cpus) ? "PASS" : "FAIL", cpus || "unreadable");
    });
  });

  /* 3 ─ a fork bomb must hit the PID limit instead of taking the host down */
  await check("fork bomb contained", async () => {
    const small = runtimeHardening({ CONTAINER_PIDS_LIMIT: "64" });
    await withContainer("forks", { hostConfig: { ...small } }, async (ctx) => {
      const r = await ctx.exec(["sh", "-c", 'for i in $(seq 1 300); do (sleep 20 &) 2>/dev/null; done; sleep 1; ls /proc | grep -c "^[0-9]"']);
      const n = Number(r.out.split("\n").pop());
      record("fork bomb contained", n > 0 && n <= 70 ? "PASS" : "FAIL", `tried to start 300 processes with PidsLimit=64, ${n} exist`);
    });
  });

  /* 4 ─ opt-in read-only root filesystem */
  await check("read-only rootfs", async () => {
    const ro = runtimeHardening({ CONTAINER_READONLY_ROOTFS: "true" });
    await withContainer("ro", { hostConfig: { ...ro } }, async (ctx) => {
      const w = await ctx.exec(["sh", "-c", "touch /should-fail 2>&1"]);
      const t = await ctx.exec(["sh", "-c", "touch /tmp/ok && echo yes"]);
      record("read-only rootfs (opt-in)", w.code !== 0 && t.out.includes("yes") ? "PASS" : "FAIL", `write to / exit=${w.code}, write to /tmp: ${t.out || "failed"}`);
    });
  });

  /* 5 ─ primary + additional allocation ports are really published */
  await check("additional ports published", async () => {
    const p1 = await freePort(); const p2 = await freePort();
    const ports = buildPortConfig({ port: p1, additionalAllocations: [{ id: "x", ip: "0.0.0.0", port: p2 }] });
    await withContainer("ports", {
      hostConfig: { ...hardening, PortBindings: ports.PortBindings }, exposed: ports.ExposedPorts,
      cmd: ["sh", "-c", `(nc -lk -p ${p1} >/dev/null 2>&1 &) ; (nc -lk -p ${p2} >/dev/null 2>&1 &) ; sleep 300`],
    }, async () => {
      await sleep(1500);
      const [a, b] = [await canConnect(p1), await canConnect(p2)];
      record("additional ports published", a && b ? "PASS" : "FAIL", `default allocation :${p1} reachable=${a}, additional :${p2} reachable=${b}`);
    });
  });

  /* 6 ─ host mounts: read-only really is read-only, and dangerous paths never get that far */
  await check("mount rules", async () => {
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-smoke-ro-"));
    const rwDir = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-smoke-rw-"));
    try {
      fs.chmodSync(roDir, 0o777); fs.chmodSync(rwDir, 0o777);
      const okRo = validateMountPaths(roDir, "/mnt/shared-ro"); const okRw = validateMountPaths(rwDir, "/mnt/shared-rw");
      if (!okRo.ok || !okRw.ok) throw new Error("validator rejected an ordinary temp directory");
      await withContainer("mounts", { hostConfig: { ...hardening, Binds: [`${okRo.source}:${okRo.target}:ro`, `${okRw.source}:${okRw.target}`] } }, async (ctx) => {
        const ro = await ctx.exec(["sh", "-c", "touch /mnt/shared-ro/x 2>&1; echo exit=$?"]);
        const rw = await ctx.exec(["sh", "-c", "touch /mnt/shared-rw/x 2>&1; echo exit=$?"]);
        record("read-only mount", ro.out.endsWith("exit=0") ? "FAIL" : "PASS", `write to :ro mount -> ${ro.out.split("\n").pop()}`);
        record("read-write mount", rw.out.endsWith("exit=0") ? "PASS" : "FAIL", `write to rw mount -> ${rw.out.split("\n").pop()}`);
      });
    } finally { fs.rmSync(roDir, { recursive: true, force: true }); fs.rmSync(rwDir, { recursive: true, force: true }); }
    const bad = ["/var/run/docker.sock", "/etc", "/", process.cwd() + "/.data"].map((p) => [p, validateMountPaths(p, "/mnt/x", { protectedPaths: [path.join(process.cwd(), ".data")] }).ok] as const);
    record("dangerous mounts refused", bad.every(([, ok]) => !ok) ? "PASS" : "FAIL", bad.map(([p, ok]) => `${p}:${ok ? "ALLOWED" : "refused"}`).join("  "));
  });

  /* 7 ─ optional: does a real game server boot under the hardened profile? */
  if (MINECRAFT) {
    await check("minecraft boots hardened", async () => {
      const image = "itzg/minecraft-server:latest";
      await ensureImage(image);
      const port = await freePort();
      const ports = buildPortConfig({ port });
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-smoke-mc-"));
      fs.chmodSync(dataDir, 0o777);
      try {
        await withContainer("mc", {
          image, env: ["EULA=TRUE", "MEMORY=768M", "TYPE=VANILLA", "ONLINE_MODE=FALSE"],
          hostConfig: { ...buildResourceLimits({ ram: 1.25, cpu: 200, swap: 0 }), ...hardening, PortBindings: ports.PortBindings, Binds: [`${dataDir}:/data`] },
          exposed: ports.ExposedPorts, cmd: undefined,
        }, async ({ container }) => {
          const started = Date.now(); let logs = "";
          while (Date.now() - started < 300_000) {
            logs = (await container.logs({ stdout: true, stderr: true, tail: 400 })).toString("utf8");
            if (/Done \(\d/.test(logs) || /Operation not permitted|Permission denied/i.test(logs)) break;
            if (!(await container.inspect()).State.Running) break;
            await sleep(3000);
          }
          const ok = /Done \(\d/.test(logs);
          const perm = logs.split("\n").filter((l) => /Operation not permitted|Permission denied/i.test(l)).slice(0, 3).join(" | ");
          record("minecraft boots hardened", ok ? "PASS" : "FAIL", ok ? `server reported Done after ${Math.round((Date.now() - started) / 1000)}s` : (perm || "never reached 'Done' - last log lines: " + logs.trim().split("\n").slice(-3).join(" | ")));
        });
      } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
    });
  } else record("minecraft boots hardened", "SKIP", "pass --minecraft to run (pulls ~500 MB, takes a few minutes)");

  record("disk quota", "SKIP", "not tested: Docker enforces per-container disk limits only with XFS project quotas (storage-opt size); the panel does not enforce them yet");
}

main()
  .catch((e) => { record("harness", "FAIL", `unexpected error: ${e?.message || e}`); })
  .finally(async () => {
    if (!KEEP) for (const c of created) await c.remove({ force: true }).catch(() => undefined);
    console.log("\n" + formatReport(rows));
    process.exit(exitCodeFor(rows));
  });
