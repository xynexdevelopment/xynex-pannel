// MOCKED: fake Docker handle and fake quota commands. No kernel enforcement is exercised.
import os from "os";
import path from "path";
import fs from "fs";
import { describe, it, expect, vi, beforeAll } from "vitest";
import { runInstallContainer, installTimeoutMs } from "../src/server/utils/installTimeout";

const fake = (wait: () => Promise<any>) => ({ start: vi.fn(async () => {}), wait: vi.fn(wait), remove: vi.fn(async () => {}) });
const logs = async () => {};

describe("install timeout (mocked Docker)", () => {
  it("force-removes only the hung container", async () => {
    const hung = fake(() => new Promise(() => {}));
    const other = fake(async () => ({}));
    await expect(runInstallContainer(hung, logs, 20)).rejects.toThrow("timed out");
    expect(hung.remove).toHaveBeenCalledWith({ force: true });
    expect(other.remove).not.toHaveBeenCalled();
  });
  it("cleans up after success and after a failed start", async () => {
    const ok = fake(async () => ({ StatusCode: 0 }));
    await expect(runInstallContainer(ok, logs, 1000)).resolves.toEqual({ StatusCode: 0 });
    const bad = fake(async () => ({}));
    bad.start.mockRejectedValueOnce(new Error("boom"));
    await expect(runInstallContainer(bad, logs, 1000)).rejects.toThrow("boom");
    expect(ok.remove).toHaveBeenCalledOnce();
    expect(bad.remove).toHaveBeenCalledOnce();
  });
  it("defaults to 30 minutes", () => expect(installTimeoutMs({ INSTALL_TIMEOUT_MINUTES: "x" })).toBe(1_800_000));
});

describe("disk quota commands (mocked kernel tools)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-"));
  const env = { DISK_QUOTA_MODE: "xfs", DISK_QUOTA_MOUNT: root };
  const mounts = `/dev/x ${root} xfs rw,prjquota 0 0`;
  let apply: typeof import("../src/server/services/diskQuota").applyDiskQuota;
  beforeAll(async () => {
    process.chdir(root); // keep quota-projects.json out of real data
    apply = (await import("../src/server/services/diskQuota")).applyDiskQuota;
  });
  it("sets a hard limit and reuses the project id", async () => {
    const exec = vi.fn(async () => {});
    for (let i = 0; i < 2; i++) await apply(`${root}/s1`, { id: "s1", disk: 2 }, { env, exec, mounts });
    const calls = exec.mock.calls.map((c: any) => c[1][2]);
    expect(calls[1]).toBe("limit -p bhard=2097152k 100001");
    expect(calls[3]).toBe(calls[1]);
  });
  it("fails closed, then recovers", async () => {
    const exec = vi.fn(async () => {});
    const s = { id: "s2", disk: 1 };
    await expect(apply(`${root}/s2`, s, { env, exec, mounts: mounts.replace("prjquota", "noquota") })).rejects.toThrow("prjquota");
    await expect(apply("/elsewhere/s2", s, { env, exec, mounts })).rejects.toThrow("inside");
    expect(exec).not.toHaveBeenCalled();
    exec.mockRejectedValueOnce(new Error("tool failed"));
    await expect(apply(`${root}/s2`, s, { env, exec, mounts })).rejects.toThrow("tool failed");
    await expect(apply(`${root}/s2`, s, { env, exec, mounts })).resolves.toBe(true);
  });
});
