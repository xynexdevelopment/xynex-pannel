import os from "os";
import fsp from "fs/promises";
import { readJSON, updateJSON } from "./db.js";
import { notifyAlert } from "./discordWebhook.js";
import { engineMode } from "./docker.js";
import { hostingMode } from "../utils/hostingPolicy.js";

/* Monitoring + alerting.

   Honest scope: remote nodes only run a heartbeat loop (install.sh) - they do not execute anything for the panel -
   so "node monitoring" means liveness (is the heartbeat arriving?) plus the CPU/RAM/disk numbers the heartbeat now
   carries. Old heartbeat scripts keep working; they just report no metrics.

   Everything with logic is a pure function (liveness, thresholds, the alert state machine) so it is unit-tested
   without timers, files or a network. */

/* ─────────────── node heartbeat data ─────────────── */

export interface NodeMetrics {
  cpuPercent: number; memUsedMb: number; memTotalMb: number; diskUsedGb: number; diskTotalGb: number;
  load1: number; uptimeSec: number; agent: string;
}

const num = (v: unknown, min: number, max: number): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : null;
};

/** Validates what a node daemon reports. Anything malformed or out of range makes the whole report be ignored. */
export function sanitizeMetrics(input: any): NodeMetrics | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const cpuPercent = num(input.cpuPercent, 0, 100);
  const memUsedMb = num(input.memUsedMb, 0, 1e9);
  const memTotalMb = num(input.memTotalMb, 1, 1e9);
  const diskUsedGb = num(input.diskUsedGb, 0, 1e7);
  const diskTotalGb = num(input.diskTotalGb, 1, 1e7);
  if ([cpuPercent, memUsedMb, memTotalMb, diskUsedGb, diskTotalGb].some((v) => v === null)) return null;
  if (memUsedMb! > memTotalMb! * 1.01 || diskUsedGb! > diskTotalGb! * 1.01) return null;
  return {
    cpuPercent: cpuPercent!, memUsedMb: memUsedMb!, memTotalMb: memTotalMb!, diskUsedGb: diskUsedGb!, diskTotalGb: diskTotalGb!,
    load1: num(input.load1, 0, 1e6) ?? 0,
    uptimeSec: num(input.uptimeSec, 0, 1e10) ?? 0,
    agent: typeof input.agent === "string" ? input.agent.replace(/[^\w.\-]/g, "").slice(0, 32) : "",
  };
}

export type Liveness = "online" | "offline" | "never";

export function nodeLiveness(lastHeartbeat: unknown, now: number, offlineAfterSec: number): Liveness {
  if (typeof lastHeartbeat !== "string") return "never";
  const t = Date.parse(lastHeartbeat);
  if (!Number.isFinite(t)) return "never";
  return now - t > offlineAfterSec * 1000 ? "offline" : "online";
}

/** Flips node.status between "connected" and "offline" from heartbeat age (mutates `nodes`). Nodes that never
 *  linked ("not_connected") and the implicit local node are left alone. */
export function applyLiveness(nodes: any[], now: number, offlineAfterSec: number): { id: string; from: string; to: string }[] {
  const changes: { id: string; from: string; to: string }[] = [];
  for (const n of nodes) {
    if (!n || n.isLocal || n.status === "not_connected") continue;
    const live = nodeLiveness(n.daemon?.lastHeartbeat, now, offlineAfterSec);
    if (live === "offline" && n.status === "connected") { changes.push({ id: n.id, from: n.status, to: "offline" }); n.status = "offline"; }
    else if (live === "online" && n.status === "offline") { changes.push({ id: n.id, from: n.status, to: "connected" }); n.status = "connected"; }
  }
  return changes;
}

/* ─────────────── thresholds ─────────────── */

export interface AlertThresholds {
  cpuPercent: number; memPercent: number; diskPercent: number;
  offlineAfterSec: number; confirmCycles: number; clearCycles: number; renotifyMinutes: number;
}

const pick = (settingsVal: unknown, envVal: string | undefined, fallback: number, min: number, max: number) => {
  for (const c of [settingsVal, envVal]) {
    const n = typeof c === "string" && c.trim() === "" ? NaN : Number(c);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
  }
  return fallback;
};

/** settings.json keys (alertCpuPercent, ...) win over env vars (ALERT_CPU_PERCENT, ...), then the defaults. */
export function resolveThresholds(settings: any = {}, env: Record<string, string | undefined> = process.env): AlertThresholds {
  return {
    cpuPercent: pick(settings.alertCpuPercent, env.ALERT_CPU_PERCENT, 90, 1, 100),
    memPercent: pick(settings.alertMemPercent, env.ALERT_MEM_PERCENT, 90, 1, 100),
    diskPercent: pick(settings.alertDiskPercent, env.ALERT_DISK_PERCENT, 90, 1, 100),
    offlineAfterSec: pick(settings.alertNodeOfflineSeconds, env.NODE_OFFLINE_AFTER_SECONDS, 120, 45, 86400),
    confirmCycles: pick(settings.alertConfirmCycles, env.ALERT_CONFIRM_CYCLES, 2, 1, 20),
    clearCycles: pick(settings.alertClearCycles, env.ALERT_CLEAR_CYCLES, 2, 1, 20),
    renotifyMinutes: pick(settings.alertRenotifyMinutes, env.ALERT_RENOTIFY_MINUTES, 60, 5, 10080),
  };
}

/* ─────────────── readings -> alert events ─────────────── */

export interface Snapshot {
  panel: { cpuPercent: number; memPercent: number; diskPercent: number | null };
  nodes: { id: string; name: string; liveness: Liveness; metrics: NodeMetrics | null }[];
}
export interface Reading { key: string; label: string; firing: boolean; detail: string }

export function buildReadings(s: Snapshot, t: AlertThresholds): Reading[] {
  const r: Reading[] = [
    { key: "panel:cpu", label: "Panel host CPU high", firing: s.panel.cpuPercent >= t.cpuPercent, detail: `${s.panel.cpuPercent}% (threshold ${t.cpuPercent}%)` },
    { key: "panel:mem", label: "Panel host memory high", firing: s.panel.memPercent >= t.memPercent, detail: `${s.panel.memPercent}% (threshold ${t.memPercent}%)` },
  ];
  if (s.panel.diskPercent !== null) {
    r.push({ key: "panel:disk", label: "Panel host disk almost full", firing: s.panel.diskPercent >= t.diskPercent, detail: `${s.panel.diskPercent}% used (threshold ${t.diskPercent}%)` });
  }
  for (const n of s.nodes) {
    r.push({ key: `node:${n.id}:offline`, label: `Node "${n.name}" is offline`, firing: n.liveness === "offline", detail: `No heartbeat for more than ${t.offlineAfterSec}s` });
    if (n.liveness === "online" && n.metrics) {
      const m = n.metrics;
      const memPct = Math.round((m.memUsedMb / m.memTotalMb) * 100);
      const diskPct = Math.round((m.diskUsedGb / m.diskTotalGb) * 100);
      r.push({ key: `node:${n.id}:cpu`, label: `Node "${n.name}" CPU high`, firing: m.cpuPercent >= t.cpuPercent, detail: `${m.cpuPercent}% (threshold ${t.cpuPercent}%)` });
      r.push({ key: `node:${n.id}:mem`, label: `Node "${n.name}" memory high`, firing: memPct >= t.memPercent, detail: `${memPct}% (threshold ${t.memPercent}%)` });
      r.push({ key: `node:${n.id}:disk`, label: `Node "${n.name}" disk almost full`, firing: diskPct >= t.diskPercent, detail: `${diskPct}% used (threshold ${t.diskPercent}%)` });
    }
  }
  return r;
}

export interface RuleState { bad: number; good: number; firing: boolean; since: number; lastNotified: number; label: string; detail: string }
export interface AlertEvent { type: "firing" | "reminder" | "resolved"; key: string; label: string; detail: string; since: number }

/**
 * Alert state machine. Avoids noise on purpose:
 *  - a condition must hold for `confirmCycles` consecutive checks before the first alert (no one-sample blips)
 *  - while it keeps firing you get a reminder only every `renotifyMinutes`, never a message per check
 *  - it must be clear for `clearCycles` checks before "resolved" is sent (no flapping resolved/firing/resolved)
 *  - rules whose subject disappeared (deleted node) are dropped silently
 */
export function stepAlerts(state: Map<string, RuleState>, readings: Reading[], t: AlertThresholds, now: number): AlertEvent[] {
  const events: AlertEvent[] = [];
  const seen = new Set<string>();
  for (const rd of readings) {
    seen.add(rd.key);
    let s = state.get(rd.key);
    if (!s) { s = { bad: 0, good: 0, firing: false, since: 0, lastNotified: 0, label: rd.label, detail: rd.detail }; state.set(rd.key, s); }
    s.label = rd.label; s.detail = rd.detail;
    if (rd.firing) {
      s.good = 0; s.bad++;
      if (!s.firing && s.bad >= t.confirmCycles) {
        s.firing = true; s.since = now; s.lastNotified = now;
        events.push({ type: "firing", key: rd.key, label: rd.label, detail: rd.detail, since: now });
      } else if (s.firing && now - s.lastNotified >= t.renotifyMinutes * 60_000) {
        s.lastNotified = now;
        events.push({ type: "reminder", key: rd.key, label: rd.label, detail: rd.detail, since: s.since });
      }
    } else {
      s.bad = 0;
      if (s.firing) {
        s.good++;
        if (s.good >= t.clearCycles) {
          events.push({ type: "resolved", key: rd.key, label: rd.label, detail: rd.detail, since: s.since });
          s.firing = false; s.good = 0; s.since = 0;
        }
      } else s.good = 0;
    }
  }
  for (const key of [...state.keys()]) if (!seen.has(key)) state.delete(key);
  return events;
}

export const activeAlerts = (state: Map<string, RuleState>) =>
  [...state.entries()].filter(([, s]) => s.firing).map(([key, s]) => ({ key, label: s.label, detail: s.detail, since: new Date(s.since).toISOString() }));

/* ─────────────── runtime ─────────────── */

let lastCpu = os.cpus().map((c) => ({ ...c.times }));
function sampleHostCpu(): number {
  const now = os.cpus().map((c) => ({ ...c.times }));
  let idle = 0, total = 0;
  now.forEach((t, i) => {
    const p = lastCpu[i] || t;
    idle += t.idle - p.idle;
    total += (t.user - p.user) + (t.nice - p.nice) + (t.sys - p.sys) + (t.idle - p.idle) + (t.irq - p.irq);
  });
  lastCpu = now;
  return total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
}

async function diskPercent(): Promise<number | null> {
  try {
    const s = await (fsp as any).statfs(process.cwd());
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return total > 0 ? Math.round(((total - free) / total) * 100) : null;
  } catch { return null; }
}

const ruleState = new Map<string, RuleState>();
let busy = false;

export async function collectSnapshot(t: AlertThresholds, now = Date.now()): Promise<Snapshot> {
  const nodes: any[] = (await readJSON("nodes.json")) || [];
  const memPercent = Math.round((1 - os.freemem() / os.totalmem()) * 100);
  return {
    panel: { cpuPercent: sampleHostCpu(), memPercent, diskPercent: await diskPercent() },
    nodes: nodes.filter((n) => !n.isLocal).map((n) => ({
      id: n.id, name: n.name || n.id,
      liveness: n.status === "not_connected" ? "never" : nodeLiveness(n.daemon?.lastHeartbeat, now, t.offlineAfterSec),
      metrics: n.daemon?.metrics ?? null,
    })),
  };
}

/** One monitoring pass: reconcile node status, evaluate rules, send notifications. Exported for tests/admin use. */
export async function monitoringTick(io?: { emit: (ev: string, payload: any) => void }, now = Date.now()): Promise<AlertEvent[]> {
  const settings = (await readJSON("settings.json")) || {};
  const t = resolveThresholds(settings);

  // 1. A node whose heartbeat stopped must stop being "connected" - otherwise creation keeps targeting a dead node.
  const current: any[] = (await readJSON("nodes.json")) || [];
  if (applyLiveness(structuredClone(current), now, t.offlineAfterSec).length > 0) {
    let changes: { id: string; from: string; to: string }[] = [];
    await updateJSON<any[]>("nodes.json", [], (nodes) => { changes = applyLiveness(nodes, now, t.offlineAfterSec); return nodes; });
    for (const c of changes) io?.emit("node_status_changed", { id: c.id, status: c.to });
  }

  // 2. Evaluate alert rules (state is kept even when notifications are off, so enabling them doesn't burst).
  const events = stepAlerts(ruleState, buildReadings(await collectSnapshot(t, now), t), t, now);
  if (settings.alertsEnabled !== false) {
    for (const e of events) {
      console.warn(`[alert] ${e.type}: ${e.label} - ${e.detail}`);
      await notifyAlert({ type: e.type, title: e.label, detail: e.detail, since: e.since });
    }
  }
  return events;
}

let timer: NodeJS.Timeout | null = null;
export function startMonitoring(io?: { emit: (ev: string, payload: any) => void }, intervalMs = 30_000) {
  if (timer) return;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await monitoringTick(io); } catch (e) { console.error("[monitoring] tick failed:", e); } finally { busy = false; }
  };
  timer = setInterval(run, intervalMs);
  timer.unref();
  setTimeout(run, 10_000).unref();
}
export function stopMonitoring() { if (timer) { clearInterval(timer); timer = null; } }

/** For the admin API. */
export async function monitoringReport() {
  const settings = (await readJSON("settings.json")) || {};
  const t = resolveThresholds(settings);
  const snap = await collectSnapshot(t);
  return {
    generatedAt: new Date().toISOString(),
    engine: engineMode,
    hostingMode: hostingMode(),
    alertsEnabled: settings.alertsEnabled !== false,
    webhookConfigured: !!settings.discordWebhookUrl,
    thresholds: t,
    panel: { ...snap.panel, uptimeSec: Math.round(os.uptime()), load1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.cpus().length },
    nodes: snap.nodes,
    activeAlerts: activeAlerts(ruleState),
  };
}

/** Test helper. */
export function _resetMonitoringState() { ruleState.clear(); busy = false; }
