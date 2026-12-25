// MOCKED Docker client: proves the selection logic, not behaviour against a real daemon.
import { describe, it, expect, vi } from "vitest";
import { sweepOrphanInstallContainers, withTimeout, pullTimeoutMs } from "../src/server/utils/installTimeout";

const c = (Id: string, name: string, Source: string, Created: number) => ({ Id, Names: ["/" + name], Mounts: [{ Source }], Created });

describe("install recovery", () => {
  it("removes only this panel's old install containers", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const getContainer = vi.fn(() => ({ remove }));
    const docker = { getContainer, listContainers: async () => [
      c("old", "xynex-install-a-1", "/p/.data/servers/a", 10),
      c("new", "xynex-install-b-2", "/p/.data/servers/b", 500),
      c("other-panel", "xynex-install-c-3", "/q/.data/servers/c", 10),
      c("runtime", "xynex-server-a", "/p/.data/servers/a", 10),
    ] };
    expect(await sweepOrphanInstallContainers(docker, "/p/.data/servers", 100_000)).toBe(1);
    expect(getContainer.mock.calls).toEqual([["old"]]);
  });
  it("times out stuck work and passes finished work through", async () => {
    await expect(withTimeout(new Promise(() => {}), 10, "Pull")).rejects.toThrow("Pull timed out");
    await expect(withTimeout(Promise.resolve(1), 1000, "Pull")).resolves.toBe(1);
    expect(pullTimeoutMs({})).toBe(15 * 60_000);
  });
});
