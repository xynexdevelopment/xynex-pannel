import { describe, it, expect, beforeEach } from "vitest";
import {
  sanitizeMetrics, nodeLiveness, applyLiveness, resolveThresholds, buildReadings, stepAlerts, activeAlerts,
  type RuleState, type Reading, type AlertThresholds, type Snapshot,
} from "../src/server/services/monitoring";

const T: AlertThresholds = { cpuPercent: 90, memPercent: 90, diskPercent: 90, offlineAfterSec: 120, confirmCycles: 2, clearCycles: 2, renotifyMinutes: 60 };
const GOOD_METRICS = { cpuPercent: 12, memUsedMb: 1000, memTotalMb: 4000, diskUsedGb: 20, diskTotalGb: 100, load1: 0.5, uptimeSec: 999, agent: "hb-2" };

describe("heartbeat metrics validation", () => {
  it("accepts a sane report (numbers or numeric strings, as bash sends them)", () => {
    expect(sanitizeMetrics(GOOD_METRICS)).toMatchObject({ cpuPercent: 12, memTotalMb: 4000, agent: "hb-2" });
    expect(sanitizeMetrics({ ...GOOD_METRICS, cpuPercent: "37", memUsedMb: "1" })?.cpuPercent).toBe(37);
  });
  it.each([
    ["not an object", "hello"], ["array", [1, 2]], ["null", null],
    ["cpu > 100", { ...GOOD_METRICS, cpuPercent: 250 }],
    ["negative", { ...GOOD_METRICS, memUsedMb: -1 }],
    ["NaN", { ...GOOD_METRICS, diskTotalGb: "abc" }],
    ["Infinity", { ...GOOD_METRICS, cpuPercent: Infinity }],
    ["missing field", { cpuPercent: 5 }],
    ["used > total (memory)", { ...GOOD_METRICS, memUsedMb: 9000 }],
    ["used > total (disk)", { ...GOOD_METRICS, diskUsedGb: 500 }],
    ["zero total", { ...GOOD_METRICS, memTotalMb: 0 }],
  ])("ignores a malformed report: %s", (_n, input) => {
    expect(sanitizeMetrics(input)).toBeNull();
  });
  it("strips junk from the agent string", () => {
    expect(sanitizeMetrics({ ...GOOD_METRICS, agent: "<script>alert(1)</script>".padEnd(80, "x") })!.agent).not.toMatch(/[<>()/]/);
  });
});

describe("liveness", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  it("classifies by heartbeat age", () => {
    expect(nodeLiveness("2026-01-01T11:59:30Z", now, 120)).toBe("online");
    expect(nodeLiveness("2026-01-01T11:57:00Z", now, 120)).toBe("offline");
    expect(nodeLiveness(null, now, 120)).toBe("never");
    expect(nodeLiveness("garbage", now, 120)).toBe("never");
  });
  it("flips status in both directions and leaves unlinked/local nodes alone", () => {
    const nodes: any[] = [
      { id: "a", status: "connected", daemon: { lastHeartbeat: "2026-01-01T11:00:00Z" } },   // went quiet
      { id: "b", status: "offline", daemon: { lastHeartbeat: "2026-01-01T11:59:50Z" } },     // came back
      { id: "c", status: "connected", daemon: { lastHeartbeat: "2026-01-01T11:59:50Z" } },   // fine
      { id: "d", status: "not_connected", daemon: { lastHeartbeat: null } },                  // never linked
      { id: "e", status: "connected", isLocal: true, daemon: {} },                            // implicit local node
    ];
    const changes = applyLiveness(nodes, now, 120);
    expect(changes).toEqual([{ id: "a", from: "connected", to: "offline" }, { id: "b", from: "offline", to: "connected" }]);
    expect(nodes.map((n) => n.status)).toEqual(["offline", "connected", "connected", "not_connected", "connected"]);
    expect(applyLiveness(nodes, now, 120)).toEqual([]); // idempotent
  });
});

describe("thresholds", () => {
  it("has defaults, lets settings beat env, and ignores nonsense", () => {
    expect(resolveThresholds({}, {})).toMatchObject({ cpuPercent: 90, offlineAfterSec: 120, confirmCycles: 2 });
    expect(resolveThresholds({ alertCpuPercent: 75 }, { ALERT_CPU_PERCENT: "60" }).cpuPercent).toBe(75);
    expect(resolveThresholds({}, { ALERT_CPU_PERCENT: "60" }).cpuPercent).toBe(60);
    const bad = resolveThresholds({ alertCpuPercent: "abc", alertMemPercent: 0, alertDiskPercent: 101, alertNodeOfflineSeconds: 5, alertRenotifyMinutes: "" }, {});
    expect(bad).toMatchObject({ cpuPercent: 90, memPercent: 90, diskPercent: 90, offlineAfterSec: 120, renotifyMinutes: 60 });
  });
});

describe("readings", () => {
  const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
    panel: { cpuPercent: 10, memPercent: 20, diskPercent: 30 },
    nodes: [{ id: "n1", name: "EU-1", liveness: "online", metrics: GOOD_METRICS as any }],
    ...over,
  });
  it("is quiet when everything is healthy", () => {
    expect(buildReadings(snap(), T).filter((r) => r.firing)).toEqual([]);
  });
  it("flags panel and node resource thresholds", () => {
    const r = buildReadings(snap({
      panel: { cpuPercent: 95, memPercent: 20, diskPercent: 97 },
      nodes: [{ id: "n1", name: "EU-1", liveness: "online", metrics: { ...GOOD_METRICS, memUsedMb: 3800 } as any }],
    }), T).filter((x) => x.firing).map((x) => x.key).sort();
    expect(r).toEqual(["node:n1:mem", "panel:cpu", "panel:disk"]);
  });
  it("an offline node is one alert - stale metrics are not evaluated", () => {
    const r = buildReadings(snap({ nodes: [{ id: "n1", name: "EU-1", liveness: "offline", metrics: { ...GOOD_METRICS, cpuPercent: 99 } as any }] }), T);
    expect(r.filter((x) => x.firing).map((x) => x.key)).toEqual(["node:n1:offline"]);
    expect(r.some((x) => x.key === "node:n1:cpu")).toBe(false);
  });
  it("a node that never linked raises nothing, and a missing disk reading is skipped", () => {
    const r = buildReadings(snap({ panel: { cpuPercent: 1, memPercent: 1, diskPercent: null }, nodes: [{ id: "x", name: "new", liveness: "never", metrics: null }] }), T);
    expect(r.filter((x) => x.firing)).toEqual([]);
    expect(r.some((x) => x.key === "panel:disk")).toBe(false);
  });
});

describe("alert state machine (noise control)", () => {
  const rd = (firing: boolean, key = "panel:cpu"): Reading[] => [{ key, label: "CPU high", firing, detail: "95%" }];
  const MIN = 60_000;
  let st: Map<string, RuleState>;
  beforeEach(() => { st = new Map(); });

  it("needs the condition to hold for confirmCycles before alerting (a one-sample blip is silent)", () => {
    expect(stepAlerts(st, rd(true), T, 0)).toEqual([]);
    expect(stepAlerts(st, rd(false), T, 30_000)).toEqual([]);
    expect(stepAlerts(st, rd(true), T, 60_000)).toEqual([]);
    expect(stepAlerts(st, rd(false), T, 90_000)).toEqual([]);
    expect(activeAlerts(st)).toEqual([]);
  });

  it("fires once, then stays quiet while the problem persists", () => {
    stepAlerts(st, rd(true), T, 0);
    const ev = stepAlerts(st, rd(true), T, 30_000);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "firing", key: "panel:cpu" });
    for (let i = 2; i < 40; i++) expect(stepAlerts(st, rd(true), T, i * 30_000)).toEqual([]); // 19 more minutes of the same problem
    expect(activeAlerts(st)).toHaveLength(1);
  });

  it("sends a reminder only after renotifyMinutes, then waits again", () => {
    stepAlerts(st, rd(true), T, 0); stepAlerts(st, rd(true), T, 30_000);              // fired at t=30s
    expect(stepAlerts(st, rd(true), T, 59 * MIN)).toEqual([]);
    expect(stepAlerts(st, rd(true), T, 91 * MIN).map((e) => e.type)).toEqual(["reminder"]);
    expect(stepAlerts(st, rd(true), T, 100 * MIN)).toEqual([]);
    expect(stepAlerts(st, rd(true), T, 152 * MIN).map((e) => e.type)).toEqual(["reminder"]);
  });

  it("needs clearCycles healthy checks before 'resolved' (no flapping), and resolves exactly once", () => {
    stepAlerts(st, rd(true), T, 0); stepAlerts(st, rd(true), T, 30_000);              // firing
    expect(stepAlerts(st, rd(false), T, 60_000)).toEqual([]);                          // 1 good
    expect(stepAlerts(st, rd(true), T, 90_000)).toEqual([]);                           // relapse: still the same incident
    expect(stepAlerts(st, rd(false), T, 120_000)).toEqual([]);
    const ev = stepAlerts(st, rd(false), T, 150_000);
    expect(ev.map((e) => e.type)).toEqual(["resolved"]);
    expect(stepAlerts(st, rd(false), T, 180_000)).toEqual([]);
    expect(activeAlerts(st)).toEqual([]);
  });

  it("a new incident after resolution fires again", () => {
    stepAlerts(st, rd(true), T, 0); stepAlerts(st, rd(true), T, 30_000);
    stepAlerts(st, rd(false), T, 60_000); stepAlerts(st, rd(false), T, 90_000);
    stepAlerts(st, rd(true), T, 120_000);
    expect(stepAlerts(st, rd(true), T, 150_000).map((e) => e.type)).toEqual(["firing"]);
  });

  it("rules are independent, and rules whose subject vanished (deleted node) are dropped silently", () => {
    const both: Reading[] = [...rd(true, "node:a:offline"), ...rd(true, "node:b:offline")];
    stepAlerts(st, both, T, 0);
    expect(stepAlerts(st, both, T, 30_000).map((e) => e.key).sort()).toEqual(["node:a:offline", "node:b:offline"]);
    expect(stepAlerts(st, rd(true, "node:a:offline"), T, 60_000)).toEqual([]);         // node b deleted: no event
    expect(activeAlerts(st).map((a) => a.key)).toEqual(["node:a:offline"]);
  });

  it("confirmCycles=1 alerts immediately", () => {
    expect(stepAlerts(st, rd(true), { ...T, confirmCycles: 1 }, 0).map((e) => e.type)).toEqual(["firing"]);
  });
});
