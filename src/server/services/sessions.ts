import fs from "fs-extra";
import path from "path";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../utils/security.js";
import { revokeToken } from "./tokenRevocation.js";

/* Session registry (.data/sessions.json), keyed by the JWT `jti`. It holds metadata only, never tokens.
   All operations are synchronous, so concurrent requests cannot interleave inside one of them.
   Tokens issued before this registry existed stay valid but are not listed; "revoke all" (passwordVersion)
   still ends them. Single-process, like the rest of the panel's state. */
export interface SessionRecord {
  id: string; userId: string; createdAt: string; lastSeenAt: string;
  ip: string; userAgent: string; expiresAt: number; passwordVersion: number;
}

const TTL_SECONDS = 7 * 24 * 60 * 60;
const TOUCH_EVERY_MS = 60_000;
const MAX_PER_USER = 50;
const sessions = new Map<string, SessionRecord>();
let loadedFor = "";
const file = () => path.join(process.cwd(), ".data", "sessions.json");

function load() {
  const f = file();
  if (loadedFor === f) return;
  loadedFor = f;
  sessions.clear();
  try {
    if (fs.existsSync(f)) for (const s of JSON.parse(fs.readFileSync(f, "utf8"))) if (s?.id) sessions.set(s.id, s);
  } catch (e) { console.error("[sessions] unreadable sessions.json, starting with an empty list:", e); }
}

function persist() {
  const now = Math.floor(Date.now() / 1000);
  for (const [k, s] of sessions) if (s.expiresAt <= now) sessions.delete(k);
  try {
    fs.ensureDirSync(path.dirname(file()));
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...sessions.values()]), { mode: 0o600 });
    fs.renameSync(tmp, file());
  } catch (e) { console.error("[sessions] could not persist:", e); }
}

export function issueSession(user: any, meta: { ip?: string; userAgent?: string }): string {
  load();
  const id = crypto.randomUUID();
  const passwordVersion = user.passwordVersion || 0;
  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role || "user", passwordVersion },
    getJwtSecret(),
    { expiresIn: TTL_SECONDS, jwtid: id },
  );
  const now = new Date().toISOString();
  sessions.set(id, {
    id, userId: user.id, createdAt: now, lastSeenAt: now, passwordVersion,
    ip: String(meta.ip || "").slice(0, 64), userAgent: String(meta.userAgent || "").slice(0, 200),
    expiresAt: Math.floor(Date.now() / 1000) + TTL_SECONDS,
  });
  const mine = [...sessions.values()].filter((s) => s.userId === user.id);
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_PER_USER))) { revokeToken(old.id, old.expiresAt); sessions.delete(old.id); }
  persist();
  return token;
}

export function touchSession(id: unknown, ip?: string): void {
  if (typeof id !== "string") return;
  load();
  const s = sessions.get(id);
  if (!s || Date.now() - Date.parse(s.lastSeenAt) < TOUCH_EVERY_MS) return;
  s.lastSeenAt = new Date().toISOString();
  if (ip) s.ip = ip.slice(0, 64);
  persist();
}

export function listSessions(userId: string, passwordVersion: number): SessionRecord[] {
  load();
  const now = Math.floor(Date.now() / 1000);
  return [...sessions.values()]
    .filter((s) => s.userId === userId && s.expiresAt > now && s.passwordVersion === passwordVersion)
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}

/** Revokes one session, only if it belongs to `userId`. */
export function revokeSession(userId: string, id: string): boolean {
  load();
  const s = sessions.get(id);
  if (!s || s.userId !== userId) return false;
  revokeToken(s.id, s.expiresAt);
  sessions.delete(id);
  persist();
  return true;
}

export function dropUserSessions(userId: string): void {
  load();
  for (const s of [...sessions.values()]) if (s.userId === userId) { revokeToken(s.id, s.expiresAt); sessions.delete(s.id); }
  persist();
}
