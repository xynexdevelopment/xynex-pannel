import crypto from "crypto";
import { updateJSON } from "./db.js";

/* One-time password reset tokens. The panel has no email transport, so a token is issued by an
   administrator (API/CLI) and handed to the user out of band. Only the SHA-256 hash is stored. */
const FILE = "password_resets.json";
export const RESET_TTL_MS = 30 * 60 * 1000;
const hash = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

interface Reset { hash: string; userId: string; expiresAt: number }
const live = (list: Reset[]) => list.filter((r) => r.expiresAt > Date.now());

export async function issueResetToken(userId: string): Promise<{ token: string; expiresAt: string }> {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + RESET_TTL_MS;
  await updateJSON<Reset[]>(FILE, [], (list) => [...live(list).filter((r) => r.userId !== userId), { hash: hash(token), userId, expiresAt }]);
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

export async function findResetUserId(token: string): Promise<string | null> {
  let id: string | null = null;
  await updateJSON<Reset[]>(FILE, [], (list) => { const l = live(list); id = l.find((r) => r.hash === hash(token))?.userId ?? null; return l; });
  return id;
}

/** Atomically spends a token; false if another request got there first. */
export async function spendResetToken(token: string): Promise<boolean> {
  let spent = false;
  await updateJSON<Reset[]>(FILE, [], (list) => {
    const l = live(list);
    const rest = l.filter((r) => r.hash !== hash(token));
    spent = rest.length !== l.length;
    return rest;
  });
  return spent;
}

export async function dropResetTokens(userId: string): Promise<void> {
  await updateJSON<Reset[]>(FILE, [], (list) => live(list).filter((r) => r.userId !== userId));
}
