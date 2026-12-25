import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";
import net from "net";
import { spawn, type ChildProcess } from "child_process";
import jwt from "jsonwebtoken";
import { io, type Socket } from "socket.io-client";

// Boots the real server.ts in a temporary directory, so the actual socket code is exercised.
const repo = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-sock-"));
const secret = "s".repeat(40);
let child: ChildProcess, base = "", output = "";

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
const token = (id: string, extra = {}) => jwt.sign({ id, passwordVersion: 0, ...extra }, secret, { expiresIn: "1h", jwtid: `${id}-${Math.random()}` });
const connect = (t: string) => new Promise<Socket>((resolve, reject) => {
  const s = io(base, { auth: { token: t }, transports: ["websocket"], reconnection: false });
  s.once("connect", () => resolve(s));
  s.once("connect_error", (e) => { s.close(); reject(e); });
});
/** True if joining the server's room yields its replayed status line. */
const canJoin = (s: Socket, id: string) => new Promise<boolean>((resolve) => {
  const done = (v: boolean) => { clearTimeout(timer); s.off("log", onLog); resolve(v); };
  const onLog = () => done(true);
  const timer = setTimeout(() => done(false), 700);
  s.on("log", onLog);
  s.emit("joinServer", id);
});
const disconnected = (s: Socket) => new Promise<boolean>((resolve) => {
  if (s.disconnected) return resolve(true);
  const timer = setTimeout(() => resolve(false), 3000);
  s.once("disconnect", () => { clearTimeout(timer); resolve(true); });
});
const post = (url: string, t: string) => fetch(base + url, { method: "POST", headers: { authorization: `Bearer ${t}` } });

beforeAll(async () => {
  fs.outputJsonSync(path.join(tmp, ".data/users.json"), ["a", "b", "c", "d"].map((id) => ({ id, username: `user-${id}`, role: "user", password: "x", passwordVersion: 0 })));
  fs.outputJsonSync(path.join(tmp, ".data/servers.json"), [{ id: "srv1", name: "one", owner: "a", status: "install_failed", subUsers: [] }]);
  fs.outputFileSync(path.join(tmp, "dist/index.html"), "<html></html>");
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(path.join(repo, "node_modules/.bin/tsx"), ["--tsconfig", path.join(repo, "tsconfig.json"), path.join(repo, "server.ts")], {
    cwd: tmp,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), JWT_SECRET: secret, SFTP_PORT: String(await freePort()) },
  });
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  for (let i = 0; i < 150 && !output.includes("running on port"); i++) await new Promise((r) => setTimeout(r, 100));
  if (!output.includes("running on port")) throw new Error(`server did not start:\n${output}`);
}, 30_000);
afterAll(() => { child?.kill("SIGKILL"); fs.removeSync(tmp); });

describe("Socket.IO authorization", () => {
  it("rejects missing, pre-auth and stale tokens", async () => {
    await expect(connect("junk")).rejects.toThrow();
    await expect(connect(token("a", { stage: "2fa" }))).rejects.toThrow();
    await expect(connect(token("a", { passwordVersion: 9 }))).rejects.toThrow();
  });

  it("only lets people with access subscribe to a server", async () => {
    const owner = await connect(token("a")), stranger = await connect(token("b"));
    expect(await canJoin(owner, "srv1")).toBe(true);
    expect(await canJoin(stranger, "srv1")).toBe(false);
    expect(await canJoin(stranger, "../../etc")).toBe(false);
    owner.close(); stranger.close();
  });

  it("logout disconnects that session at once and it cannot reconnect", async () => {
    const t = token("c");
    const s = await connect(t);
    const gone = disconnected(s);
    await post("/api/auth/logout", t);
    expect(await gone).toBe(true);
    await expect(connect(t)).rejects.toThrow();
  });

  it("logout-all disconnects every socket of that user only", async () => {
    const t = token("d");
    const mine = await connect(t), mine2 = await connect(token("d")), other = await connect(token("b"));
    const gone = Promise.all([disconnected(mine), disconnected(mine2)]);
    await post("/api/auth/logout-all", t);
    expect(await gone).toEqual([true, true]);
    expect(other.connected).toBe(true);
    other.close();
  });

  it("a change made outside the API cuts the socket on its next event", async () => {
    const s = await connect(token("b"));
    const users = fs.readJsonSync(path.join(tmp, ".data/users.json"));
    users.find((u: any) => u.id === "b").passwordVersion = 5;
    fs.writeJsonSync(path.join(tmp, ".data/users.json"), users);
    const gone = disconnected(s);
    s.emit("joinServer", "srv1");
    expect(await gone).toBe(true);
  });
});
