import fsp from "fs/promises";
import { constants as C, existsSync, type Dirent } from "fs";
import path from "path";

/* ───────────────────────── Server directory permissions ─────────────────────────
   Replaces the old `chmod -R 777 <serverDir>` (which made every customer's files
   readable and writable by every local user and by any other container that could
   see the path).

   Model
     * Every server directory is owned by ONE dedicated unprivileged uid:gid
       (default 988:988, the same id Pterodactyl "yolks" images use) and runs
       containers as that user (`User: "uid:gid"`).
     * Directories 0750, regular files 0640, files that already have an execute
       bit stay executable (0750). Nothing is ever world-readable or world-writable.
     * If the panel is NOT root it cannot chown to another user, so it uses its own
       uid:gid as the run-as identity instead. No chown is needed and files are
       still never world-accessible.

   Safety properties of the walk
     * Uses lstat/lchown only: symlinks are never followed and never chmod'ed
       (a link planted inside a server dir cannot redirect the change to /etc).
     * Files with more than one hard link are skipped (a hard link to a file outside
       the server dir would otherwise be chowned through the link).
     * Refuses "/" and relative paths.

   Environment (optional)
     SERVER_RUN_UID / SERVER_RUN_GID   run-as ids when the panel is root (default 988)
                                       SERVER_RUN_UID=0 keeps containers running as root
                                       (owner root, still mode 0750/0640, never 777)
*/

type Env = Record<string, string | undefined>;

export interface RunAs { uid: number; gid: number }
export interface NormalizeResult { changed: number; skippedSymlinks: number; skippedHardlinks: number; errors: string[] }

const DEFAULT_ID = 988;

const parseId = (v: string | undefined): number | null => {
  if (v === undefined || v.trim() === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 4_294_967_294 ? n : null;
};

/** The identity server files are owned by and containers run as. */
export function resolveRunAs(env: Env = process.env, proc: { getuid?: () => number; getgid?: () => number } = process): RunAs {
  const myUid = typeof proc.getuid === "function" ? proc.getuid() : -1;
  const myGid = typeof proc.getgid === "function" ? proc.getgid() : -1;
  // Non-root (or Windows, where getuid is missing) cannot chown to anybody else.
  if (myUid !== 0) return { uid: myUid, gid: myGid };
  const uid = parseId(env.SERVER_RUN_UID) ?? DEFAULT_ID;
  const gid = parseId(env.SERVER_RUN_GID) ?? parseId(env.SERVER_RUN_UID) ?? DEFAULT_ID;
  return { uid, gid };
}

/** True when ownership/permission handling is possible on this platform (POSIX). */
export const permissionsSupported = () => process.platform !== "win32";

/** Docker `User` value for customer containers, or undefined when it cannot be applied (Windows). */
export function containerUser(env: Env = process.env): string | undefined {
  if (!permissionsSupported()) return undefined;
  const { uid, gid } = resolveRunAs(env);
  if (uid < 0 || gid < 0) return undefined;
  return `${uid}:${gid}`;
}

function wantedMode(isDir: boolean, currentMode: number): number {
  if (isDir) return 0o750;
  return (currentMode & 0o111) !== 0 ? 0o750 : 0o640;
}

/** True when the directory itself already has the target owner and mode (cheap "probably done" check). */
export async function serverDirLooksNormalized(dir: string, runAs: RunAs = resolveRunAs()): Promise<boolean> {
  try {
    const st = await fsp.lstat(dir);
    return st.isDirectory() && st.uid === runAs.uid && st.gid === runAs.gid && (st.mode & 0o7777) === 0o750;
  } catch {
    return false;
  }
}

/* Race safety: everything is changed through an open file descriptor (opened with O_NOFOLLOW), never by
   path, so swapping a file for a symlink between the check and the change cannot redirect chown/chmod.
   On Linux children are also addressed through the parent's descriptor (/proc/self/fd/N), so swapping a
   parent directory for a symlink mid-walk cannot redirect it either. */
const procFd = process.platform === "linux" && existsSync("/proc/self/fd");
const gone = (e: any) => e?.code === "ENOENT";
const isRoot = () => typeof process.getuid === "function" && process.getuid() === 0;

async function openNoFollow(p: string, isDir: boolean, onRepair?: () => void) {
  const flags = C.O_RDONLY | C.O_NOFOLLOW | (isDir ? C.O_DIRECTORY : C.O_NONBLOCK);
  try {
    return await fsp.open(p, flags);
  } catch (e: any) {
    // A non-root panel cannot open its own unreadable file. Without root, chmod can only affect files
    // this same user owns, so granting ourselves read and retrying is safe enough.
    if (e?.code !== "EACCES" || isRoot()) throw e;
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) throw e;
    await fsp.chmod(p, wantedMode(isDir, st.mode));
    onRepair?.();
    return await fsp.open(p, flags);
  }
}

async function fixHandle(h: fsp.FileHandle, runAs: RunAs, res: NormalizeResult): Promise<void> {
  const st = await h.stat();
  if (!st.isDirectory() && (!st.isFile() || st.nlink > 1)) { res.skippedHardlinks++; return; }
  const mode = wantedMode(st.isDirectory(), st.mode);
  let touched = false;
  if (st.uid !== runAs.uid || st.gid !== runAs.gid) { await h.chown(runAs.uid, runAs.gid); touched = true; }
  // Re-chmod after chown: chown clears setuid/setgid bits, and we never want them anyway.
  if ((st.mode & 0o7777) !== mode || touched) { await h.chmod(mode); touched = true; }
  if (touched) res.changed++;
}

// One walk per directory at a time (startup check, debounced reconcile and retries can all ask at once).
const dirQueues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, job: () => Promise<T>): Promise<T> {
  const next = (dirQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(job);
  dirQueues.set(key, next);
  next.finally(() => { if (dirQueues.get(key) === next) dirQueues.delete(key); }).catch(() => undefined);
  return next;
}

/**
 * Recursively give `dir` the secure ownership + modes described above.
 * The top-level directory is fixed LAST so an interrupted run is detected again
 * by serverDirLooksNormalized() and simply repeated.
 */
export async function normalizeServerDir(dir: string, runAs: RunAs = resolveRunAs()): Promise<NormalizeResult> {
  const res: NormalizeResult = { changed: 0, skippedSymlinks: 0, skippedHardlinks: 0, errors: [] };
  if (!permissionsSupported()) return res;
  if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(path.resolve(dir)).root) {
    throw new Error(`Refusing to change permissions on unsafe path: ${dir}`);
  }
  if (runAs.uid < 0 || runAs.gid < 0) return res;
  return serialized(path.resolve(dir), () => walkDir(dir, runAs, res));
}

async function walkDir(dir: string, runAs: RunAs, res: NormalizeResult): Promise<NormalizeResult> {
  const rootStat = await fsp.lstat(dir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Server directory is not a real directory: ${dir}`);
  }

  const walk = async (handle: fsp.FileHandle, shown: string): Promise<void> => {
    const base = procFd ? `/proc/self/fd/${handle.fd}` : shown;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(base, { withFileTypes: true });
    } catch (e: any) {
      if (!gone(e)) res.errors.push(`${shown}: ${e?.code || e?.message}`);
      return;
    }
    for (const entry of entries) {
      const full = path.join(base, entry.name);
      const label = path.join(shown, entry.name);
      let child: fsp.FileHandle | undefined;
      try {
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink()) {
          // Own the link itself (so a container user cannot swap it) but never touch its target or mode.
          if (st.uid !== runAs.uid || st.gid !== runAs.gid) { await fsp.lchown(full, runAs.uid, runAs.gid); res.changed++; }
          res.skippedSymlinks++;
        } else if (st.isDirectory()) {
          // An unreadable folder is repaired, but still reported rather than fixed silently.
          child = await openNoFollow(full, true, () => res.errors.push(`${label}: EACCES (permissions repaired)`));
          await walk(child, label);
          await fixHandle(child, runAs, res);
        } else if (st.isFile()) {
          if (st.nlink > 1) { res.skippedHardlinks++; continue; }
          child = await openNoFollow(full, false);
          await fixHandle(child, runAs, res);
        }
        // sockets, fifos, devices: left alone
      } catch (e: any) {
        if (e?.code === "ELOOP") res.skippedSymlinks++;        // became a symlink after lstat: left alone
        else if (!gone(e)) res.errors.push(`${label}: ${e?.code || e?.message}`); // deleted/renamed mid-walk is fine
      } finally {
        await child?.close();
      }
    }
  };

  const root = await openNoFollow(dir, true);
  try {
    await walk(root, dir);
    await fixHandle(root, runAs, res);
  } catch (e: any) {
    res.errors.push(`${dir}: ${e?.code || e?.message}`);
  } finally {
    await root.close();
  }
  return res;
}

/** Creates the directory if needed and normalizes it. Full recursion only when the top level is not already correct. */
export async function ensureSecureServerDir(dir: string, opts: { force?: boolean; log?: (m: string) => void } = {}): Promise<NormalizeResult | null> {
  await fsp.mkdir(dir, { recursive: true });
  if (!permissionsSupported()) return null;
  const runAs = resolveRunAs();
  if (!opts.force && (await serverDirLooksNormalized(dir, runAs))) return null;
  const res = await normalizeServerDir(dir, runAs);
  const log = opts.log ?? ((m: string) => console.warn(m));
  if (res.errors.length) {
    log(`[permissions] ${res.errors.length} path(s) under ${dir} could not be secured (first: ${res.errors[0]}). ` +
      `The server may fail to start; run the panel as root or set SERVER_RUN_UID/GID to an id that owns these files.`);
  }
  return res;
}

/* ───────────────── Re-owning files the panel itself writes ─────────────────
   When the panel runs as root, everything it creates inside a server folder
   (uploads, file-manager edits, extracted archives, SFTP, mod/modpack downloads)
   is root-owned and the container user could not modify it. Rather than patch every
   call site, writes are followed by a debounced, symlink-safe normalize of that
   server's folder. A second, later pass catches background jobs that outlive the
   HTTP request (modpack installs, large extractions). */

type Run = (d: string) => Promise<unknown>;
interface Pending {
  t1?: NodeJS.Timeout; t2?: NodeJS.Timeout; retry?: NodeJS.Timeout;
  running?: Promise<void>; again: boolean; attempts: number; waitingSince: number; cancelled: boolean; run: Run;
}
const pending = new Map<string, Pending>();
let stopped = false;
const RETRY_LIMIT = 3;

const defaultRun: Run = (d) => normalizeServerDir(d).then((r) => {
  if (r.errors.length) throw new Error(`${r.errors.length} path(s) could not be secured (first: ${r.errors[0]})`);
});

function forget(dir: string, state: Pending) {
  if (!state.t1 && !state.t2 && !state.retry && !state.running && pending.get(dir) === state) pending.delete(dir);
}

function clearTimers(state: Pending) {
  for (const t of [state.t1, state.t2, state.retry]) if (t) clearTimeout(t);
  state.t1 = state.t2 = state.retry = undefined;
}

/** Runs a pass; a request arriving during a pass causes exactly one more pass afterwards. */
function fire(dir: string, state: Pending, retryMs: number): Promise<void> {
  if (state.running) { state.again = true; return state.running; }
  state.waitingSince = 0;
  const loop = async () => {
    do {
      state.again = false;
      try {
        await state.run(dir);
        state.attempts = 0;
      } catch (e: any) {
        if (gone(e)) { state.attempts = 0; continue; } // server/folder deleted: nothing left to secure
        console.warn(`[permissions] reconcile of ${dir} failed:`, e?.message || e);
        if (!state.cancelled && !stopped && state.attempts < RETRY_LIMIT && !state.retry) {
          state.attempts++;
          state.retry = setTimeout(() => { state.retry = undefined; void fire(dir, state, retryMs); }, retryMs * state.attempts);
          state.retry.unref?.();
        }
      }
    } while (state.again && !state.cancelled);
  };
  state.running = loop().finally(() => { state.running = undefined; forget(dir, state); });
  return state.running;
}

export function scheduleServerDirReconcile(
  dir: string,
  opts: { firstMs?: number; secondMs?: number; maxWaitMs?: number; retryMs?: number; run?: Run } = {},
): void {
  if (!permissionsSupported() || stopped) return;
  const { firstMs = 3_000, secondMs = 45_000, maxWaitMs = 30_000, retryMs = 5_000 } = opts;
  let state = pending.get(dir);
  if (!state) { state = { again: false, attempts: 0, waitingSince: 0, cancelled: false, run: defaultRun }; pending.set(dir, state); }
  const st = state;
  st.run = opts.run ?? defaultRun;
  st.attempts = 0;
  const now = Date.now();
  if (!st.waitingSince) st.waitingSince = now;
  // Debounce, but a constant stream of writes must not postpone the first pass for ever.
  if (!st.t1 || now - st.waitingSince + firstMs < maxWaitMs) {
    if (st.t1) clearTimeout(st.t1);
    st.t1 = setTimeout(() => { st.t1 = undefined; void fire(dir, st, retryMs); }, firstMs);
    st.t1.unref?.();
  }
  if (st.t2) clearTimeout(st.t2);
  st.t2 = setTimeout(() => { st.t2 = undefined; void fire(dir, st, retryMs); }, secondMs);
  st.t2.unref?.();
}

/** Cancel all scheduled passes (tests). A pass already running finishes but is not repeated. */
export function cancelScheduledReconciles(): void {
  for (const state of pending.values()) { state.cancelled = true; clearTimers(state); }
  pending.clear();
  stopped = false;
}

/** Shutdown: accept no more requests, run whatever was still waiting once, and wait for it. */
export async function stopReconciles(): Promise<void> {
  stopped = true;
  await Promise.all([...pending].map(async ([dir, state]) => {
    const waiting = !!(state.t1 || state.t2 || state.retry);
    clearTimers(state);
    if (waiting) await fire(dir, state, 0); else await state.running;
  }));
  pending.clear();
}
