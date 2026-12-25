import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  hostingMode, nativeEngineAllowed, executionBlockedReason, nativeStartBlockedReason, nativeOwnerBlockedReason,
} from "../src/server/utils/hostingPolicy";

describe("hosting policy (pure)", () => {
  it("defaults to private and only an explicit 'public' switches modes", () => {
    expect(hostingMode({})).toBe("private");
    expect(hostingMode({ HOSTING_MODE: "PUBLIC" })).toBe("public");
    expect(hostingMode({ HOSTING_MODE: "yes" })).toBe("private");
  });

  it("the native engine is allowed by default, but never in public mode or when switched off", () => {
    expect(nativeEngineAllowed({})).toBe(true);
    expect(nativeEngineAllowed({ ALLOW_NATIVE_ENGINE: "false" })).toBe(false);
    expect(nativeEngineAllowed({ HOSTING_MODE: "public" })).toBe(false);
    expect(nativeEngineAllowed({ HOSTING_MODE: "public", ALLOW_NATIVE_ENGINE: "true" })).toBe(false); // public wins
  });

  it("public mode refuses execution unless a real container runtime is present", () => {
    expect(executionBlockedReason("docker", { HOSTING_MODE: "public" })).toBeNull();
    expect(executionBlockedReason("native", { HOSTING_MODE: "public" })).toMatch(/public hosting mode/);
    expect(executionBlockedReason("sandbox", { HOSTING_MODE: "public" })).toMatch(/container isolation/);
    expect(executionBlockedReason("native", {})).toBeNull();   // private mode keeps today's behaviour
    expect(executionBlockedReason("sandbox", {})).toBeNull();
  });

  it("existing native servers cannot be started where native is not allowed", () => {
    expect(nativeStartBlockedReason("native-abc", "native-", { HOSTING_MODE: "public" })).toMatch(/public hosting/);
    expect(nativeStartBlockedReason("native-abc", "native-", { ALLOW_NATIVE_ENGINE: "false" })).toMatch(/disabled/);
    expect(nativeStartBlockedReason("native-abc", "native-", {})).toBeNull();
    expect(nativeStartBlockedReason("deadbeef1234", "native-", { HOSTING_MODE: "public" })).toBeNull(); // a docker container id
  });

  it("native servers can only be owned by admins unless explicitly overridden", () => {
    expect(nativeOwnerBlockedReason("native", "user")).toMatch(/only be owned by admins/);
    expect(nativeOwnerBlockedReason("native", undefined)).toMatch(/only be owned by admins/);
    expect(nativeOwnerBlockedReason("native", "admin")).toBeNull();
    expect(nativeOwnerBlockedReason("native", "owner")).toBeNull();
    expect(nativeOwnerBlockedReason("native", "user", { NATIVE_ALLOW_USER_SERVERS: "true" })).toBeNull();
    expect(nativeOwnerBlockedReason("docker", "user")).toBeNull();   // containers are isolated: any owner is fine
  });
});

// docker.ts decides its engine at import time, so each case loads a fresh copy under a different environment.
describe("docker service gates (this sandbox has no container socket)", () => {
  const saved = { ...process.env };
  beforeEach(() => { vi.resetModules(); delete process.env.HOSTING_MODE; delete process.env.ALLOW_NATIVE_ENGINE; delete process.env.XYNEX_ENGINE; });
  afterEach(() => { process.env = { ...saved }; });

  const load = () => import("../src/server/services/docker");

  it("public mode: nothing is created or started, and nothing is simulated either", async () => {
    process.env.HOSTING_MODE = "public";
    const d = await load();
    expect(d.isNative).toBe(false);
    expect(d.engineMode).toBe("sandbox");
    expect(d.describeEngine()).toMatch(/REFUSED/);
    expect(() => d.assertExecutionAllowed()).toThrow(/public hosting mode/);
    await expect(d.createServerContainer({ id: "s1", port: 25565, ram: 1 })).rejects.toThrow(/public hosting mode/);
    await expect(d.startContainer("sandbox-s1")).rejects.toThrow(/public hosting mode/);
    await expect(d.restartContainer("sandbox-s1")).rejects.toThrow(/public hosting mode/);
  });

  it("public mode also stops pre-existing native servers from starting", async () => {
    process.env.HOSTING_MODE = "public";
    const d = await load();
    await expect(d.startContainer("native-old-server")).rejects.toThrow(/public hosting mode/);
  });

  it("private mode keeps the previous behaviour (native allowed, with a warning in describeEngine)", async () => {
    const d = await load();
    if (process.platform !== "win32") {
      expect(d.engineMode).toBe("native");
      expect(d.describeEngine()).toMatch(/WITHOUT container isolation/);
    }
    expect(() => d.assertExecutionAllowed()).not.toThrow();
  });

  it("ALLOW_NATIVE_ENGINE=false: no native engine, and old native servers are refused", async () => {
    process.env.ALLOW_NATIVE_ENGINE = "false";
    const d = await load();
    expect(d.isNative).toBe(false);
    expect(() => d.assertExecutionAllowed("native-old")).toThrow(/ALLOW_NATIVE_ENGINE=false/);
    expect(() => d.assertExecutionAllowed("sandbox-demo")).not.toThrow();
  });
});
