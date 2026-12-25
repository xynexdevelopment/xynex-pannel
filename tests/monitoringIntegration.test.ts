import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";

// db.ts fixes its data directory when first imported, so NOTHING from src/ may be imported statically here:
// chdir into a temp dir first, then import (otherwise the test would write into the real project's .data).
/* ───────── integration: real heartbeat handler + monitoring tick on the (encrypted) JSON store ───────── */
describe("heartbeat handler + monitoring tick", () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-mon-"));
  let db: typeof import("../src/server/services/db");
  let nodesCtl: typeof import("../src/server/controllers/nodes");
  let mon: typeof import("../src/server/services/monitoring");
  const setHeartbeat = (iso: string) => db.updateJSON<any[]>("nodes.json", [], (a) => { a[0].daemon.lastHeartbeat = iso; return a; });
  const raw = () => fs.readFileSync(path.join(tmp, ".data", "nodes.json"), "utf8");

  const call = async (uuid: string, body: any) => {
    const emitted: any[] = [];
    const req: any = { params: { uuid }, body, app: { get: () => ({ emit: (e: string, p: any) => emitted.push([e, p]) }) } };
    let status = 200, payload: any;
    const res: any = { status(c: number) { status = c; return this; }, json(p: any) { payload = p; return this; } };
    await nodesCtl.heartbeatNode(req, res);
    return { status, payload, emitted };
  };

  beforeAll(async () => {
    process.chdir(tmp);
    db = await import("../src/server/services/db");
    nodesCtl = await import("../src/server/controllers/nodes");
    mon = await import("../src/server/services/monitoring");
  });
  afterAll(() => { process.chdir(cwd); fs.removeSync(tmp); vi.restoreAllMocks(); });
  beforeEach(async () => {
    fs.emptyDirSync(path.join(tmp, ".data"));
    mon._resetMonitoringState();
    await db.writeJSON("nodes.json", [
      { id: "n1", name: "EU-1", tokenId: "tid1", token: "super-secret-token", status: "connected", daemon: { ip: "1.2.3.4", lastHeartbeat: new Date().toISOString() } },
    ]);
  });

  it("node tokens are encrypted on disk yet the handler still authenticates against them", async () => {
    expect(raw()).not.toContain("super-secret-token");
    const ok = await call("n1", { tokenId: "tid1", token: "super-secret-token" });
    expect(ok.status).toBe(200);
    expect((await call("n1", { tokenId: "tid1", token: "wrong" })).status).toBe(401);
    expect((await call("nope", { tokenId: "tid1", token: "super-secret-token" })).status).toBe(404);
  });

  it("stores validated metrics, and ignores a malformed report without failing the heartbeat", async () => {
    await call("n1", { tokenId: "tid1", token: "super-secret-token", metrics: { cpuPercent: 42, memUsedMb: 512, memTotalMb: 2048, diskUsedGb: 5, diskTotalGb: 50, load1: 0.2, uptimeSec: 10, agent: "hb-2" } });
    let n = (await db.readJSON("nodes.json"))[0];
    expect(n.daemon.metrics.cpuPercent).toBe(42);
    expect(n.daemon.ip).toBe("1.2.3.4");              // existing daemon data preserved
    const res = await call("n1", { tokenId: "tid1", token: "super-secret-token", metrics: { cpuPercent: 9999 } });
    expect(res.status).toBe(200);
    n = (await db.readJSON("nodes.json"))[0];
    expect(n.daemon.metrics.cpuPercent).toBe(42);     // the bad report did not overwrite the good one
  });

  it("an old daemon with no metrics at all keeps working", async () => {
    expect((await call("n1", { tokenId: "tid1", token: "super-secret-token" })).status).toBe(200);
  });

  it("tick: a silent node goes offline (and the UI is told), a heartbeat brings it back", async () => {
    const io = { emit: vi.fn() };
    await db.updateJSON<any[]>("nodes.json", [], (a) => { a[0].daemon.lastHeartbeat = new Date(Date.now() - 10 * 60_000).toISOString(); return a; });
    await mon.monitoringTick(io);
    expect((await db.readJSON("nodes.json"))[0].status).toBe("offline");
    expect(io.emit).toHaveBeenCalledWith("node_status_changed", { id: "n1", status: "offline" });
    expect((await db.readJSON("nodes.json"))[0].token).toBe("super-secret-token"); // still decrypts after the rewrite

    io.emit.mockClear();
    await mon.monitoringTick(io);
    expect(io.emit).not.toHaveBeenCalled();           // nothing changed -> no event spam

    const hb = await call("n1", { tokenId: "tid1", token: "super-secret-token" });
    expect((await db.readJSON("nodes.json"))[0].status).toBe("connected");
    expect(hb.emitted).toEqual([["node_status_changed", { id: "n1", status: "connected" }]]);
  });

  it("tick: offline alert reaches the webhook once, a reminder is not repeated every tick, recovery is announced", async () => {
    await db.writeJSON("settings.json", { discordWebhookUrl: "https://203.0.113.10/api/webhooks/1/abc", alertsEnabled: true });
    const sent: any[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => { sent.push(JSON.parse(init.body)); return new Response("ok"); }) as any);
    await db.updateJSON<any[]>("nodes.json", [], (a) => { a[0].daemon.lastHeartbeat = new Date(Date.now() - 10 * 60_000).toISOString(); return a; });

    const t0 = Date.now();
    await mon.monitoringTick(undefined, t0);                       // 1st bad check: silent
    expect(sent).toHaveLength(0);
    await mon.monitoringTick(undefined, t0 + 30_000);              // 2nd: fires
    const firing = sent.filter((b) => /EU-1/.test(b.embeds[0].title) && /offline/.test(b.embeds[0].title));
    expect(firing).toHaveLength(1);
    for (let i = 2; i < 8; i++) await mon.monitoringTick(undefined, t0 + i * 30_000);
    expect(sent.filter((b) => /offline/.test(b.embeds[0].title))).toHaveLength(1);   // no spam

    await call("n1", { tokenId: "tid1", token: "super-secret-token" });             // node returns
    await setHeartbeat(new Date(t0 + 9 * 30_000).toISOString());                    // (the test clock is ahead of the real one)
    await mon.monitoringTick(undefined, t0 + 9 * 30_000);
    await setHeartbeat(new Date(t0 + 10 * 30_000).toISOString());
    await mon.monitoringTick(undefined, t0 + 10 * 30_000);
    expect(sent.some((b) => /Resolved/.test(b.embeds[0].title) && /EU-1/.test(b.embeds[0].title))).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("super-secret-token");               // alerts never carry secrets
  });

  it("tick: alertsEnabled=false still reconciles node status but sends nothing", async () => {
    await db.writeJSON("settings.json", { discordWebhookUrl: "https://203.0.113.10/api/webhooks/1/abc", alertsEnabled: false });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((async () => new Response("ok")) as any);
    spy.mockClear();
    await db.updateJSON<any[]>("nodes.json", [], (a) => { a[0].daemon.lastHeartbeat = new Date(Date.now() - 10 * 60_000).toISOString(); return a; });
    await mon.monitoringTick(undefined, Date.now()); await mon.monitoringTick(undefined, Date.now() + 60_000);
    expect(spy).not.toHaveBeenCalled();
    expect((await db.readJSON("nodes.json"))[0].status).toBe("offline");
  });
});
