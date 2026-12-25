import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { readJSON, updateJSON } from "../services/db.js";
import { updateUsers, findUser, HttpError } from "../services/users.js";
import { listSessions, revokeSession, dropUserSessions } from "../services/sessions.js";
import { generateRecoveryCodes } from "../services/recoveryCodes.js";
import { getPolicy, isStaffRole, MAX_GRACE_DAYS } from "../services/twoFactorPolicy.js";
import { findResetUserId, spendResetToken, issueResetToken, dropResetTokens } from "../services/passwordReset.js";
import { revalidateSockets } from "../services/socketAuth.js";
import { audit } from "../services/securityAudit.js";
import { getClientIp } from "../middleware/ipBan.js";
import { BCRYPT_ROUNDS } from "../utils/security.js";
import { reauthenticate, rotateSessions, sendError } from "./auth.js";

const me = (req: Request) => (req as any).user;

export const getSessions = async (req: Request, res: Response) => {
  const users = (await readJSON("users.json")) || [];
  const user = users.find((u: any) => u.id === me(req).id);
  if (!user) return void res.status(404).json({ error: "User not found" });
  res.json(listSessions(user.id, user.passwordVersion || 0).map((s) => ({
    id: s.id, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, ip: s.ip, userAgent: s.userAgent, current: s.id === me(req).jti,
  })));
};

export const deleteSession = async (req: Request, res: Response) => {
  // Ownership is checked inside revokeSession; someone else's id looks the same as a missing one.
  if (!revokeSession(me(req).id, req.params.id)) return void res.status(404).json({ error: "Session not found" });
  audit("auth.session.revoked", { userId: me(req).id, ip: getClientIp(req) });
  await revalidateSockets();
  res.json({ success: true });
};

export const revokeOtherSessions = async (req: Request, res: Response) => {
  try {
    const token = await updateUsers((users) => rotateSessions(findUser(users, me(req).id), req));
    audit("auth.sessions.revoked_others", { userId: me(req).id, ip: getClientIp(req) });
    await revalidateSockets();
    res.json({ success: true, token });
  } catch (err) { sendError(res, err); }
};

export const regenerateRecoveryCodes = async (req: Request, res: Response) => {
  const { password, code } = req.body || {};
  try {
    const codes = await updateUsers(async (users) => {
      const user = findUser(users, me(req).id);
      if (!user.twoFactorEnabled) throw new HttpError(400, "Enable two-factor authentication first");
      await reauthenticate(user, password, code);
      const next = generateRecoveryCodes();
      user.recoveryCodeHashes = next.hashes;
      return next.codes;
    });
    audit("auth.2fa.recovery_codes_regenerated", { userId: me(req).id, ip: getClientIp(req) });
    res.set("Cache-Control", "no-store").json({ recoveryCodes: codes });
  } catch (err) { sendError(res, err); }
};

/* ── Admin 2FA policy ─────────────────────────────────────────────────────── */
export const readPolicy = async (req: Request, res: Response) => {
  if (!isStaffRole(me(req).role)) return void res.status(403).json({ error: "Forbidden" });
  res.json(await getPolicy());
};

export const writePolicy = async (req: Request, res: Response) => {
  if (!isStaffRole(me(req).role)) return void res.status(403).json({ error: "Forbidden" });
  const { requireAdmin2FA, graceDays, password, code } = req.body || {};
  if (typeof requireAdmin2FA !== "boolean") return void res.status(400).json({ error: "requireAdmin2FA must be true or false" });
  if (graceDays !== undefined && (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > MAX_GRACE_DAYS)) {
    return void res.status(400).json({ error: `graceDays must be a whole number from 0 to ${MAX_GRACE_DAYS}` });
  }
  try {
    await updateUsers(async (users) => {
      const actor = findUser(users, me(req).id);
      // If the installation has an owner, only an owner may change the policy.
      if (users.some((u: any) => u.role === "owner") && actor.role !== "owner") throw new HttpError(403, "Only an owner can change the security policy");
      // The actor must already comply, which also guarantees one admin who can still get in.
      if (!actor.twoFactorEnabled) throw new HttpError(400, "Enable 2FA on your own account before changing this policy");
      await reauthenticate(actor, password, code);
    });
    const before = await getPolicy();
    const next = {
      requireAdmin2FA,
      graceDays: graceDays ?? before.graceDays,
      // Re-saving an active policy must not restart the grace period.
      enabledAt: requireAdmin2FA ? (before.requireAdmin2FA && before.enabledAt ? before.enabledAt : new Date().toISOString()) : null,
    };
    await updateJSON<any>("settings.json", {}, (s) => ({ ...s, securityPolicy: next }));
    audit("security.policy.changed", { userId: me(req).id, ip: getClientIp(req), requireAdmin2FA, graceDays: next.graceDays });
    await revalidateSockets();
    res.json(next);
  } catch (err) { sendError(res, err); }
};

/* ── Password recovery ────────────────────────────────────────────────────── */
/** Same answer for every input: there is no mail transport, so nothing can be sent. */
export const forgotPassword = (_req: Request, res: Response) => {
  res.status(503).json({ error: "Email is not configured on this panel. Ask an administrator for a one-time password reset code." });
};

const BAD_RESET = "This reset code is invalid or has expired";

export const resetPassword = async (req: Request, res: Response) => {
  const { token, newPassword, code } = req.body || {};
  if (typeof token !== "string" || !token) return void res.status(400).json({ error: BAD_RESET });
  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    return void res.status(400).json({ error: "New password must be 8-128 characters" });
  }
  try {
    const userId = await findResetUserId(token);
    if (!userId) throw new HttpError(400, BAD_RESET);
    const hashed = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await updateUsers(async (users) => {
      const user = users.find((u: any) => u.id === userId);
      if (!user || !user.password) throw new HttpError(400, BAD_RESET);
      // A reset replaces the password only: 2FA (TOTP or a recovery code) must still be proven.
      // Passing no password hash skips the old-password check and keeps the 2FA check and throttle.
      const proof = { ...user, password: undefined };
      await reauthenticate(proof, undefined, code, { allowRecovery: true });
      user.recoveryCodeHashes = proof.recoveryCodeHashes;
      user.twoFactorLastStep = proof.twoFactorLastStep;
      if (!(await spendResetToken(token))) throw new HttpError(400, BAD_RESET);
      user.password = hashed;
      user.passwordVersion = (user.passwordVersion || 0) + 1;
      dropUserSessions(user.id);
    });
    audit("auth.password.reset", { userId, ip: getClientIp(req) });
    await revalidateSockets();
    res.json({ success: true });
  } catch (err) { sendError(res, err); }
};

export const createResetCode = async (req: Request, res: Response) => {
  const actor = me(req);
  if (!isStaffRole(actor.role)) return void res.status(403).json({ error: "Forbidden" });
  const users = (await readJSON("users.json")) || [];
  const target = users.find((u: any) => u.id === req.params.id);
  if (!target) return void res.status(404).json({ error: "User not found" });
  if (target.role === "owner" && actor.role !== "owner") return void res.status(403).json({ error: "Only an owner can reset an owner's password" });
  if (!target.password) return void res.status(400).json({ error: "This account signs in with Google and has no password" });
  await dropResetTokens(target.id);
  const out = await issueResetToken(target.id);
  audit("auth.password.reset_code_issued", { userId: target.id, by: actor.id, ip: getClientIp(req) });
  res.set("Cache-Control", "no-store").json(out);
};
