/* Kernel-enforced per-server disk quotas via filesystem PROJECT quotas.
   DISK_QUOTA_MODE=off|xfs|ext4, DISK_QUOTA_MOUNT=<mount point>. When enabled it fails closed. */
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import { readJSON, writeJSON } from "./db.js";

export type Run = (cmd: string, args: string[]) => Promise<unknown>;
const run: Run = (cmd, args) => promisify(execFile)(cmd, args, { timeout: 10 * 60_000 });

let queue: Promise<unknown> = Promise.resolve();
/** Stable id per server, never reused (kept after deletion so leftovers can't share a limit). */
function projectId(serverId: string): Promise<number> {
  const next = queue.then(async () => {
    const map = (await readJSON("quota-projects.json")) || {};
    const ids = Array.isArray(map) ? {} : map;
    if (!ids[serverId]) {
      ids[serverId] = Math.max(100_000, ...Object.values<number>(ids)) + 1;
      await writeJSON("quota-projects.json", ids);
    }
    return ids[serverId] as number;
  });
  queue = next.catch(() => {});
  return next;
}

export async function applyDiskQuota(
  serverDir: string,
  server: { id: string; disk?: unknown },
  opts: { env?: Record<string, string | undefined>; exec?: Run; mounts?: string } = {},
): Promise<boolean> {
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? run;
  const mode = (env.DISK_QUOTA_MODE || "off").trim().toLowerCase();
  if (mode === "off") return false;
  if (mode !== "xfs" && mode !== "ext4") throw new Error(`Unknown DISK_QUOTA_MODE "${mode}"`);
  const mount = path.resolve(env.DISK_QUOTA_MOUNT || "");
  const dir = path.resolve(serverDir);
  const safe = /^[A-Za-z0-9_./-]+$/; // xfs_quota re-parses its -c string
  if (!env.DISK_QUOTA_MOUNT || !safe.test(mount) || !safe.test(dir) || !dir.startsWith(mount === "/" ? "/" : mount + "/")) {
    throw new Error("Disk quota: server folder must be inside DISK_QUOTA_MOUNT (no spaces or special characters)");
  }
  const table = opts.mounts ?? (await fs.readFile("/proc/mounts", "utf8"));
  const entry = table.split("\n").map((l) => l.split(" ")).filter((f) => f[1] === mount).pop();
  if (!entry || entry[2] !== mode || !entry[3].split(",").includes("prjquota")) {
    throw new Error(`Disk quota: ${mount} is not an ${mode} filesystem mounted with prjquota`);
  }
  const gb = Number(server.disk ?? 10);
  if (!Number.isFinite(gb) || gb < 0) throw new Error("Disk quota: invalid disk limit");
  const kb = Math.round(gb * 1024 * 1024); // 0 = unlimited
  const id = String(await projectId(server.id));
  await fs.mkdir(dir, { recursive: true });
  if (mode === "xfs") {
    await exec("xfs_quota", ["-x", "-c", `project -s -p ${dir} ${id}`, mount]);
    await exec("xfs_quota", ["-x", "-c", `limit -p bhard=${kb}k ${id}`, mount]);
  } else {
    await exec("chattr", ["-R", "+P", "-p", id, dir]);
    await exec("setquota", ["-P", id, "0", String(kb), "0", "0", mount]);
  }
  return true;
}
