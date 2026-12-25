import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import crypto from "crypto";
import type { Server } from "http";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-acct-"));
const cwd = process.cwd();
const SECRET = speakeasy.generateSecret({ length: 20 }).base32;
const PASSWORD = "correct-horse-battery";
const totp = (step = 0) => speakeasy.totp({ secret: SECRET, encoding: "base32", time: Date.now() / 1000 + step * 30 });

let server: Server, base = "", ipCounter = 0, run = 0;
let db: any, sessions: any, rc: any, captcha: any, rl: any, recover: any;
let ids: { admin: string; user: string; other: string; twofa: string };
let codes: string[] = [];

async function api(method: string, url: string, token?: string, body?: unknown) {
  ipCounter++;
  const res = await fetch(base + url, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `203.0.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}
const userRow = async (id: string) => (await db.readJSON("users.json")).find((u: any) => u.id === id);
const tokenFor = async (id: string) => sessions.issueSession(await userRow(id), { ip: "198.51.100.7", userAgent: "vitest" });
function solved() {
  const c = captcha.createChallenge();
  captcha.verifyChallenge(c.challengeId, c.options.find((o: any) => o.emoji === c.target).id);
  return c.challengeId;
}
const login = (username: string, password = PASSWORD) => api("POST", "/api/auth/login", undefined, { username, password, challengeId: solved() });

beforeAll(async () => {
  process.chdir(tmp);
  process.env.JWT_SECRET = "z".repeat(40);
  const express = (await import("express")).default;
  db = await import("../src/server/services/db");
  sessions = await import("../src/server/services/sessions");
  rc = await import("../src/server/services/recoveryCodes");
  captcha = await import("../src/server/services/captcha");
  rl = await import("../src/server/middleware/rateLimit");
  recover = (await import("../scripts/security-recover")).recover;
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(express.json());
  app.use("/api/auth", (await import("../src/server/routes/auth")).default);
  app.use("/api/system", (await import("../src/server/routes/system")).default);
  app.use("/api/admin/api-keys", (await import("../src/server/routes/api-keys")).default);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(() => { server.close(); process.chdir(cwd); fs.removeSync(tmp); });

beforeEach(async () => {
  // Fresh ids each test so per-user rate limiters do not carry over.
  run++;
  ids = { admin: `a${run}`, user: `u${run}`, other: `o${run}`, twofa: `t${run}` };
  const hash = await bcrypt.hash(PASSWORD, 4);
  const made = rc.generateRecoveryCodes();
  codes = made.codes;
  await db.writeJSON("settings.json", {});
  await db.writeJSON("api_keys.json", []);
  await db.writeJSON("users.json", [
    { id: ids.admin, username: "boss", role: "admin", password: hash, passwordVersion: 0 },
    { id: ids.user, username: "alice", role: "user", password: hash, passwordVersion: 0 },
    { id: ids.other, username: "mallory", role: "user", password: hash, passwordVersion: 0 },
    { id: ids.twofa, username: "tina", role: "user", password: hash, passwordVersion: 0, twoFactorEnabled: true, twoFactorSecret: SECRET, recoveryCodeHashes: made.hashes },
  ]);
  for (const k of ["login:boss", "login:alice", "login:tina"]) rl.loginAttempts.reset(k);
});

const preAuth = async () => (await login("tina")).body.tempToken as string;
const verify = (tempToken: string, code: string) => api("POST", "/api/auth/2fa/verify-login", undefined, { tempToken, code });

describe("recovery codes", () => {
  it("generates 10 distinct codes and stores only their hashes", async () => {
    expect(new Set(codes).size).toBe(10);
    const raw = fs.readFileSync(path.join(tmp, ".data/users.json"), "utf8");
    for (const c of codes) { expect(raw).not.toContain(c); expect(raw).not.toContain(c.replace(/-/g, "")); }
    expect((await userRow(ids.twofa)).recoveryCodeHashes).toContain(crypto.createHash("sha256").update(codes[0].replace(/-/g, "")).digest("hex"));
  });

  it("a valid code works once; reuse and invalid codes fail; nothing sensitive is logged", async () => {
    const first = await verify(await preAuth(), codes[0].toLowerCase());
    expect(first.status).toBe(200);
    expect(first.body.token).toBeTruthy();
    expect(first.body.recoveryCodesRemaining).toBe(9);
    expect((await verify(await preAuth(), codes[0])).status).toBe(401);
    expect((await verify(await preAuth(), "AAAA-BBBB-CCCC-DDDD")).status).toBe(401);
    const log = fs.readFileSync(path.join(tmp, ".data/security-audit.log"), "utf8");
    expect(log).toContain("auth.2fa.recovery_code_used");
    expect(log).not.toContain(codes[0]);
  });

  it("concurrent requests cannot spend the same code twice (separate and shared pre-auth tokens)", async () => {
    const tokens = [await preAuth(), await preAuth(), await preAuth()];
    const results = await Promise.all(tokens.map((t) => verify(t, codes[1])));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const shared = await preAuth();
    const again = await Promise.all([verify(shared, codes[2]), verify(shared, codes[3])]);
    expect(again.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await userRow(ids.twofa)).recoveryCodeHashes).toHaveLength(8);
  });

  it("throttles guessing, including parallel guessing", async () => {
    const t = await preAuth();
    const results = await Promise.all(Array.from({ length: 8 }, () => verify(t, "AAAA-BBBB-CCCC-DDDD")));
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it("regeneration needs reauthentication and a live session, and cancels the old codes", async () => {
    const token = await tokenFor(ids.twofa);
    const url = "/api/auth/2fa/recovery-codes";
    expect((await api("POST", url, token, { password: "wrong", code: totp() })).status).toBe(403);
    expect((await api("POST", url, token, { password: PASSWORD, code: "000000x" })).status).toBe(403);
    const jwt = (await import("jsonwebtoken")).default;
    const expired = jwt.sign({ id: ids.twofa, passwordVersion: 0, exp: Math.floor(Date.now() / 1000) - 10 }, "z".repeat(40));
    expect((await api("POST", url, expired, { password: PASSWORD, code: totp() })).status).toBe(401);
    const ok = await api("POST", url, token, { password: PASSWORD, code: totp() });
    expect(ok.status).toBe(200);
    expect(ok.body.recoveryCodes).toHaveLength(10);
    expect((await verify(await preAuth(), codes[0])).status).toBe(401);
    expect((await verify(await preAuth(), ok.body.recoveryCodes[0])).status).toBe(200);
  });

  it("a password change invalidates a pending 2FA step", async () => {
    const pending = await preAuth();
    const token = await tokenFor(ids.twofa);
    expect((await api("PUT", "/api/auth/password", token, { oldPassword: PASSWORD, newPassword: "another-password-1" })).status).toBe(200);
    expect((await verify(pending, codes[0])).status).toBe(401);
  });
});

describe("admin 2FA policy", () => {
  const enable = async (graceDays: number) => {
    const rows = await db.readJSON("users.json");
    rows.push({ id: `c${run}`, username: "compliant", role: "admin", password: await bcrypt.hash(PASSWORD, 4), passwordVersion: 0, twoFactorEnabled: true, twoFactorSecret: SECRET });
    await db.writeJSON("users.json", rows);
    const t = await tokenFor(`c${run}`);
    const r = await api("PUT", "/api/auth/2fa/policy", t, { requireAdmin2FA: true, graceDays, password: PASSWORD, code: totp() });
    expect(r.status).toBe(200);
    return t;
  };

  it("cannot be enabled by an admin without 2FA (no lockout) or by a normal user", async () => {
    const body = { requireAdmin2FA: true, graceDays: 0, password: PASSWORD, code: totp() };
    expect((await api("PUT", "/api/auth/2fa/policy", await tokenFor(ids.admin), body)).status).toBe(400);
    expect((await api("PUT", "/api/auth/2fa/policy", await tokenFor(ids.twofa), body)).status).toBe(403);
  });

  it("grace period allows access; afterwards only enrolment works, for old sessions and API keys too", async () => {
    const lazy = await tokenFor(ids.admin);
    const key = (await api("POST", "/api/admin/api-keys", lazy, { label: "k" })).body.key;
    await enable(7);
    expect((await api("GET", "/api/system/users", lazy)).status).toBe(200);
    await db.updateJSON("settings.json", {}, (s: any) => ({ ...s, securityPolicy: { ...s.securityPolicy, graceDays: 0 } }));
    const blocked = await api("GET", "/api/system/users", lazy);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("ADMIN_2FA_REQUIRED");
    expect((await api("GET", "/api/system/users", key)).status).toBe(403);
    expect((await api("GET", "/api/auth/me", lazy)).body.user.twoFactorPolicy.enforced).toBe(true);
    expect((await api("POST", "/api/auth/2fa/setup", lazy, { password: PASSWORD })).status).toBe(200);
    expect((await api("GET", "/api/system/users", await tokenFor(ids.user))).status).toBe(403); // unchanged: not staff
    expect((await api("GET", "/api/auth/me", await tokenFor(ids.user))).status).toBe(200);
  });

  it("a general settings save cannot remove the policy, and an admin cannot drop their own 2FA with just TOTP", async () => {
    const t = await enable(0);
    expect((await api("PUT", "/api/system/settings", t, { panelName: undefined, securityPolicy: { requireAdmin2FA: false } })).status).toBe(200);
    expect((await db.readJSON("settings.json")).securityPolicy.requireAdmin2FA).toBe(true);
    expect((await api("POST", "/api/auth/2fa/disable", t, { password: PASSWORD, code: totp(1) })).status).toBe(403);
    expect((await userRow(`c${run}`)).twoFactorEnabled).toBe(true);
  });

  it("emergency recovery disables the policy and is audited", async () => {
    await enable(0);
    const lazy = await tokenFor(ids.admin);
    expect((await api("GET", "/api/system/users", lazy)).status).toBe(403);
    await recover("disable-admin-2fa-policy");
    expect((await api("GET", "/api/system/users", lazy)).status).toBe(200);
    expect(fs.readFileSync(path.join(tmp, ".data/security-audit.log"), "utf8")).toContain("recovery.policy_disabled");
  });
});

describe("sessions", () => {
  it("lists metadata without tokens, and revokes one / others", async () => {
    const a = await tokenFor(ids.user), b = await tokenFor(ids.user);
    const list = await api("GET", "/api/auth/sessions", a);
    expect(list.body).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toContain(a.split(".")[2]);
    const otherId = list.body.find((s: any) => !s.current).id;
    expect((await api("DELETE", `/api/auth/sessions/${otherId}`, a)).status).toBe(200);
    expect((await api("GET", "/api/auth/me", b)).status).toBe(401);
    const c = await tokenFor(ids.user);
    const res = await api("POST", "/api/auth/sessions/revoke-others", a);
    expect((await api("GET", "/api/auth/me", c)).status).toBe(401);
    expect((await api("GET", "/api/auth/me", a)).status).toBe(401);
    expect((await api("GET", "/api/auth/me", res.body.token)).status).toBe(200);
  });

  it("IDOR: a user cannot revoke another user's session, even under concurrency", async () => {
    const victim = await tokenFor(ids.user), attacker = await tokenFor(ids.other);
    const victimId = (await api("GET", "/api/auth/sessions", victim)).body[0].id;
    const tries = await Promise.all([1, 2, 3].map(() => api("DELETE", `/api/auth/sessions/${victimId}`, attacker)));
    expect(tries.map((t) => t.status)).toEqual([404, 404, 404]);
    expect((await api("GET", "/api/auth/me", victim)).status).toBe(200);
  });

  it("a login racing logout-all cannot restore the old passwordVersion", async () => {
    const old = await tokenFor(ids.user);
    await Promise.all([login("alice"), api("POST", "/api/auth/logout-all", old)]);
    expect((await userRow(ids.user)).passwordVersion).toBe(1);
    expect((await api("GET", "/api/auth/me", old)).status).toBe(401);
  });
});

describe("password reset", () => {
  const issue = async (target: string) => (await api("POST", `/api/auth/users/${target}/reset-code`, await tokenFor(ids.admin))).body.token as string;
  const reset = (token: string, extra = {}) => api("POST", "/api/auth/password/reset", undefined, { token, newPassword: "brand-new-password", ...extra });

  it("answers forgot-password identically for any input", async () => {
    const a = await api("POST", "/api/auth/password/forgot", undefined, { username: "alice" });
    const b = await api("POST", "/api/auth/password/forgot", undefined, { username: "nobody" });
    expect(a).toEqual(b);
    expect(a.status).toBe(503);
  });

  it("only staff issue codes; codes are hashed, single-use even concurrently, and end sessions", async () => {
    expect((await api("POST", `/api/auth/users/${ids.user}/reset-code`, await tokenFor(ids.other))).status).toBe(403);
    const session = await tokenFor(ids.user);
    const token = await issue(ids.user);
    expect(fs.readFileSync(path.join(tmp, ".data/password_resets.json"), "utf8")).not.toContain(token);
    const results = await Promise.all([reset(token), reset(token), reset(token)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await api("GET", "/api/auth/me", session)).status).toBe(401);
    expect((await login("alice", "brand-new-password")).status).toBe(200);
    expect(fs.readFileSync(path.join(tmp, ".data/security-audit.log"), "utf8")).not.toContain(token);
  });

  it("expired codes fail", async () => {
    const token = await issue(ids.user);
    const list = await db.readJSON("password_resets.json");
    list.forEach((r: any) => { r.expiresAt = Date.now() - 1; });
    await db.writeJSON("password_resets.json", list);
    expect((await reset(token)).status).toBe(400);
  });

  it("does not bypass 2FA", async () => {
    const token = await issue(ids.twofa);
    expect((await reset(token)).status).toBe(403);
    expect((await reset(token, { code: codes[0] })).status).toBe(200);
    expect((await userRow(ids.twofa)).recoveryCodeHashes).toHaveLength(9);
    expect((await userRow(ids.twofa)).twoFactorEnabled).toBe(true);
  });
});

describe("API keys", () => {
  const mk = async (body: object) => api("POST", "/api/admin/api-keys", await tokenFor(ids.admin), body);

  it("cannot perform account or user-management actions", async () => {
    const key = (await mk({ label: "full" })).body.key;
    for (const [m, u] of [["POST", "/api/auth/google/link"], ["POST", "/api/auth/2fa/setup"], ["POST", "/api/auth/logout-all"],
      ["PUT", `/api/system/users/${ids.user}/password`], ["DELETE", `/api/system/users/${ids.user}`], ["PUT", "/api/system/settings"],
      ["POST", `/api/auth/users/${ids.user}/reset-code`]]) {
      expect((await api(m, u, key, {})).status, `${m} ${u}`).toBe(403);
    }
    expect((await api("GET", "/api/system/users", key)).status).toBe(200);
  });

  it("enforces scope and expiry, stores a hash, rotates and revokes", async () => {
    expect((await mk({ expires_at: "not a date" })).status).toBe(400);
    const made = (await mk({ scopes: ["read"] })).body;
    expect(fs.readFileSync(path.join(tmp, ".data/api_keys.json"), "utf8")).not.toContain(made.key);
    expect((await api("POST", "/api/system/banned-ips", made.key, { ip: "1.2.3.4" })).status).toBe(403);
    const admin = await tokenFor(ids.admin);
    const rotated = (await api("POST", `/api/admin/api-keys/${made.id}/rotate`, admin)).body.key;
    expect((await api("GET", "/api/system/users", made.key)).status).toBe(401);
    expect((await api("GET", "/api/system/users", rotated)).status).toBe(200);
    await api("DELETE", `/api/admin/api-keys/${made.id}`, admin);
    await new Promise((r) => setTimeout(r, 100)); // the last-used write must not resurrect it
    expect((await api("GET", "/api/system/users", rotated)).status).toBe(401);
    expect(await db.readJSON("api_keys.json")).toEqual([]);
  });
});
