import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  resolveRunAs, containerUser, normalizeServerDir, serverDirLooksNormalized,
  ensureSecureServerDir, scheduleServerDirReconcile, cancelScheduledReconciles, stopReconciles,
} from "../src/server/utils/serverPermissions.js";

const isPosix = process.platform !== "win32";
const me = { uid: isPosix ? process.getuid!() : 0, gid: isPosix ? process.getgid!() : 0 };
const mode = (p: string) => fs.lstatSync(p).mode & 0o7777;

let tmp: string;
let outside: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-perm-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-outside-"));
});
afterEach(() => {
  cancelScheduledReconciles();
  vi.useRealTimers();
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function hostileTree(root: string) {
  fs.mkdirSync(path.join(root, "plugins/deep"), { recursive: true });
  fs.writeFileSync(path.join(root, "server.properties"), "a=b");
  fs.writeFileSync(path.join(root, "start.sh"), "#!/bin/sh");
  fs.writeFileSync(path.join(root, "plugins/deep/x.jar"), "jar");
  for (const p of ["server.properties", "start.sh", "plugins/deep/x.jar"]) fs.chmodSync(path.join(root, p), p === "start.sh" ? 0o777 : 0o666);
  for (const d of ["", "plugins", "plugins/deep"]) fs.chmodSync(path.join(root, d), 0o777);
}

describe.runIf(isPosix)("resolveRunAs / containerUser", () => {
  it("root panel uses the dedicated id (default 988) and honours overrides", () => {
    const root = { getuid: () => 0, getgid: () => 0 };
    expect(resolveRunAs({}, root)).toEqual({ uid: 988, gid: 988 });
    expect(resolveRunAs({ SERVER_RUN_UID: "2000", SERVER_RUN_GID: "2001" }, root)).toEqual({ uid: 2000, gid: 2001 });
    expect(resolveRunAs({ SERVER_RUN_UID: "2000" }, root)).toEqual({ uid: 2000, gid: 2000 });
  });
  it("ignores garbage ids", () => {
    const root = { getuid: () => 0, getgid: () => 0 };
    for (const bad of ["-1", "abc", "1.5", "99999999999", " "]) expect(resolveRunAs({ SERVER_RUN_UID: bad }, root)).toEqual({ uid: 988, gid: 988 });
  });
  it("a non-root panel can only use its own identity (no chown needed)", () => {
    expect(resolveRunAs({ SERVER_RUN_UID: "0" }, { getuid: () => 1000, getgid: () => 1001 })).toEqual({ uid: 1000, gid: 1001 });
  });
  it("containerUser is uid:gid", () => {
    expect(containerUser({})).toMatch(/^\d+:\d+$/);
  });
});

describe.runIf(isPosix)("normalizeServerDir", () => {
  it("removes every world-accessible bit and keeps executables executable", async () => {
    hostileTree(tmp);
    const res = await normalizeServerDir(tmp, me);
    expect(res.errors).toEqual([]);
    expect(mode(tmp)).toBe(0o750);
    expect(mode(path.join(tmp, "plugins"))).toBe(0o750);
    expect(mode(path.join(tmp, "plugins/deep"))).toBe(0o750);
    expect(mode(path.join(tmp, "server.properties"))).toBe(0o640);
    expect(mode(path.join(tmp, "plugins/deep/x.jar"))).toBe(0o640);
    expect(mode(path.join(tmp, "start.sh"))).toBe(0o750);
  });

  it("strips setuid/setgid bits", async () => {
    fs.writeFileSync(path.join(tmp, "suid"), "x");
    fs.chmodSync(path.join(tmp, "suid"), 0o6755);
    await normalizeServerDir(tmp, me);
    expect(mode(path.join(tmp, "suid")) & 0o7000).toBe(0);
    expect(mode(path.join(tmp, "suid")) & 0o007).toBe(0);
  });

  it("never follows a symlink out of the server directory", async () => {
    const target = path.join(outside, "secret.txt");
    fs.writeFileSync(target, "secret");
    fs.chmodSync(target, 0o666);
    const outDir = path.join(outside, "dir");
    fs.mkdirSync(outDir);
    fs.chmodSync(outDir, 0o777);
    fs.writeFileSync(path.join(outDir, "inner"), "x");
    fs.chmodSync(path.join(outDir, "inner"), 0o666);
    fs.symlinkSync(target, path.join(tmp, "link-file"));
    fs.symlinkSync(outDir, path.join(tmp, "link-dir"));
    const res = await normalizeServerDir(tmp, me);
    expect(res.skippedSymlinks).toBe(2);
    expect(mode(target)).toBe(0o666);
    expect(mode(outDir)).toBe(0o777);
    expect(mode(path.join(outDir, "inner"))).toBe(0o666);
  });

  it("skips files that are hard-linked from elsewhere", async () => {
    const target = path.join(outside, "shared");
    fs.writeFileSync(target, "x");
    fs.chmodSync(target, 0o666);
    fs.linkSync(target, path.join(tmp, "hl"));
    const res = await normalizeServerDir(tmp, me);
    expect(res.skippedHardlinks).toBe(1);
    expect(mode(target)).toBe(0o666);
  });

  it("refuses unsafe roots", async () => {
    await expect(normalizeServerDir("/", me)).rejects.toThrow(/unsafe/);
    await expect(normalizeServerDir("relative/dir", me)).rejects.toThrow(/unsafe/);
    const link = path.join(outside, "rootlink");
    fs.symlinkSync(tmp, link);
    await expect(normalizeServerDir(link, me)).rejects.toThrow(/real directory/);
    fs.writeFileSync(path.join(outside, "afile"), "x");
    await expect(normalizeServerDir(path.join(outside, "afile"), me)).rejects.toThrow(/real directory/);
  });

  it("is idempotent and reports nothing to change the second time", async () => {
    hostileTree(tmp);
    await normalizeServerDir(tmp, me);
    const again = await normalizeServerDir(tmp, me);
    expect(again.changed).toBe(0);
  });

  it("an unreadable subdirectory is reported, not silently ignored", async () => {
    if (me.uid === 0) return; // root can read everything
    fs.mkdirSync(path.join(tmp, "locked"));
    fs.chmodSync(path.join(tmp, "locked"), 0o000);
    const res = await normalizeServerDir(tmp, me);
    fs.chmodSync(path.join(tmp, "locked"), 0o700);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it.runIf(isPosix && process.getuid!() === 0)("as root: hands files to the dedicated user, links included", async () => {
    hostileTree(tmp);
    fs.symlinkSync("/etc/hostname", path.join(tmp, "l"));
    const runAs = { uid: 988, gid: 988 };
    await normalizeServerDir(tmp, runAs);
    for (const p of ["", "plugins", "server.properties", "plugins/deep/x.jar"]) {
      const st = fs.lstatSync(path.join(tmp, p));
      expect([st.uid, st.gid]).toEqual([988, 988]);
    }
    const link = fs.lstatSync(path.join(tmp, "l"));
    expect([link.uid, link.gid]).toEqual([988, 988]);
    expect(fs.statSync("/etc/hostname").uid).toBe(0); // target untouched
  });
});

describe.runIf(isPosix)("serverDirLooksNormalized / ensureSecureServerDir", () => {
  it("detects a legacy 777 folder, then a normalized one", async () => {
    hostileTree(tmp);
    expect(await serverDirLooksNormalized(tmp, me)).toBe(false);
    await normalizeServerDir(tmp, me);
    expect(await serverDirLooksNormalized(tmp, me)).toBe(true);
    expect(await serverDirLooksNormalized(path.join(tmp, "nope"), me)).toBe(false);
  });

  it("creates a missing directory without leaving it world-accessible", async () => {
    const dir = path.join(tmp, "new-server");
    await ensureSecureServerDir(dir);
    expect(mode(dir) & 0o007).toBe(0);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("repairs a legacy folder on the next ensure", async () => {
    hostileTree(tmp);
    await ensureSecureServerDir(tmp);
    expect(mode(path.join(tmp, "plugins/deep/x.jar")) & 0o007).toBe(0);
  });
});

describe("scheduleServerDirReconcile", () => {
  it("debounces bursts into one pass and runs a second, later pass", async () => {
    vi.useFakeTimers();
    const run = vi.fn().mockResolvedValue(undefined);
    for (let i = 0; i < 20; i++) scheduleServerDirReconcile("/srv/a", { firstMs: 100, secondMs: 1000, run });
    await vi.advanceTimersByTimeAsync(99);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("never runs two passes for one directory at the same time", async () => {
    vi.useFakeTimers();
    let active = 0, maxActive = 0;
    const run = vi.fn(async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 500)); active--; });
    scheduleServerDirReconcile("/srv/b", { firstMs: 10, secondMs: 100, run });
    await vi.advanceTimersByTimeAsync(2000);
    expect(maxActive).toBe(1);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("a failing pass does not throw out of the timer", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const run = vi.fn().mockRejectedValue(new Error("boom"));
    scheduleServerDirReconcile("/srv/c", { firstMs: 10, secondMs: 50, run });
    await vi.advanceTimersByTimeAsync(100);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe.runIf(isPosix)("reconcile race conditions", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("never overlaps passes and never loses a request made during one (including around the second pass)", async () => {
    let active = 0, max = 0, runs = 0;
    const run = async () => { active++; max = Math.max(max, active); runs++; await wait(60); active--; };
    scheduleServerDirReconcile("/srv/race", { firstMs: 5, secondMs: 10, run });
    await wait(25); // both timers fired, first pass still running
    scheduleServerDirReconcile("/srv/race", { firstMs: 5, secondMs: 10, run });
    await wait(400);
    expect(max).toBe(1);
    expect(runs).toBeGreaterThanOrEqual(2);
  });

  it("a constant stream of changes cannot postpone the first pass for ever", async () => {
    const run = vi.fn(async () => {});
    for (let i = 0; i < 20; i++) { scheduleServerDirReconcile("/srv/busy", { firstMs: 40, secondMs: 5000, maxWaitMs: 100, run }); await wait(15); }
    expect(run).toHaveBeenCalled();
  });

  it("retries a failed pass, and stops retrying a deleted directory", async () => {
    let calls = 0;
    scheduleServerDirReconcile("/srv/flaky", { firstMs: 5, secondMs: 5000, retryMs: 10, run: async () => { if (++calls === 1) throw new Error("EBUSY"); } });
    const run = vi.fn(async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); });
    scheduleServerDirReconcile("/srv/deleted", { firstMs: 5, secondMs: 5000, retryMs: 10, run });
    await wait(100);
    expect(calls).toBe(2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("shutdown flushes what was waiting and accepts nothing new", async () => {
    const run = vi.fn(async () => {});
    scheduleServerDirReconcile("/srv/shutdown", { firstMs: 10_000, secondMs: 20_000, run });
    await stopReconciles();
    scheduleServerDirReconcile("/srv/shutdown", { firstMs: 1, secondMs: 2, run });
    await wait(20);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("survives files being created, renamed, swapped for symlinks and deleted mid-walk", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-churn-"));
    const outside = path.join(os.tmpdir(), `xynex-outside-${process.pid}`);
    fs.writeFileSync(outside, "secret"); fs.chmodSync(outside, 0o600);
    for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(root, `d${i}`));
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(root, `d${i % 5}`, `f${i}`), "x");
    let stop = false;
    const churn = (async () => {
      for (let i = 0; !stop; i++) {
        const p = path.join(root, `d${i % 5}`, `f${i % 150}`);
        fs.rmSync(p, { force: true });
        if (i % 2) fs.symlinkSync(outside, p); else fs.writeFileSync(p, "y");
        if (i % 7 === 0 && fs.existsSync(p)) { fs.renameSync(p, p + ".r"); fs.renameSync(p + ".r", p); }
        await new Promise((r) => setImmediate(r));
      }
    })();
    const me = { uid: process.getuid!(), gid: process.getgid!() };
    const results = await Promise.all([normalizeServerDir(root, me), normalizeServerDir(root, me), normalizeServerDir(root, me)]);
    stop = true; await churn;
    expect(results.flatMap((r) => r.errors)).toEqual([]);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o600);
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { force: true });
  });
});
