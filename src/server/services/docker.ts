import crypto from "crypto";
import Docker from "dockerode";
import fs from "fs-extra";
import path from "path";
import { PassThrough } from "stream";
import { emitToRoom } from "./socket.js";
import { readJSON } from "./db.js";
import { runInstallContainer, withTimeout, pullTimeoutMs, sweepOrphanInstallContainers } from "../utils/installTimeout.js";
import { applyDiskQuota } from "./diskQuota.js";
import * as nativeEngine from "./nativeEngine.js";
import { runtimeHardening, installerHardening, validateMountPaths, mountPolicy } from "../utils/containerSecurity.js";
import { ensureSecureServerDir, normalizeServerDir, containerUser } from "../utils/serverPermissions.js";
import { hostingMode, nativeEngineAllowed, executionBlockedReason, nativeStartBlockedReason } from "../utils/hostingPolicy.js";

const getSocketPath = () => {
  if (process.platform === 'win32') return '//./pipe/docker_engine';
  if (process.env.DOCKER_SOCKET_PATH && fs.existsSync(process.env.DOCKER_SOCKET_PATH)) {
    return process.env.DOCKER_SOCKET_PATH;
  }
  if (process.env.CONTAINER_ENGINE === 'podman') {
    if (fs.existsSync('/run/podman/podman.sock')) return '/run/podman/podman.sock';
    if (fs.existsSync('/var/run/podman/podman.sock')) return '/var/run/podman/podman.sock';
  }
  if (fs.existsSync('/run/podman/podman.sock')) return '/run/podman/podman.sock';
  if (fs.existsSync('/var/run/podman/podman.sock')) return '/var/run/podman/podman.sock';
  if (fs.existsSync('/var/run/docker.sock')) return '/var/run/docker.sock';
  if (fs.existsSync('/run/docker.sock')) return '/run/docker.sock';
  return '/var/run/docker.sock';
};

export const isSandbox = !fs.existsSync('/var/run/docker.sock') &&
  !fs.existsSync('/run/podman/podman.sock') &&
  !fs.existsSync('/var/run/podman/podman.sock') &&
  !fs.existsSync('/run/docker.sock') &&
  !(process.env.DOCKER_SOCKET_PATH && fs.existsSync(process.env.DOCKER_SOCKET_PATH)) &&
  process.platform !== 'win32';

// When there's no Docker/Podman socket at all, the panel used to fall back
// to a purely fake "sandbox" demo (isSandbox above). Now it defaults to
// really running servers as native host processes instead — real install
// scripts, real jars, real console — so the panel works fully without
// Docker being installed at all. Set XYNEX_ENGINE=sandbox in .env to force
// the old fake-demo behavior back on (e.g. for a public showcase box where
// you don't want arbitrary install scripts executing on the host).
const engineModeEnv = (process.env.XYNEX_ENGINE || "").toLowerCase();
// ALLOW_NATIVE_ENGINE=false: never run customer servers as unisolated host processes, even without Docker
// (the panel then stays in the harmless demo "sandbox" mode and the startup log says so).
// HOSTING_MODE=public forces it off as well (see utils/hostingPolicy.ts).
const nativeAllowed = nativeEngineAllowed();
export const isNative = isSandbox && engineModeEnv !== "sandbox" && nativeAllowed && process.platform !== "win32";

export type EngineMode = "docker" | "native" | "sandbox";
export const engineMode: EngineMode = isNative ? "native" : isSandbox ? "sandbox" : "docker";
export function describeEngine(): string {
  if (engineMode === "native") {
    return "NATIVE engine: no Docker/Podman socket found, so customer servers run as plain host processes WITHOUT container isolation. " +
      "Only use this for trusted users. Set ALLOW_NATIVE_ENGINE=false to refuse it, or install Docker/Podman.";
  }
  if (engineMode === "sandbox" && hostingMode() === "public") {
    return "PUBLIC hosting mode without a container runtime: server creation and start are REFUSED (nothing runs, nothing is simulated). Install Docker/Podman.";
  }
  if (engineMode === "sandbox") return "SANDBOX (demo) engine: servers are simulated, nothing is executed on this host.";
  return "Docker/Podman engine: customer servers run in hardened containers" + (process.env.CONTAINER_HARDENING === "off" ? " (CONTAINER_HARDENING=off - hardening disabled!)." : ".");
}

/** Throws when customer code must not be executed (public hosting without isolation, disabled native engine). */
export function assertExecutionAllowed(containerId?: string): void {
  const reason = executionBlockedReason(engineMode) || (containerId ? nativeStartBlockedReason(containerId, nativeEngine.NATIVE_PREFIX) : null);
  if (reason) throw new Error(reason);
}

// Looks up the server record (and its egg, if any) for a "native-<id>"
// containerId, since native mode has no container to introspect and needs
// the original server/egg data to rebuild the startup command on demand.
async function loadNativeServerContext(containerId: string) {
  const id = containerId.slice(nativeEngine.NATIVE_PREFIX.length);
  const servers = (await readJSON("servers.json")) || [];
  const server = servers.find((s: any) => s.id === id);
  if (!server) throw new Error("Server record not found for native process");
  let egg: any = null;
  if (server.eggId) {
    const eggs = (await readJSON("eggs.json")) || [];
    egg = eggs.find((e: any) => e.id === server.eggId) || null;
  }
  return { id, server, egg };
}

// Returns extra `source:target[:ro]` bind strings for any admin-defined
// Mount that applies to this server's egg (an empty eggIds list on the
// mount means "applies to every server"). Used to attach shared folders
// (e.g. a common mod/datapack cache) across multiple servers.
async function getMountBinds(serverData: any): Promise<string[]> {
  try {
    const mounts = (await readJSON("mounts.json")) || [];
    const policy = mountPolicy();
    return mounts
      .filter((m: any) => !Array.isArray(m.eggIds) || m.eggIds.length === 0 || m.eggIds.includes(serverData.eggId))
      .flatMap((m: any) => {
        // Re-validated on every container build: entries created before validation existed (or hand-edited
        // in mounts.json) are skipped with a warning, never deleted.
        const check = validateMountPaths(m.sourcePath, m.targetPath, policy);
        if (!check.ok) {
          console.warn(`[security] mount "${m.name ?? m.id}" skipped for server ${serverData.id}: ${check.error}`);
          return [];
        }
        return [`${check.source}:${check.target}${m.readOnly ? ":ro" : ""}`];
      });
  } catch (e) {
    console.warn("Failed to load mounts:", e);
    return [];
  }
}

// Image names come from eggs (which admins can upload). Reject anything that is
// not a plain registry/repo:tag reference so it can never be read as a CLI flag.
function assertSafeImageTag(imgTag: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]{0,255}$/.test(String(imgTag))) {
    throw new Error(`Refusing to pull suspicious image name: ${String(imgTag).slice(0, 80)}`);
  }
}

// Ensures the server's data directory exists and is owned by the dedicated
// run-as user (see utils/serverPermissions.ts). Customer containers are started
// with that same uid:gid, so they can write their own volume while no other local
// user - and no other customer's container - can read or modify it. This used to
// be `chmod -R 777`, which gave everyone access to everything.
async function ensureServerDirPermissive(serverDir: string): Promise<void> {
  try {
    await ensureSecureServerDir(serverDir);
  } catch (e) {
    console.warn("Could not secure server directory:", e);
    await fs.ensureDir(serverDir);
  }
}

export const docker = new Docker({ socketPath: getSocketPath() });

// Turns the panel's stored RAM (GB) / CPU (percent-of-one-core, Pterodactyl
// convention — 100 = 1 core) limits into real Docker HostConfig fields, so
// a server's resource limits are actually enforced by the OS/cgroups
// instead of only being passed to the process as an informational env var.
export function buildResourceLimits(serverData: any): Record<string, any> {
  const limits: any = {};
  const ramGb = parseFloat(serverData?.ram);
  if (ramGb && ramGb > 0) {
    limits.Memory = Math.round(ramGb * 1024 * 1024 * 1024);
    // Swap (MiB): 0 = disabled (MemorySwap == Memory), -1 = unlimited,
    // N > 0 = Memory + N MiB. Unset keeps the old behaviour (no swap).
    const swapMb = serverData?.swap === undefined || serverData?.swap === null ? 0 : Number(serverData.swap);
    if (swapMb === -1) limits.MemorySwap = -1;
    else if (swapMb > 0) limits.MemorySwap = limits.Memory + Math.round(swapMb * 1024 * 1024);
    else limits.MemorySwap = limits.Memory;
  }
  const cpuPercent = parseFloat(serverData?.cpu);
  if (cpuPercent && cpuPercent > 0) {
    limits.NanoCpus = Math.round((cpuPercent / 100) * 1e9);
  }
  // CPU pinning: "0", "0-1,3" etc. Validated again here so a hand-edited
  // servers.json can never inject anything odd into the Docker API call.
  if (typeof serverData?.cpuPinning === "string" && /^\d+([,-]\d+)*$/.test(serverData.cpuPinning.trim())) {
    limits.CpusetCpus = serverData.cpuPinning.trim();
  }
  const blkio = Number(serverData?.blockIoWeight);
  if (blkio >= 10 && blkio <= 1000) limits.BlkioWeight = Math.round(blkio);
  // Pterodactyl "Enable OOM Killer": when OFF, Docker is told not to kill
  // the container on out-of-memory (only valid together with a memory limit).
  if (limits.Memory && serverData?.oomKiller === false) limits.OomKillDisable = true;
  return limits;
}

// Default allocation + every additional allocation become published ports,
// so players can actually reach all of the ports assigned to a server.
export function buildPortConfig(serverData: any): { ExposedPorts: Record<string, {}>; PortBindings: Record<string, any[]> } {
  const ports = new Set<number>();
  const main = Number(serverData?.port);
  if (main) ports.add(main);
  if (Array.isArray(serverData?.additionalAllocations)) {
    for (const a of serverData.additionalAllocations) {
      const n = Number(a?.port);
      if (n > 0 && n < 65536) ports.add(n);
    }
  }
  const ExposedPorts: Record<string, {}> = {};
  const PortBindings: Record<string, any[]> = {};
  for (const p of ports) {
    ExposedPorts[`${p}/tcp`] = {};
    PortBindings[`${p}/tcp`] = [{ HostPort: `${p}` }];
  }
  return { ExposedPorts, PortBindings };
}

// Mock state for sandbox demo
const mockState: Record<string, boolean> = {};

export const getVersions = async (type: string = "PAPER") => {
  const normalizedType = type.toUpperCase();
  if (normalizedType === "VELOCITY") {
    // Velocity's own real software release history, oldest -> latest.
    return [
      "1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.0.4", "1.0.5", "1.0.6", "1.0.7",
      "1.1.0", "1.1.1", "1.1.2", "1.1.3", "1.1.4", "1.1.5", "1.1.6", "1.1.7", "1.1.8", "1.1.9",
      "3.0.0", "3.1.0", "3.1.1", "3.2.0", "3.3.0-SNAPSHOT", "3.4.0-SNAPSHOT", "4.1.0-SNAPSHOT",
      "latest",
    ];
  }

  // BungeeCord/Waterfall builds are scoped per Minecraft version (like
  // Paper/Spigot), so they share the same full release list below.
  return [
    "1.0", "1.1",
    "1.2.1", "1.2.2", "1.2.3", "1.2.4", "1.2.5",
    "1.3.1", "1.3.2",
    "1.4.2", "1.4.4", "1.4.5", "1.4.6", "1.4.7",
    "1.5", "1.5.1", "1.5.2",
    "1.6.1", "1.6.2", "1.6.4",
    "1.7.2", "1.7.4", "1.7.5", "1.7.6", "1.7.7", "1.7.8", "1.7.9", "1.7.10",
    "1.8", "1.8.1", "1.8.2", "1.8.3", "1.8.4", "1.8.5", "1.8.6", "1.8.7", "1.8.8", "1.8.9",
    "1.9", "1.9.1", "1.9.2", "1.9.3", "1.9.4",
    "1.10", "1.10.1", "1.10.2",
    "1.11", "1.11.1", "1.11.2",
    "1.12", "1.12.1", "1.12.2",
    "1.13", "1.13.1", "1.13.2",
    "1.14", "1.14.1", "1.14.2", "1.14.3", "1.14.4",
    "1.15", "1.15.1", "1.15.2",
    "1.16", "1.16.1", "1.16.2", "1.16.3", "1.16.4", "1.16.5",
    "1.17", "1.17.1",
    "1.18", "1.18.1", "1.18.2",
    "1.19", "1.19.1", "1.19.2", "1.19.3", "1.19.4",
    "1.20", "1.20.1", "1.20.2", "1.20.3", "1.20.4", "1.20.5", "1.20.6",
    "1.21", "1.21.1", "1.21.2", "1.21.3", "1.21.4", "1.21.5", "1.21.6", "1.21.7", "1.21.8", "1.21.9", "1.21.10", "1.21.11",
    "latest",
  ];
};

export const createServerContainer = async (serverData: any, egg?: any) => {
  assertExecutionAllowed();
  // Before anything can write (install script included). Throws if quotas are on but cannot be applied.
  if (isNative || !isSandbox) await applyDiskQuota(path.join(process.cwd(), ".data", "servers", serverData.id), serverData);
  if (isNative) {
    await nativeEngine.runInstall(serverData, egg);
    return nativeEngine.NATIVE_PREFIX + serverData.id;
  }
  if (isSandbox) {
    mockState[serverData.id] = false;
    return "mock-container-id-" + serverData.id;
  }

  // Egg-based creation: the image, env vars, port var, and volume path all
  // come from the uploaded egg definition instead of being hardcoded here.
  if (egg) {
    return createServerContainerFromEgg(serverData, egg);
  }

  const serverType = serverData.type || "PAPER";
  const isProxy = ["VELOCITY", "BUNGEECORD", "WATERFALL"].includes(serverType.toUpperCase());
  const shortImage = isProxy ? "itzg/bungeecord:latest" : "itzg/minecraft-server:latest";
  const fullImage = isProxy ? "docker.io/itzg/bungeecord:latest" : "docker.io/itzg/minecraft-server:latest";

  const findImageId = async (): Promise<string | null> => {
    try {
      const images = await docker.listImages();
      const matched = images.find(img => 
        img.RepoTags && img.RepoTags.some(tag => tag.includes(shortImage) || tag.includes(fullImage))
      );
      if (matched) return matched.Id;
    } catch(e) {
      console.warn("Failed to list images:", e);
    }
    return null;
  };

  const pullImageStream = async (imgTag: string) => {
    console.log(`Pulling image ${imgTag}...`);
    const { execFile } = require("child_process");
    const { promisify } = require("util");
    const execFileAsync = promisify(execFile);
    assertSafeImageTag(imgTag);
    const engine = process.env.CONTAINER_ENGINE === "podman" ? "podman" : "docker";
    
    try {
      console.log(`Executing: ${engine} pull ${imgTag}`);
      const { stdout, stderr } = await execFileAsync(engine, ["pull", imgTag], { timeout: pullTimeoutMs(), maxBuffer: 16 * 1024 * 1024 });
      console.log(`${engine} pull stdout:`, stdout);
      if (stderr) console.warn(`${engine} pull stderr:`, stderr);
    } catch (cliErr) {
      console.warn(`CLI pull failed for ${imgTag}: ${cliErr}. Trying Docker API fallback...`);
      if ((cliErr as any)?.killed) throw new Error(`Pulling image ${imgTag} timed out.`);
      await withTimeout(new Promise((resolve, reject) => {
        docker.pull(imgTag, (err: any, stream: any) => {
          if (err) return reject(err);
          docker.modem.followProgress(stream, (err: any, output: any) => {
            if (err) return reject(err);
            resolve(output);
          });
        });
      }), pullTimeoutMs(), `Pulling image ${imgTag}`);
    }
  };

  const ensureImage = async (): Promise<string> => {
    const existingId = await findImageId();
    if (existingId) return existingId;

    try {
      await pullImageStream(shortImage);
      const idAfterShort = await findImageId();
      if (idAfterShort) return idAfterShort;
    } catch (e) {
      console.warn(`Failed to pull ${shortImage}...`, e);
    }

    console.warn(`Attempting fallback pull with ${fullImage}...`);
    await pullImageStream(fullImage);
    const idAfterFull = await findImageId();
    if (idAfterFull) return idAfterFull;

    return shortImage; // Fallback to string tag if we somehow couldn't find ID
  };

  const targetImage = await ensureImage();

  const serverDir = path.join(process.cwd(), ".data", "servers", serverData.id);
  await ensureServerDirPermissive(serverDir);
  const mountBinds = await getMountBinds(serverData);

  const envVars = [
    `TYPE=${serverType}`,
    `VERSION=${serverData.version}`,
    `MEMORY=${serverData.ram}G`,
    `INIT_MEMORY=128M`,
    `SERVER_PORT=${serverData.port}`,
  ];

  if (!isProxy) {
    envVars.push(
      `EULA=TRUE`,
      `ENABLE_RCON=true`,
      // Random per container: rcon-cli runs inside the container and reads this same env, so the
      // panel never needs to know it, and no container ships a guessable shared password.
      `RCON_PASSWORD=${crypto.randomBytes(16).toString("hex")}`,
      `JVM_OPTS=-DPaper.IgnoreWorldDataVersion=true`,
      `JVM_DD_OPTS=Paper.IgnoreWorldDataVersion=true,paper.ignoreWorldDataVersion=true`
    );
  }

  const buildContainerOptions = (img: string) => ({
    Image: img,
    name: `xynex-server-${serverData.id}`,
    Tty: true,
    OpenStdin: true,
    StdinOnce: false,
    Env: envVars,
    ...(containerUser() ? { User: containerUser() } : {}),
    ExposedPorts: buildPortConfig(serverData).ExposedPorts,
    HostConfig: {
      ...buildResourceLimits(serverData),
      ...runtimeHardening(),
      PortBindings: buildPortConfig(serverData).PortBindings,
      Binds: [`${serverDir}:${isProxy ? '/server' : '/data'}`, ...mountBinds]
    }
  });

  let container;
  try {
    container = await docker.createContainer(buildContainerOptions(targetImage));
  } catch (err: any) {
    const errStr = String(err?.message || err);
    if (err?.statusCode === 404 || errStr.includes("404") || errStr.includes("no such image")) {
      const altImage = targetImage === shortImage ? fullImage : shortImage;
      console.log(`404 image error with ${targetImage}. Attempting fallback with ${altImage}...`);
      try {
        await pullImageStream(altImage);
        container = await docker.createContainer(buildContainerOptions(altImage));
      } catch (fallbackErr) {
        console.log(`Pulling ${targetImage} directly and retrying...`);
        await pullImageStream(targetImage);
        container = await docker.createContainer(buildContainerOptions(targetImage));
      }
    } else {
      throw err;
    }
  }

  return container.id;
};

// Pulls an image via the CLI first (faster, shows normal docker/podman
// pull output), falling back to the Docker API if the CLI isn't usable.
export const pullImageGeneric = async (imgTag: string) => {
  const { execFile } = require("child_process");
  const { promisify } = require("util");
  const execFileAsync = promisify(execFile);
  assertSafeImageTag(imgTag);
  const engine = process.env.CONTAINER_ENGINE === "podman" ? "podman" : "docker";
  try {
    await execFileAsync(engine, ["pull", imgTag], { timeout: pullTimeoutMs(), maxBuffer: 16 * 1024 * 1024 });
  } catch (cliErr) {
    if ((cliErr as any)?.killed) throw new Error(`Pulling image ${imgTag} timed out.`);
    await withTimeout(new Promise((resolve, reject) => {
      docker.pull(imgTag, (err: any, stream: any) => {
        if (err) return reject(err);
        docker.modem.followProgress(stream, (err: any, output: any) => {
          if (err) return reject(err);
          resolve(output);
        });
      });
    }), pullTimeoutMs(), `Pulling image ${imgTag}`);
  }
};

// Creates a container using an "egg" definition: { dockerImage, portEnvVar,
// volumePath, envVars, versionEnvVar, versions }. This is how Create Server
// supports arbitrary software (not just Minecraft) once an egg is uploaded
// in Settings.
// Runs a Pterodactyl egg's installation script once, in a short-lived
// container, before the server's main container ever starts. This mirrors
// what Wings does: mount the (empty) server volume into the install
// container at /mnt/server, run the script with the egg's variables as
// env vars, and let it download/build the actual server software.
// Output is captured to a log file so the install can be inspected if it
// fails silently instead of crashing the (not-yet-existing) main container.
const runInstallationScript = async (serverData: any, egg: any): Promise<void> => {
  if (!egg.installScript || !egg.installScript.script) return;

  const serverDir = path.join(process.cwd(), ".data", "servers", serverData.id);
  await ensureServerDirPermissive(serverDir);
  const logDir = path.join(process.cwd(), ".data", "install-logs");
  await fs.ensureDir(logDir);
  const logFile = path.join(logDir, `${serverData.id}.log`);

  const installImage = egg.installScript.container || "alpine:3.4";
  try {
    await pullImageGeneric(installImage);
  } catch (e) {
    console.warn(`Failed to pull install image ${installImage}, trying anyway in case it's cached locally.`, e);
  }

  const env = buildPterodactylEnv(serverData, egg);

  const container = await docker.createContainer({
    Image: installImage,
    name: `xynex-install-${serverData.id}-${Date.now()}`,
    Entrypoint: [egg.installScript.entrypoint || "ash"],
    Cmd: ["-c", egg.installScript.script.replace(/\r\n/g, "\n").replace(/\r/g, "\n")],
    Env: env,
    WorkingDir: "/mnt/server",
    Tty: true,
    HostConfig: {
      Binds: [`${serverDir}:/mnt/server`],
      AutoRemove: false,
      ...installerHardening(),
    },
  });

  await fs.writeFile(logFile, `--- Running installation script for ${egg.name} ---\n`);

  // Tty:true means the log stream is not multiplexed, so it is safe to write straight to the log file.
  const result: any = await runInstallContainer(container, async () => {
    try {
      const logStream: any = await container.logs({ follow: true, stdout: true, stderr: true });
      logStream.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        fs.appendFile(logFile, text).catch(() => {});
        emitToRoom(`server_${serverData.id}`, "log", text);
      });
    } catch (e) {
      console.warn("Could not stream install container logs:", e);
    }
  });
  await fs.appendFile(logFile, `\n--- Installation finished with exit code ${result?.StatusCode ?? "unknown"} ---\n`);

  if (result?.StatusCode && result.StatusCode !== 0) {
    // Surface the actual reason directly in the error the panel shows,
    // instead of just the exit code — this is almost always enough to
    // tell what went wrong (missing command, bad variable, network
    // failure, etc.) without having to go dig up the log file separately.
    let tail = "";
    try {
      const fullLog = await fs.readFile(logFile, "utf8");
      const lines = fullLog.split("\n").filter((l) => l.trim().length > 0);
      tail = lines.slice(-8).join("\n");
    } catch (e) {
      // ignore — fall back to just the exit code below
    }
    const detail = tail ? `\n\nLast lines of install output:\n${tail}` : "";
    throw new Error(`Installation script exited with code ${result.StatusCode}.${detail}`);
  }

  // The install container runs as root, so everything it just wrote is root-owned,
  // while the egg's own image runs as the unprivileged run-as user. Hand the files
  // to that user (mode 750/640, symlink-safe) instead of the old world-writable
  // chmod 777. A failure is logged loudly: the server would likely fail to start.
  try {
    const res = await normalizeServerDir(serverDir);
    if (res.errors.length) console.warn(`[permissions] ${res.errors.length} path(s) in ${serverDir} could not be secured after install (first: ${res.errors[0]})`);
  } catch (e) {
    console.warn("Could not secure server directory after install:", e);
  }
};

// Builds the standard set of env vars Pterodactyl eggs/images expect
// (STARTUP, SERVER_MEMORY/IP/PORT), then layers the egg's own variable
// defaults and any server-specific Startup-tab overrides on top.
function buildPterodactylEnv(serverData: any, egg: any): string[] {
  const env: string[] = [
    `STARTUP=${serverData.startup || egg.startup || ""}`,
    `SERVER_MEMORY=${Math.round((parseFloat(serverData.ram) || 1) * 1024)}`,
    `SERVER_IP=0.0.0.0`,
    `SERVER_PORT=${serverData.port}`,
    `P_SERVER_LOCATION=local`,
    `P_SERVER_UUID=${serverData.id}`,
    `HOME=/home/container`,
    // Without this, Python's stdout is block-buffered when it isn't
    // attached to a real TTY-like pipe, so the console can appear to just
    // hang with no output until a buffer flush — a very common source of
    // "it's not doing anything" reports for Python eggs.
    `PYTHONUNBUFFERED=1`,
    `PIP_ROOT_USER_ACTION=ignore`,
  ];
  if (Array.isArray(egg.variables)) {
    for (const v of egg.variables) {
      if (v && v.envVariable) env.push(`${v.envVariable}=${v.defaultValue ?? ""}`);
    }
  }
  if (egg.envVars && typeof egg.envVars === "object") {
    for (const [key, value] of Object.entries(egg.envVars)) {
      env.push(`${key}=${value}`);
    }
  }
  if (serverData.variables && typeof serverData.variables === "object") {
    for (const [key, value] of Object.entries(serverData.variables)) {
      env.push(`${key}=${value}`);
    }
  }
  return env;
}

const createServerContainerFromEgg = async (serverData: any, egg: any) => {
  // Some eggs (e.g. imported Pterodactyl eggs) use a different Docker image
  // per version instead of one image + a VERSION env var.
  const image = (typeof serverData.dockerImage === "string" && serverData.dockerImage.trim())
    || (egg.versionImages && serverData.version && egg.versionImages[serverData.version])
    || egg.dockerImage;

  try {
    await pullImageGeneric(image);
  } catch (e) {
    console.warn(`Failed to pull ${image}, will still try to create the container in case it's already present locally.`, e);
  }

  const serverDir = path.join(process.cwd(), ".data", "servers", serverData.id);
  await ensureServerDirPermissive(serverDir);
  const volumePath = egg.volumePath || "/data";
  const mountBinds = await getMountBinds(serverData);

  // Real Pterodactyl eggs: run the installation script (once per
  // create/reinstall/version-change — callers reset serverData.installed
  // to false before invoking this to force a re-run) and use the
  // Pterodactyl-standard env vars, letting the egg's own Docker image
  // (its baked-in entrypoint) handle {{VARIABLE}} substitution of STARTUP.
  if (egg.isPterodactyl) {
    if (egg.installScript && serverData.installed !== true) {
      await runInstallationScript(serverData, egg);
      serverData.installed = true;
    }

    const env = buildPterodactylEnv(serverData, egg);
    if (egg.portEnvVar && egg.portEnvVar !== "SERVER_PORT") env.push(`${egg.portEnvVar}=${serverData.port}`);
    if (egg.versionEnvVar && serverData.version) env.push(`${egg.versionEnvVar}=${serverData.version}`);

    const container = await docker.createContainer({
      Image: image,
      name: `xynex-server-${serverData.id}`,
      Tty: true,
      OpenStdin: true,
      StdinOnce: false,
      Env: env,
      ...(containerUser() ? { User: containerUser() } : {}),
      WorkingDir: volumePath,
      ExposedPorts: buildPortConfig(serverData).ExposedPorts,
      HostConfig: {
        ...buildResourceLimits(serverData),
      ...runtimeHardening(),
        PortBindings: buildPortConfig(serverData).PortBindings,
        Binds: [`${serverDir}:${volumePath}`, ...mountBinds],
      },
    });

    return container.id;
  }

  // Built-in (itzg-based) eggs: unchanged behavior — these images auto-manage
  // their own startup via simple env vars like MEMORY/VERSION/TYPE.
  const env: string[] = [];
  if (egg.portEnvVar) env.push(`${egg.portEnvVar}=${serverData.port}`);
  env.push(`MEMORY=${serverData.ram}G`);
  env.push(`INIT_MEMORY=128M`);
  if (egg.versionEnvVar && serverData.version) {
    env.push(`${egg.versionEnvVar}=${serverData.version}`);
  }
  if (egg.envVars && typeof egg.envVars === "object") {
    for (const [key, value] of Object.entries(egg.envVars)) {
      env.push(`${key}=${value}`);
    }
  }
  // Apply any user-edited Startup-tab variables on top of the egg's
  // defaults, so changes made there are reflected the next time the
  // container is (re)created.
  if (serverData.variables && typeof serverData.variables === "object") {
    for (const [key, value] of Object.entries(serverData.variables)) {
      env.push(`${key}=${value}`);
    }
  }

  const container = await docker.createContainer({
    Image: image,
    name: `xynex-server-${serverData.id}`,
    Tty: true,
    OpenStdin: true,
    StdinOnce: false,
    Env: env,
    ...(containerUser() ? { User: containerUser() } : {}),
    ExposedPorts: buildPortConfig(serverData).ExposedPorts,
    HostConfig: {
      ...buildResourceLimits(serverData),
      ...runtimeHardening(),
      PortBindings: buildPortConfig(serverData).PortBindings,
      Binds: [`${serverDir}:${volumePath}`, ...mountBinds]
    }
  });

  return container.id;
};

// Re-applied on every start: covers servers created before quotas were on, and folders replaced by a restore.
async function enforceDiskQuota(containerId: string): Promise<void> {
  if ((process.env.DISK_QUOTA_MODE || "off").trim().toLowerCase() === "off") return;
  const server = ((await readJSON("servers.json")) || []).find((s: any) => s.containerId === containerId);
  if (!server) throw new Error("Disk quota: no server record for this container, refusing to start it");
  await applyDiskQuota(path.join(process.cwd(), ".data", "servers", server.id), server);
}

export const startContainer = async (containerId: string) => {
  await enforceDiskQuota(containerId);
  assertExecutionAllowed(containerId);
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    const { id, server, egg } = await loadNativeServerContext(containerId);
    await nativeEngine.startProcess(server, egg, id);
    return;
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    mockState[id] = true;
    
    // In sandbox mode, mock the generation of server files that the docker container would normally do
    try {
      const servers = await readJSON("servers.json") || [];
      const server = servers.find((s: any) => s.id === id);
      if (server) {
        const serverDir = path.join(process.cwd(), ".data", "servers", id);
        await fs.ensureDir(serverDir);
        const type = (server.type || "PAPER").toUpperCase();
        
        if (["VELOCITY", "BUNGEECORD", "WATERFALL"].includes(type)) {
          const configName = type === "VELOCITY" ? "velocity.toml" : "config.yml";
          const configPath = path.join(serverDir, configName);
          if (!fs.existsSync(configPath)) {
            await fs.writeFile(configPath, "# Autogenerated proxy config in sandbox mode\n# Port: " + server.port + "\n");
          }
        } else {
          const propsPath = path.join(serverDir, "server.properties");
          if (!fs.existsSync(propsPath)) {
            await fs.writeFile(propsPath, "server-port=" + server.port + "\nmotd=A Minecraft Server\n");
          }
        }
      }
    } catch(e) {}
    
    emitToRoom(`server_${id}`, "log", `[System] Server started (Sandbox Mode).\r\n`);
    return;
  }
  const container = docker.getContainer(containerId);
  await container.start();
};

export const stopContainer = async (containerId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    await nativeEngine.stopProcess(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
    return;
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    mockState[id] = false;
    emitToRoom(`server_${id}`, "log", `[System] Server stopped (Sandbox Mode).\r\n`);
    return;
  }
  const container = docker.getContainer(containerId);
  await container.stop();
};

export const restartContainer = async (containerId: string) => {
  await enforceDiskQuota(containerId);
  assertExecutionAllowed(containerId);
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    const { id, server, egg } = await loadNativeServerContext(containerId);
    await nativeEngine.stopProcess(id);
    await nativeEngine.startProcess(server, egg, id);
    return;
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    mockState[id] = true;
    emitToRoom(`server_${id}`, "log", `[System] Server restarted (Sandbox Mode).\r\n`);
    return;
  }
  const container = docker.getContainer(containerId);
  await container.restart();
};

export const killContainer = async (containerId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    await nativeEngine.killProcess(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
    return;
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    mockState[id] = false;
    emitToRoom(`server_${id}`, "log", `[System] Server terminated (Sandbox Mode).\r\n`);
    return;
  }
  const container = docker.getContainer(containerId);
  try {
    await container.kill();
  } catch (err: any) {
    // Already stopped/not running — treat as success.
    if (!(err && (err.statusCode === 404 || err.statusCode === 409))) {
      throw err;
    }
  }
};

export const deleteContainer = async (containerId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    await nativeEngine.deleteProcess(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
    return;
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    delete mockState[id];
    return;
  }
  const container = docker.getContainer(containerId);
  try {
    const info = await container.inspect();
    if (info.State.Running) {
      await container.stop();
    }
    await container.remove({ force: true });
  } catch (err) {
    console.error("Error deleting container", err);
  }
};

export const getContainerStatus = async (containerId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    return nativeEngine.getStatus(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    const isRunning = mockState[id] || false;
    return { State: { Running: isRunning, Status: isRunning ? "running" : "exited" } };
  }
  try {
    const container = docker.getContainer(containerId);
    const info = await container.inspect();
    return info;
  } catch (e) {
    return null;
  }
};

// Network throughput has no precpu-style "previous sample" built into a
// single `container.stats({ stream: false })` call the way CPU does, so we
// keep our own last-seen cumulative rx/tx per container and diff against it
// on the next poll to get a KB/s rate.
const lastNetSample: Record<string, { t: number; rx: number; tx: number }> = {};

export const getContainerStats = async (containerId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    return nativeEngine.getStats(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
  }
  if (isSandbox) {
    const id = containerId.replace("mock-container-id-", "");
    if (!mockState[id]) return { cpu: 0, ram: 0, disk: 0, netIn: 0, netOut: 0 };
    
    // Stable pseudo-random mock stats based on time so it fluctuates realistically
    const timeSec = Math.floor(Date.now() / 5000);
    const floatPseudo = (Math.sin(timeSec + id.charCodeAt(0)) + 1) / 2; // 0 to 1
    const floatPseudo2 = (Math.sin(timeSec * 1.7 + id.charCodeAt(0)) + 1) / 2;
    
    return {
      cpu: floatPseudo * 10 + 2, // 2% to 12%
      ram: 600 + (floatPseudo * 50 - 25), // ~600 MB
      disk: 2.1,
      netIn: floatPseudo * 40 + 5, // ~5-45 KB/s
      netOut: floatPseudo2 * 15 + 2, // ~2-17 KB/s
    };
  }
  try {
    const container = docker.getContainer(containerId);
    const info = await container.inspect();
    if (!info.State.Running) {
      delete lastNetSample[containerId];
      return { cpu: 0, ram: 0, disk: 0, netIn: 0, netOut: 0 };
    }
    const statsResult = await container.stats({ stream: false });
    
    let cpuPercent = 0.0;
    try {
      const cpuDelta = statsResult.cpu_stats.cpu_usage.total_usage - statsResult.precpu_stats.cpu_usage.total_usage;
      const systemDelta = statsResult.cpu_stats.system_cpu_usage - statsResult.precpu_stats.system_cpu_usage;
      if (systemDelta > 0.0 && cpuDelta > 0.0) {
        const cpus = statsResult.cpu_stats.online_cpus || statsResult.cpu_stats.cpu_usage.percpu_usage?.length || 1;
        cpuPercent = (cpuDelta / systemDelta) * cpus * 100.0;
      }
    } catch(e) {}

    let ramMB = 0.0;
    try {
      const stats = statsResult.memory_stats.stats as any || {};
      const cache = stats.cache || stats.inactive_file || stats.total_inactive_file || 0;
      const usedMemory = statsResult.memory_stats.usage - cache;
      ramMB = usedMemory / 1024 / 1024;
    } catch(e) {}

    // Network in/out as a live KB/s rate, derived from the delta against the
    // last sample we took for this container (rather than the raw
    // since-container-start cumulative totals Docker reports).
    let netIn = 0.0;
    let netOut = 0.0;
    try {
      const networks = (statsResult.networks || {}) as Record<string, { rx_bytes: number; tx_bytes: number }>;
      let rxTotal = 0, txTotal = 0;
      for (const iface of Object.values(networks)) {
        rxTotal += iface.rx_bytes || 0;
        txTotal += iface.tx_bytes || 0;
      }
      const now = Date.now();
      const prev = lastNetSample[containerId];
      if (prev && now > prev.t) {
        const dt = (now - prev.t) / 1000;
        netIn = Math.max(0, (rxTotal - prev.rx) / 1024 / dt);
        netOut = Math.max(0, (txTotal - prev.tx) / 1024 / dt);
      }
      lastNetSample[containerId] = { t: now, rx: rxTotal, tx: txTotal };
    } catch(e) {}

    // Roughly calculate disk size from the volume directory if possible, or provide a default for now.
    return {
      cpu: cpuPercent,
      ram: ramMB,
      disk: 2.1,
      netIn,
      netOut,
    };
  } catch (e) {
    return { cpu: 0, ram: 0, disk: 0, netIn: 0, netOut: 0 };
  }
};

export const getContainerLogs = async (containerId: string): Promise<string> => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    return nativeEngine.getLogs(containerId.slice(nativeEngine.NATIVE_PREFIX.length));
  }
  if (isSandbox) return "[System] Sandbox mode. No historical logs available.\r\n";
  try {
    const container = docker.getContainer(containerId);
    
    // Convert Buffer log output to string safely. dockerode returns interleaved multiplexed streams if tty is false,
    // but we use tty: true in createServerContainer, so it's a raw stream buffer.
    const logsBuffer = await container.logs({ stdout: true, stderr: true, tail: 100 });
    return logsBuffer.toString('utf8');
  } catch (e) {
    return "";
  }
};

const activeStreams: Record<string, NodeJS.ReadWriteStream> = {};

export const attachContainerSocket = async (containerId: string, serverId: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    // Native processes already stream stdout/stderr straight into the
    // socket room from the moment they're spawned (see startProcess), so
    // there's nothing extra to attach here.
    return;
  }
  if (isSandbox) {
    return;
  }
  try {
    const container = docker.getContainer(containerId);
    if (!activeStreams[containerId]) {
      const stream = await container.attach({ stream: true, stdout: true, stderr: true, stdin: true });
      activeStreams[containerId] = stream;
      stream.on('data', (chunk) => {
        emitToRoom(`server_${serverId}`, "log", chunk.toString());
      });
      stream.on('end', () => {
        delete activeStreams[containerId];
      });
    }
  } catch(e) {
    console.error("Attach error", e);
  }
};

export const sendContainerCommand = async (containerId: string, command: string) => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    nativeEngine.sendCommand(containerId.slice(nativeEngine.NATIVE_PREFIX.length), command);
    return;
  }

  if (isSandbox) {
    // Handled by client local echo
    return;
  }
  if (activeStreams[containerId]) {
    activeStreams[containerId].write(command + "\n");
  } else {
    try {
      const container = docker.getContainer(containerId);
      const stream = await container.attach({ stream: true, stdout: true, stderr: true, stdin: true });
      activeStreams[containerId] = stream;
      stream.write(command + "\n");
      stream.on('data', () => {
        // Will be broadcasted due to existing or new attach
      });
    } catch(e) {
       console.error("Command error", e);
    }
  }
};

// Runs a command via rcon-cli inside the container and returns its text
// output (unlike sendContainerCommand, which just writes to stdin with no
// return value). Used by extensions that need to show a result — e.g.
// listing online players. Requires ENABLE_RCON=true on the container,
// which the built-in Minecraft eggs already set.
export const execRconCommand = async (containerId: string, command: string): Promise<string> => {
  if (containerId.startsWith(nativeEngine.NATIVE_PREFIX)) {
    return nativeEngine.execRcon(containerId.slice(nativeEngine.NATIVE_PREFIX.length), command);
  }
  if (isSandbox) {
    if (command.trim() === "list") {
      return "There are 0 of a max of 20 players online:";
    }
    return `[Sandbox] Simulated response for: ${command}`;
  }

  try {
    const container = docker.getContainer(containerId);
    const exec = await container.exec({
      Cmd: ["rcon-cli", command],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });

    return await new Promise<string>((resolve, reject) => {
      let output = "";
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      docker.modem.demuxStream(stream, stdout, stderr);
      stream.on("end", () => resolve(output.trim()));
      stream.on("error", reject);
    });
  } catch (e: any) {
    throw new Error(e.message || "Failed to run RCON command — is the server online?");
  }
};

/** Call once at startup. */
export async function cleanupOrphanInstalls(): Promise<void> {
  if (engineMode !== "docker") return;
  const startedAt = Date.now() - process.uptime() * 1000;
  const n = await sweepOrphanInstallContainers(docker, path.join(process.cwd(), ".data", "servers"), startedAt);
  if (n) console.warn(`[install] removed ${n} orphaned install container(s). Reinstall those servers.`);
}
