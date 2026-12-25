import { describe, it, expect } from "vitest";
import { decodeCaps, parseProcStatus, checkCapabilities, formatReport, exitCodeFor, parseCgroupNumber, type Row } from "../scripts/lib/smokeHelpers";
import { runtimeHardening } from "../src/server/utils/containerSecurity";

// What `grep CapEff /proc/self/status` prints inside a stock Docker container.
const DOCKER_DEFAULT_CAPEFF = "00000000a80425fb";
const DOCKER_DEFAULT = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SETPCAP", "NET_BIND_SERVICE", "NET_RAW", "SYS_CHROOT", "MKNOD", "AUDIT_WRITE", "SETFCAP"];

describe("capability decoding", () => {
  it("decodes Docker's default capability mask to exactly the documented default set", () => {
    expect([...decodeCaps(DOCKER_DEFAULT_CAPEFF)].sort()).toEqual([...DOCKER_DEFAULT].sort());
  });
  it("decodes edge cases", () => {
    expect(decodeCaps("0000000000000000").size).toBe(0);
    expect(decodeCaps("1").has("CHOWN")).toBe(true);
    expect(decodeCaps("000001ffffffffff").size).toBe(41);   // every capability up to CHECKPOINT_RESTORE
    expect(decodeCaps("0000010000000000").has("CAP_40")).toBe(false); // bit 40 is CHECKPOINT_RESTORE...
  });
  it("rejects garbage", () => {
    expect(() => decodeCaps("not-hex")).toThrow();
    expect(() => decodeCaps("")).toThrow();
  });
  it("parses /proc/self/status", () => {
    const status = "Name:\tsh\nCapInh:\t0000000000000000\nCapEff:\t00000000a80425fb\nNoNewPrivs:\t1\nSeccomp:\t2\n";
    expect(parseProcStatus(status)).toEqual({ capEff: "00000000a80425fb", noNewPrivs: 1 });
    expect(parseProcStatus("nothing here")).toEqual({ capEff: null, noNewPrivs: null });
  });
});

describe("capability verification against the panel's real hardening config", () => {
  const dropped = runtimeHardening({}).CapDrop as string[];
  const mustKeep = ["CHOWN", "SETUID", "SETGID", "KILL"];
  const after = (drop: string[]) => new Set(DOCKER_DEFAULT.filter((c) => !drop.includes(c)));

  it("a container that applied the panel's CapDrop passes", () => {
    expect(checkCapabilities(after(dropped), dropped, mustKeep)).toEqual({ ok: true, problems: [] });
  });
  it("the default profile still leaves the privileges standard images rely on", () => {
    const eff = after(dropped);
    for (const k of [...mustKeep, "DAC_OVERRIDE", "FOWNER"]) expect(eff.has(k)).toBe(true);
    for (const d of ["NET_RAW", "MKNOD", "SETPCAP", "SETFCAP", "AUDIT_WRITE", "FSETID", "SYS_CHROOT"]) expect(eff.has(d)).toBe(false);
  });
  it("detects a drop that was NOT applied (daemon ignored it)", () => {
    const r = checkCapabilities(new Set(DOCKER_DEFAULT), dropped, mustKeep);
    expect(r.ok).toBe(false);
    expect(r.problems.some((p) => p.startsWith("NET_RAW"))).toBe(true);
  });
  it("detects a drop that is too aggressive (would break images)", () => {
    const r = checkCapabilities(after(["CHOWN", ...dropped]), dropped, mustKeep);
    expect(r.ok).toBe(false);
    expect(r.problems.some((p) => p.startsWith("CHOWN"))).toBe(true);
  });
  it("strict mode additionally requires DAC_OVERRIDE/FOWNER/NET_BIND_SERVICE to be gone", () => {
    const strict = runtimeHardening({ CONTAINER_CAP_DROP_STRICT: "true" }).CapDrop as string[];
    expect(checkCapabilities(after(dropped), strict, mustKeep).ok).toBe(false);
    expect(checkCapabilities(after(strict), strict, mustKeep).ok).toBe(true);
  });
});

describe("report", () => {
  const rows: Row[] = [{ name: "a", status: "PASS", detail: "ok" }, { name: "bb", status: "WARN", detail: "meh" }, { name: "c", status: "SKIP", detail: "-" }];
  it("summarises and only FAIL changes the exit code", () => {
    expect(formatReport(rows)).toContain("1 passed, 0 failed, 1 warnings, 1 skipped");
    expect(exitCodeFor(rows)).toBe(0);
    expect(exitCodeFor([...rows, { name: "d", status: "FAIL", detail: "x" }])).toBe(1);
  });
  it("parses cgroup numbers", () => {
    expect(parseCgroupNumber("268435456\n")).toBe(268435456);
    expect(parseCgroupNumber("max")).toBe("max");
    expect(parseCgroupNumber("garbage")).toBeNull();
  });
});
