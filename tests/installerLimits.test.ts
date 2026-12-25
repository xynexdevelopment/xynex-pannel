import os from "os";
import { describe, it, expect } from "vitest";
import { installerHardening } from "../src/server/utils/containerSecurity";

describe("installer container limits (config only, no Docker daemon)", () => {
  it("caps RAM, swap and CPU by default", () => {
    const h = installerHardening({});
    expect(h.Memory).toBe(2048 * 1024 * 1024);
    expect(h.MemorySwap).toBe(h.Memory);
    expect(h.NanoCpus).toBe(Math.min(2, os.availableParallelism()) * 1e9);
  });
  it("honours overrides, ignores junk, never exceeds host CPUs", () => {
    expect(installerHardening({ INSTALLER_MEMORY_MB: "4096" }).Memory).toBe(4096 * 1024 * 1024);
    expect(installerHardening({ INSTALLER_MEMORY_MB: "-1" }).Memory).toBe(2048 * 1024 * 1024);
    expect(installerHardening({ INSTALLER_CPUS: "1000" }).NanoCpus).toBe(os.availableParallelism() * 1e9);
  });
});
