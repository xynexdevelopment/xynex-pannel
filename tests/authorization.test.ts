import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";
import net from "net";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import { spawn, type ChildProcess } from "child_process";
import jwt from "jsonwebtoken";
import { io, type Socket } from "socket.io-client";
import { ruleFor, serverAccess, allows } from "../src/server/services/authorization";

// Boots the real server so routing order, the authorization middleware and sockets are all exercised.
const repo = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-authz-"));
const secret = "s".repeat(40);
const PASSWORD = "correct-horse-battery";
let child: ChildProcess, base = "", output = "";

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
const token = (id: string) => jwt.sign({ id, passwordVersion: 0 }, secret, { expiresIn: "1h", jwtid: `${id}-${Math.random()}` });
const api = async (method: string, url: string, t: string, body?: unknown) => {
  const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
};
const srv = (p = "", id = "s1") => `/api/servers/${id}${p}`;
const connect = (t: string) => new Promise<Socket>((resolve, reject) => {
  const s = io(base, { auth: { token: t }, transports: ["websocket"], reconnection: false });
  s.once("connect", () => resolve(s));
  s.once("connect_error", (e) => { s.close(); reject(e); });
});
const canJoin = (s: Socket, id: string) => new Promise<boolean>((resolve) => {
  const done = (v: boolean) => { clearTimeout(timer); s.off("log", onLog); resolve(v); };
  const onLog = () => done(true);
  const timer = setTimeout(() => done(false), 700);
  s.on("log", onLog);
  s.emit("joinServer", id);
});

const KEY = "xynex-test-readonly", SUBKEY = "xynex-test-demoted";
const hashKey = (k: string) => crypto.createHash("sha256").update(k).digest("hex");

beforeAll(async () => {
  const password = await bcrypt.hash(PASSWORD, 4);
  fs.outputJsonSync(path.join(tmp, ".data/users.json"),
    ["admin", "boss", "none", "files", "props", "power", "stranger", "other", "enrol"].map((id) => ({ id, username: id, password, passwordVersion: 0, role: id === "admin" ? "admin" : "user" })));
  const base1 = { status: "install_failed", name: "n" };
  fs.outputJsonSync(path.join(tmp, ".data/servers.json"), [
    { ...base1, id: "s1", owner: "boss", subUsers: [
      { userId: "none", permissions: "files" }, // malformed: must grant nothing but view
      { userId: "files", permissions: ["files"] },
      { userId: "props", permissions: ["properties"] },
      { userId: "power", permissions: ["start", "console"] },
    ] },
    { ...base1, id: "s2", owner: "other", subUsers: [] },
  ]);
  fs.outputJsonSync(path.join(tmp, ".data/api_keys.json"), [
    { id: "k1", key_hash: hashKey(KEY), created_by: "admin", scopes: ["read"] },
    { id: "k2", key_hash: hashKey(SUBKEY), created_by: "files", scopes: ["*"] },
  ]);
  fs.outputFileSync(path.join(tmp, ".data/servers/s1/server.properties"), "motd=hi\n");
  fs.outputFileSync(path.join(tmp, ".data/servers/s1/secret.txt"), "x");
  fs.outputFileSync(path.join(tmp, "dist/index.html"), "<html></html>");
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(path.join(repo, "node_modules/.bin/tsx"), ["--tsconfig", path.join(repo, "tsconfig.json"), path.join(repo, "server.ts")], {
    cwd: tmp, env: { ...process.env, NODE_ENV: "production", PORT: String(port), JWT_SECRET: secret, SFTP_PORT: String(await freePort()) },
  });
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  for (let i = 0; i < 150 && !output.includes("running on port"); i++) await new Promise((r) => setTimeout(r, 100));
  if (!output.includes("running on port")) throw new Error(`server did not start:\n${output}`);
}, 30_000);
afterAll(() => { child?.kill("SIGKILL"); fs.removeSync(tmp); });

describe("rules", () => {
  it("default to owner/staff only, however the path is spelled", () => {
    expect(ruleFor("POST", "/something-new")).toBe("manage");
    expect(ruleFor("DELETE", "")).toBe("manage");
    expect(ruleFor("POST", "/COMMAND/")).toEqual(["console"]);
    const access = serverAccess({ id: "u" }, { owner: "o", subUsers: [{ userId: "u" }] });
    expect(allows(access, "view")).toBe(true);
    expect(allows(access, ["files"])).toBe(false);
  });
});

describe("HTTP authorization", () => {
  it("read-only sub-users can look but not change or download", async () => {
    const t = token("none");
    expect((await api("GET", srv(), t)).status).toBe(200);
    expect((await api("GET", "/api/servers", t)).body.map((s: any) => s.id)).toEqual(["s1"]);
    expect((await api("GET", srv(), t)).body.subUsers).toBeUndefined();
    for (const [m, p] of [["POST", "/start"], ["POST", "/command"], ["GET", "/files"], ["DELETE", "/files"], ["POST", "/files/save"], ["POST", "/files/upload"], ["POST", "/backups"], ["DELETE", "/backups/a.zip"], ["PUT", "/ipalias"], ["DELETE", ""]]) {
      expect((await api(m, srv(p), t, m === "GET" ? undefined : {})).status, `${m} ${p}`).toBe(403);
    }
  });
  it("grants exactly the permission given", async () => {
    expect((await api("GET", srv("/files?path=secret.txt"), token("files"))).status).toBe(200);
    expect((await api("POST", srv("/command"), token("files"), { command: "op me" })).status).toBe(403);
    expect((await api("POST", srv("/command"), token("power"), { command: "list" })).status).not.toBe(403);
    expect((await api("GET", srv("/files?path=secret.txt"), token("power"))).status).toBe(403);
  });
  it("'properties' opens server.properties and nothing else", async () => {
    const t = token("props");
    expect((await api("GET", srv("/files?path=server.properties"), t)).status).toBe(200);
    expect((await api("POST", srv("/files/save"), t, { filePath: "server.properties", content: "motd=yo\n" })).status).toBe(200);
    expect((await api("GET", srv("/files?path=secret.txt"), t)).status).toBe(403);
    expect((await api("GET", srv("/files?path=server.properties&path=secret.txt"), t)).status).toBe(403);
    expect((await api("POST", srv("/files/save"), t, { filePath: "secret.txt", path: "server.properties", content: "" })).status).toBe(403);
  });
  it("blocks other servers, strangers and self-escalation", async () => {
    expect((await api("GET", srv("", "s2"), token("files"))).status).toBe(403);
    expect((await api("GET", srv("/files", "s2"), token("boss"))).status).toBe(403);
    expect((await api("GET", srv(), token("stranger"))).status).toBe(403);
    for (const id of ["files", "stranger"]) {
      expect((await api("POST", srv("/subusers"), token(id), { userId: id, permissions: ["console"] })).status).toBe(403);
    }
    expect((await api("POST", srv("/subusers"), token("boss"), { userId: "files", permissions: ["root"] })).status).toBe(400);
  });
  it("lets owner and admin manage", async () => {
    for (const id of ["boss", "admin"]) expect((await api("GET", srv("/subusers"), token(id))).status).toBe(200);
  });
  it("API keys are limited by scope and by their creator's role", async () => {
    expect((await api("GET", srv(), KEY)).status).toBe(200);
    expect((await api("POST", srv("/command"), KEY, {})).status).toBe(403);
    expect((await api("POST", srv("/command"), SUBKEY, { command: "x" })).status).toBe(403);
    expect((await api("GET", srv("", "s2"), SUBKEY)).status).toBe(403);
    await expect(connect(KEY)).rejects.toThrow();
  });
});

describe("sockets and revocation", () => {
  it("removes a live sub-user at once and keeps other rooms isolated", async () => {
    const s = await connect(token("power"));
    expect(await canJoin(s, "s2")).toBe(false);
    expect(await canJoin(s, "s1")).toBe(true);
    const owner = await connect(token("boss"));
    expect((await api("DELETE", srv("/subusers/power"), token("boss"))).status).toBe(200);
    expect(await canJoin(s, "s1")).toBe(false);
    expect((await api("GET", srv(), token("power"))).status).toBe(403);
    s.close(); owner.close();
  });
  it("a stale servers.json write cannot restore a removed sub-user", async () => {
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      const db = await import("../src/server/services/db");
      const { updateMembership } = await import("../src/server/services/membership");
      const stale = await db.readJSON("servers.json");
      await updateMembership("s1", (s) => { s.subUsers = []; });
      await db.writeJSON("servers.json", stale);
      expect((await db.readJSON("servers.json"))[0].subUsers).toEqual([]);
    } finally { process.chdir(cwd); }
  });
});

describe("2FA enrolment", () => {
  it("needs the password, and only the session that gave it can finish", async () => {
    const mine = token("enrol"), stolen = token("enrol");
    expect((await api("POST", "/api/auth/2fa/setup", stolen)).status).toBe(403);
    const setup = await api("POST", "/api/auth/2fa/setup", mine, { password: PASSWORD });
    expect(setup.status).toBe(200);
    const code = speakeasy.totp({ secret: setup.body.secret, encoding: "base32" });
    expect((await api("POST", "/api/auth/2fa/confirm", stolen, { code })).status).toBe(400);
    expect((await api("POST", "/api/auth/2fa/confirm", mine, { code })).status).toBe(200);
  });
});
