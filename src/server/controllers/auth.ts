import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import speakeasy from "speakeasy";
import QRCode from "qrcode";
import { readJSON } from "../services/db.js";
import { createChallenge, verifyChallenge, consumeChallenge } from "../services/captcha.js";
import { getClientIp } from "../middleware/ipBan.js";
import { revokeToken, isRevoked } from "../services/tokenRevocation.js";
import { issueSession, revokeSession, dropUserSessions } from "../services/sessions.js";
import { updateUsers, findUser, HttpError } from "../services/users.js";
import { generateRecoveryCodes, consumeRecoveryCode, looksLikeRecoveryCode } from "../services/recoveryCodes.js";
import { getPolicy, evaluate } from "../services/twoFactorPolicy.js";
import { dropResetTokens } from "../services/passwordReset.js";
import { revalidateSockets } from "../services/socketAuth.js";
import { audit } from "../services/securityAudit.js";
import { sealSecret, openSecret, isSealed, verifySessionToken } from "../utils/security.js";
import { verifyFirebaseIdToken } from "../services/googleIdToken.js";
import { loginAttempts, twoFactorAttempts, sendThrottled } from "../middleware/rateLimit.js";

import { getJwtSecret, BCRYPT_ROUNDS } from "../utils/security.js";
const JWT_SECRET = getJwtSecret();

/** Verifies a TOTP code and rejects replays: a code (time step) that was already accepted for
 *  this user cannot be used again within its validity window. On success the caller must persist
 *  `user.twoFactorLastStep` (it is set here). */
function verifyTotpOnce(user: any, stored: string, code: unknown): boolean {
  let secret: string;
  try { secret = openSecret(stored); } catch { return false; } // tampered / unreadable seed never validates
  const delta = speakeasy.totp.verifyDelta({ secret, encoding: "base32", token: String(code ?? "").trim(), window: 1 });
  if (!delta) return false;
  const step = Math.floor(Date.now() / 1000 / 30) + delta.delta;
  if (typeof user.twoFactorLastStep === "number" && step <= user.twoFactorLastStep) return false;
  user.twoFactorLastStep = step;
  if (!isSealed(user.twoFactorSecret)) user.twoFactorSecret = sealSecret(secret); // migrate legacy plaintext on use
  return true;
}

const sessionMeta = (req: Request) => ({ ip: getClientIp(req), userAgent: String(req.headers?.["user-agent"] || "") });

export function sendError(res: Response, err: unknown) {
  if (err instanceof HttpError) {
    if (err.retryAfter) return sendThrottled(res, err.retryAfter, err.message);
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error("[auth] unexpected error:", err);
  res.status(500).json({ error: "Internal Server Error" });
}

/** Password (when the account has one) plus, with 2FA on, a current TOTP code. Run inside updateUsers(). */
export async function reauthenticate(user: any, password: unknown, code: unknown, opts: { allowRecovery?: boolean } = {}) {
  const key = `2fa:${user.id}`;
  const gate = twoFactorAttempts.check(key);
  if (gate.blocked) throw new HttpError(429, "Too many failed attempts. Please try again later.", gate.retryAfterSec);
  if (user.password && !(await bcrypt.compare(String(password ?? ""), user.password))) {
    twoFactorAttempts.fail(key);
    throw new HttpError(403, "Incorrect password");
  }
  let usedRecovery = false;
  if (user.twoFactorEnabled && user.twoFactorSecret) {
    usedRecovery = !!opts.allowRecovery && consumeRecoveryCode(user, code);
    if (!usedRecovery && !verifyTotpOnce(user, user.twoFactorSecret, code)) {
      twoFactorAttempts.fail(key);
      throw new HttpError(403, "Invalid authentication code");
    }
  }
  twoFactorAttempts.reset(key);
  return { usedRecovery };
}

/** Ends every session of `user` (passwordVersion) and returns a fresh token for the caller. */
export function rotateSessions(user: any, req: Request): string {
  user.passwordVersion = (user.passwordVersion || 0) + 1;
  dropUserSessions(user.id);
  return issueSession(user, sessionMeta(req));
}

export const register = async (req: Request, res: Response) => {
  const settings = await readJSON("settings.json") || {};
  if (settings.enableRegistration === false) {
    res.status(403).json({ error: "User registration is currently disabled by administrator." });
    return;
  }

  const { username, password, confirmPassword } = req.body;

  if (!username || !password || !confirmPassword) {
    res.status(400).json({ error: "Username, password, and confirm password are required" });
    return;
  }

  if (typeof username !== "string" || typeof password !== "string") {
    res.status(400).json({ error: "Invalid input" });
    return;
  }

  const cleanUsername = username.trim();
  if (cleanUsername.length > 32 || !/^[a-zA-Z0-9_.-]+$/.test(cleanUsername)) {
    res.status(400).json({ error: "Username may only contain letters, numbers, _ . - (max 32)" });
    return;
  }
  if (cleanUsername.length < 3) {
    res.status(400).json({ error: "Username must be at least 3 characters" });
    return;
  }

  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: "Password must be 8-128 characters" });
    return;
  }

  if (password !== confirmPassword) {
    res.status(400).json({ error: "Passwords do not match" });
    return;
  }

  const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const newUser = {
    id: "user-" + Date.now() + "-" + crypto.randomBytes(5).toString("hex"),
    username: cleanUsername,
    password: hashedPassword,
    role: "user",
    passwordVersion: 0
  };
  try {
    await updateUsers((users) => {
      if (users.some((u: any) => u.username.toLowerCase() === cleanUsername.toLowerCase())) throw new HttpError(400, "Username is already taken");
      users.push(newUser);
    });
  } catch (err) { return sendError(res, err); }

  res.status(201).json({
    message: "User registered successfully",
    user: { id: newUser.id, username: newUser.username, role: newUser.role }
  });
};

export const getCaptchaChallenge = (req: Request, res: Response) => {
  const { challengeId, target, options } = createChallenge();
  res.json({ challengeId, target, options });
};

export const verifyCaptcha = (req: Request, res: Response) => {
  const { challengeId, optionId } = req.body;
  if (!challengeId || !optionId) {
    res.status(400).json({ error: "challengeId and optionId are required" });
    return;
  }
  const ok = verifyChallenge(challengeId, optionId);
  if (!ok) {
    res.status(400).json({ error: "That's not quite right. Try again." });
    return;
  }
  res.json({ success: true });
};

export const login = async (req: Request, res: Response) => {
  const { username, password, challengeId } = req.body;

  if (!challengeId || !consumeChallenge(challengeId)) {
    res.status(400).json({ error: "Please complete the captcha before logging in." });
    return;
  }

  if (!username || !password || typeof username !== "string" || typeof password !== "string") {
    res.status(400).json({ error: "Username and password required" });
    return;
  }

  // NOTE: this used to evaluate to `true` in almost every real deployment
  // (any time PORT wasn't the literal string "6767"), which meant *any*
  // username/password typed at the login screen would silently create a
  // brand-new admin account and log the attacker straight in - a full
  // authentication bypass. It is now opt-in only, off by default, and
  // requires an explicit environment flag so it can never fire in a
  // production deployment by accident.
  const isDevMode =
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_DEV_AUTO_LOGIN === "true";

  if (isDevMode) {
    const users = await readJSON("users.json") || [];
    let user = users.find((u: any) => u.username === username);

    if (!user) {
      const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
      user = {
        id: "dev-user-" + crypto.randomBytes(5).toString("hex"),
        username,
        password: hashedPassword,
        role: "admin",
        passwordVersion: 0
      };
      const created = user;
      await updateUsers((all) => { all.push(created); });
    }

    const role = user.role || "user";
    res.json({ token: issueSession(user, sessionMeta(req)), user: { id: user.id, username: user.username, role } });
    return;
  }

  // Per-account brute-force protection (all IPs combined). Unknown usernames count too.
  const throttleKey = `login:${username.toLowerCase().slice(0, 64)}`;
  const gate = loginAttempts.check(throttleKey);
  if (gate.blocked) return sendThrottled(res, gate.retryAfterSec, "Too many failed logins for this account. Please try again later.");

  const users = await readJSON("users.json") || [];
  
  const user = users.find((u: any) => u.username === username);

  if (!user) {
    loginAttempts.fail(throttleKey);
    // Constant-ish time: burn a bcrypt compare so response time doesn't reveal valid usernames
    await bcrypt.compare(String(password), "$2b$10$CwTycUXWue0Thq9StjUM0uJ8.8HqzGZ0r3oYk5b7QnQvZ0mQe3S2a").catch(() => {});
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  const isMatch = await bcrypt.compare(String(password), user.password);

  if (!isMatch) {
    loginAttempts.fail(throttleKey);
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }
  loginAttempts.reset(throttleKey);
  await completeLogin(req, res, user.id, user.password);
};

/** After the first factor: either ask for the second factor or issue a session. `checkedHash` guards
 *  against the password having been changed while we were verifying the old one. */
async function completeLogin(req: Request, res: Response, userId: string, checkedHash: string | undefined, extra: Record<string, unknown> = {}) {
  try {
    const out = await updateUsers((users) => {
      const user = findUser(users, userId);
      if (checkedHash !== undefined && user.password !== checkedHash) throw new HttpError(401, "Invalid credentials");
      user.lastIp = getClientIp(req);
      user.lastLoginAt = new Date().toISOString();
      if (user.twoFactorEnabled && user.twoFactorSecret) {
        // Short-lived, single-use pre-auth token; it dies if passwordVersion changes.
        const tempToken = jwt.sign({ id: user.id, stage: "2fa", pv: user.passwordVersion || 0 }, JWT_SECRET, { expiresIn: "5m", jwtid: crypto.randomUUID() });
        return { requires2FA: true, tempToken };
      }
      const role = user.role || "user";
      return { token: issueSession(user, sessionMeta(req)), user: { id: user.id, username: user.username, role, ...extra } };
    });
    if ("token" in out) audit("auth.login", { userId, ip: getClientIp(req) });
    res.json(out);
  } catch (err) { sendError(res, err); }
}

// Step 2 of login when the account has 2FA enabled: exchange the short-lived
// pre-auth token + a current TOTP code for a real session token.
export const verifyTwoFactorLogin = async (req: Request, res: Response) => {
  const { tempToken, recoveryCode } = req.body;
  const code = recoveryCode || req.body.code;

  if (!tempToken || !code) {
    res.status(400).json({ error: "Temporary token and authentication code are required" });
    return;
  }

  let decoded: any;
  try {
    decoded = jwt.verify(tempToken, JWT_SECRET, { algorithms: ["HS256"] });
  } catch (err) {
    res.status(401).json({ error: "Your session expired, please log in again" });
    return;
  }

  if (decoded.stage !== "2fa" || !decoded.id) {
    res.status(401).json({ error: "Invalid session" });
    return;
  }

  try {
    const out = await updateUsers((users) => {
      const user = users.find((u: any) => u.id === decoded.id);
      if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) throw new HttpError(400, "Two-factor authentication is not enabled for this account");
      if (isRevoked(decoded.jti) || (decoded.pv ?? 0) !== (user.passwordVersion || 0)) throw new HttpError(401, "Your session expired, please log in again");
      const key = `2fa:${user.id}`;
      const gate = twoFactorAttempts.check(key);
      if (gate.blocked) throw new HttpError(429, "Too many invalid codes. Please log in again later.", gate.retryAfterSec);
      const recovery = looksLikeRecoveryCode(code);
      const ok = recovery ? consumeRecoveryCode(user, code) : verifyTotpOnce(user, user.twoFactorSecret, code);
      if (!ok) { twoFactorAttempts.fail(key); audit("auth.2fa.failed", { userId: user.id, ip: getClientIp(req), recovery }); throw new HttpError(401, "Invalid authentication code"); }
      twoFactorAttempts.reset(key);
      if (decoded.jti) revokeToken(decoded.jti, decoded.exp);
      if (recovery) audit("auth.2fa.recovery_code_used", { userId: user.id, ip: getClientIp(req), remaining: user.recoveryCodeHashes.length });
      user.lastIp = getClientIp(req);
      user.lastLoginAt = new Date().toISOString();
      const role = user.role || "user";
      return { token: issueSession(user, sessionMeta(req)), user: { id: user.id, username: user.username, role }, recoveryCodesRemaining: (user.recoveryCodeHashes || []).length };
    });
    res.json(out);
  } catch (err) { sendError(res, err); }
};

// Begin 2FA setup: generates a new TOTP secret (stored as "pending" until
// confirmed with a valid code) and returns a QR code the user can scan with
// Google Authenticator / Authy / 1Password etc.
const FRESH_LOGIN_SECONDS = 10 * 60;

export const setupTwoFactor = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;

  if (reqUser.id === "temp-admin") {
    res.status(400).json({ error: "Cannot enable 2FA on the default admin account. Create a real admin user instead." });
    return;
  }

  const { password } = req.body || {};
  try {
    // Checked and stored under one lock, so concurrent setups cannot interleave.
    const secret = await updateUsers(async (users) => {
      const user = findUser(users, reqUser.id);
      if (user.twoFactorEnabled) throw new HttpError(400, "Two-factor authentication is already enabled");
      if (user.password) await reauthenticate(user, password, undefined);
      else if (!(Date.now() / 1000 - (reqUser.iat || 0) < FRESH_LOGIN_SECONDS)) {
        // No local password to ask for: only a sign-in made just now may enrol.
        throw new HttpError(403, "Sign out and sign in again, then start 2FA setup within 10 minutes.");
      }
      const next = speakeasy.generateSecret({ length: 20, name: `XyneX Panel (${user.username})` });
      user.twoFactorTempSecret = sealSecret(next.base32);
      user.twoFactorTempSession = reqUser.jti || null;
      user.twoFactorTempExpires = Date.now() + FRESH_LOGIN_SECONDS * 1000;
      return next;
    });
    const qrCode = await QRCode.toDataURL(secret.otpauth_url as string);
    res.set("Cache-Control", "no-store").json({ secret: secret.base32, qrCode });
  } catch (err) { sendError(res, err); }
};

// Confirm 2FA setup by verifying one code generated from the pending secret.
export const confirmTwoFactor = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { code } = req.body;

  if (!code) {
    res.status(400).json({ error: "Authentication code is required" });
    return;
  }

  try {
    const out = await updateUsers((users) => {
      const user = findUser(users, reqUser.id);
      if (user.twoFactorEnabled) throw new HttpError(400, "Two-factor authentication is already enabled");
      const tempSecret = user.twoFactorTempSecret;
      // Only the session that reauthenticated may finish, and only for a short while.
      if (!tempSecret || !(user.twoFactorTempExpires > Date.now()) || user.twoFactorTempSession !== (reqUser.jti || null)) {
        throw new HttpError(400, "No pending 2FA setup found. Please start setup again.");
      }
      const gate = twoFactorAttempts.check(`2fa:${user.id}`);
      if (gate.blocked) throw new HttpError(429, "Too many invalid codes. Please try again later.", gate.retryAfterSec);
      if (!verifyTotpOnce(user, tempSecret, code)) { twoFactorAttempts.fail(`2fa:${user.id}`); throw new HttpError(400, "Invalid code, please try again"); }
      // verifyTotpOnce seals a legacy plaintext value into twoFactorSecret; set it explicitly either way.
      user.twoFactorSecret = isSealed(tempSecret) ? tempSecret : sealSecret(tempSecret);
      user.twoFactorEnabled = true;
      delete user.twoFactorTempSecret;
      delete user.twoFactorTempSession;
      delete user.twoFactorTempExpires;
      delete user.require2FAImmediately;
      // The enrolment code may be used again right away at the next sign-in step.
      delete user.twoFactorLastStep;
      const { codes, hashes } = generateRecoveryCodes();
      user.recoveryCodeHashes = hashes;
      audit("auth.2fa.enabled", { userId: user.id, ip: getClientIp(req) });
      return { success: true, recoveryCodes: codes, token: rotateSessions(user, req) };
    });
    await revalidateSockets();
    res.json(out);
  } catch (err) { sendError(res, err); }
};

// Disable 2FA - requires both the account password (for locally-authed
// users) and a valid current TOTP code, so a stolen/leaked session token
// alone isn't enough to turn off the second factor.
export const disableTwoFactor = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { password, code } = req.body;
  try {
    const policy = await getPolicy();
    const out = await updateUsers(async (users) => {
      const user = findUser(users, reqUser.id);
      if (!user.twoFactorEnabled) throw new HttpError(400, "Two-factor authentication is not enabled");
      const required = evaluate(user, policy).required;
      // While the policy applies to you, 2FA can only be removed to re-enrol a lost device (recovery code),
      // and the account is then restricted to enrolment at once - no fresh grace period.
      if (required && !looksLikeRecoveryCode(code)) {
        throw new HttpError(403, "2FA is required for administrators. To move to a new device, confirm with a recovery code.");
      }
      await reauthenticate(user, password, code, { allowRecovery: true });
      user.twoFactorEnabled = false;
      if (required) user.require2FAImmediately = true;
      delete user.twoFactorLastStep;
      delete user.twoFactorSecret;
      delete user.twoFactorTempSecret;
      delete user.recoveryCodeHashes;
      audit("auth.2fa.disabled", { userId: user.id, ip: getClientIp(req) });
      return { success: true, token: rotateSessions(user, req) };
    });
    await revalidateSockets();
    res.json(out);
  } catch (err) { sendError(res, err); }
};

// Explicitly links the Google account in a fresh ID token to the CURRENTLY logged-in local account.
export const linkGoogle = async (req: Request, res: Response) => {
  const { idToken, password, code } = req.body || {};
  const reqUser = (req as any).user;
  if (typeof idToken !== "string" || !idToken) { res.status(400).json({ error: "An ID token is required." }); return; }
  const settings = await readJSON("settings.json") || {};
  const projectId = typeof settings.firebaseProjectId === "string" ? settings.firebaseProjectId.trim() : "";
  if (settings.enableGoogleLogin !== true || !projectId) { res.status(403).json({ error: "Google Login is not enabled on this panel." }); return; }
  let identity;
  try { identity = await verifyFirebaseIdToken(idToken, projectId); }
  catch { res.status(401).json({ error: "Google sign-in could not be verified." }); return; }
  if (!identity.emailVerified) { res.status(401).json({ error: "Your Google email address is not verified." }); return; }

  try {
    await updateUsers(async (users) => {
      const user = findUser(users, reqUser?.id);
      await reauthenticate(user, password, code);
      if (user.googleId && user.googleId !== identity.uid) throw new HttpError(409, "Unlink the current Google account first.");
      if (users.some((u: any) => u.googleId === identity.uid && u.id !== user.id)) throw new HttpError(409, "This Google account is already linked to another user.");
      user.googleId = identity.uid;
      if (!user.email) user.email = identity.email;
    });
    audit("auth.google.linked", { userId: reqUser.id, ip: getClientIp(req) });
    res.json({ success: true });
  } catch (err) { sendError(res, err); }
};

export const unlinkGoogle = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { password, code } = req.body || {};
  try {
    const out = await updateUsers(async (users) => {
      const user = findUser(users, reqUser.id);
      if (!user.googleId) throw new HttpError(400, "No Google account is linked.");
      if (!user.password) throw new HttpError(400, "This account has no password, so unlinking would lock you out.");
      await reauthenticate(user, password, code);
      delete user.googleId;
      audit("auth.google.unlinked", { userId: user.id, ip: getClientIp(req) });
      return { success: true, token: rotateSessions(user, req) };
    });
    await revalidateSockets();
    res.json(out);
  } catch (err) { sendError(res, err); }
};

// Revokes the presented session token (its jti) until it would have expired. Always answers 200 so the
// client can clear its state even when the token was already invalid.
export const logout = async (req: Request, res: Response) => {
  try {
    const header = String(req.headers?.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (token) {
      const decoded: any = verifySessionToken(token);
      if (decoded.jti && decoded.exp) {
        if (!revokeSession(decoded.id, decoded.jti)) revokeToken(decoded.jti, decoded.exp);
        await revalidateSockets();
      }
    }
  } catch { /* invalid / expired token: nothing to revoke */ }
  res.json({ message: "Logged out" });
};

// Invalidates EVERY session of the caller (all devices, including this one) by bumping passwordVersion,
// which requireAuth compares against the token. The client must log in again afterwards.
export const logoutAll = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  try {
    await updateUsers((users) => {
      const user = findUser(users, reqUser?.id);
      user.passwordVersion = (user.passwordVersion || 0) + 1;
      dropUserSessions(user.id);
    });
    audit("auth.sessions.revoked_all", { userId: reqUser.id, ip: getClientIp(req) });
    await revalidateSockets();
    res.json({ success: true, message: "All sessions were signed out" });
  } catch (err) { sendError(res, err); }
};

export const getMe = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  if (reqUser && reqUser.id !== "temp-admin") {
    const users = await readJSON("users.json") || [];
    const dbUser = users.find((u: any) => u.id === reqUser.id);
    if (dbUser) {
      return res.json({
        user: {
          ...reqUser,
          email: dbUser.email || null,
          googleId: dbUser.googleId || null,
          isGoogleUser: !!(dbUser.googleId || !dbUser.password),
          twoFactorEnabled: !!dbUser.twoFactorEnabled,
          recoveryCodesRemaining: (dbUser.recoveryCodeHashes || []).length,
          twoFactorPolicy: evaluate(dbUser, await getPolicy()),
          avatar: dbUser.avatar || null,
          discordId: dbUser.discordId || null,
          discordUsername: dbUser.discordUsername || null,
          discordAvatar: dbUser.discordAvatar || null
        }
      });
    }
  }
  res.json({ user: reqUser });
};

export const getUsers = async (req: Request, res: Response) => {
  const users = await readJSON("users.json") || [];
  const caller = (req as any).user;
  const isStaff = caller && (caller.role === "admin" || caller.role === "owner");
  if (!isStaff) {
    // Regular users only get the minimum needed (id + username); no roles or IP addresses.
    res.json(users.map((u: any) => ({ id: u.id, username: u.username })));
    return;
  }
  res.json(users.map((u: any) => ({ id: u.id, username: u.username, role: u.role, isGoogleUser: !!u.googleId, lastIp: u.lastIp || null })));
};

export const changeUsername = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { newUsername } = req.body;

  if (!newUsername || typeof newUsername !== "string" || newUsername.trim().length < 3) {
    return res.status(400).json({ error: "Username must be at least 3 characters long." });
  }

  const cleanUsername = newUsername.trim();

  if (reqUser.id === "temp-admin") {
    return res.status(400).json({ error: "Cannot change username of default admin account." });
  }

  const users = await readJSON("users.json") || [];
  const userIndex = users.findIndex((u: any) => u.id === reqUser.id);

  if (userIndex === -1) {
    return res.status(404).json({ error: "User not found" });
  }

  if (!users[userIndex].googleId) {
    return res.status(400).json({ error: "Username change is only available for Google authenticated accounts." });
  }

  const existingUser = users.find((u: any) => u.id !== reqUser.id && u.username && u.username.toLowerCase() === cleanUsername.toLowerCase());
  if (existingUser) {
    return res.status(400).json({ error: `Username '${cleanUsername}' is already taken.` });
  }

  await updateUsers((all) => {
    if (all.some((u: any) => u.id !== reqUser.id && u.username?.toLowerCase() === cleanUsername.toLowerCase())) return;
    findUser(all, reqUser.id).username = cleanUsername;
  });

  res.json({ success: true, username: cleanUsername });
};

export const changeAvatar = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { avatar } = req.body;

  if (avatar !== null && (typeof avatar !== "string" || (avatar && !avatar.startsWith("data:image/")))) {
    return res.status(400).json({ error: "Invalid avatar image." });
  }

  if (reqUser.id === "temp-admin") {
    return res.status(400).json({ error: "Cannot set avatar for the default admin account." });
  }

  const users = await readJSON("users.json") || [];
  const userIndex = users.findIndex((u: any) => u.id === reqUser.id);

  if (userIndex === -1) {
    return res.status(404).json({ error: "User not found" });
  }

  await updateUsers((all) => { findUser(all, reqUser.id).avatar = avatar || null; });

  res.json({ success: true, avatar: avatar || null });
};

export const changePassword = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { oldPassword, newPassword } = req.body;
  
  if (reqUser.id === "temp-admin") {
    return res.status(400).json({ error: "Cannot change password of default admin account. Create a new admin user instead." });
  }

  const users = await readJSON("users.json") || [];
  const userIndex = users.findIndex((u: any) => u.id === reqUser.id);
  
  if (userIndex === -1) {
    return res.status(404).json({ error: "User not found" });
  }

  if (users[userIndex].googleId || !users[userIndex].password) {
    return res.status(400).json({ error: "Password change is disabled for Google Auth accounts." });
  }

  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: "New password must be 8-128 characters" });
  }
  
  const gate = twoFactorAttempts.check(`pw:${reqUser.id}`);
  if (gate.blocked) return sendThrottled(res, gate.retryAfterSec);
  const oldHash = users[userIndex].password;
  const isMatch = await bcrypt.compare(String(oldPassword || ""), oldHash);
  if (!isMatch) {
    twoFactorAttempts.fail(`pw:${reqUser.id}`);
    return res.status(401).json({ error: "Incorrect old password" });
  }

  const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  try {
    await updateUsers((all) => {
      const user = findUser(all, reqUser.id);
      if (user.password !== oldHash) throw new HttpError(409, "Your password was changed elsewhere. Sign in again.");
      user.password = hashedPassword;
      user.passwordVersion = (user.passwordVersion || 0) + 1;
      dropUserSessions(user.id);
    });
  } catch (err) { return sendError(res, err); }
  await dropResetTokens(reqUser.id);
  audit("auth.password.changed", { userId: reqUser.id, ip: getClientIp(req) });
  await revalidateSockets();
  res.json({ success: true });
};

export const changeEmail = async (req: Request, res: Response) => {
  const reqUser = (req as any).user;
  const { newEmail, password } = req.body;

  if (reqUser.id === "temp-admin") {
    return res.status(400).json({ error: "Cannot change email of default admin account. Create a new admin user instead." });
  }

  if (!newEmail || typeof newEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim())) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }

  const cleanEmail = newEmail.trim().toLowerCase();

  const users = await readJSON("users.json") || [];
  const userIndex = users.findIndex((u: any) => u.id === reqUser.id);

  if (userIndex === -1) {
    return res.status(404).json({ error: "User not found" });
  }

  const target = users[userIndex];

  // Local (password-based) accounts must confirm their current password
  // before changing the email on file, same as a password change.
  if (target.password) {
    const isMatch = await bcrypt.compare(password || "", target.password);
    if (!isMatch) {
      return res.status(401).json({ error: "Incorrect password" });
    }
  }

  const existingUser = users.find((u: any) => u.id !== reqUser.id && u.email && u.email.toLowerCase() === cleanEmail);
  if (existingUser) {
    return res.status(400).json({ error: "This email address is already in use." });
  }

  await updateUsers((all) => { findUser(all, reqUser.id).email = cleanEmail; });

  res.json({ success: true, email: cleanEmail });
};

export const googleLogin = async (req: Request, res: Response) => {
  // Identity comes ONLY from a Firebase ID token verified server-side. The email / googleId /
  // name fields a client may still send are ignored: they are attacker-controlled.
  const { idToken } = req.body || {};
  if (typeof idToken !== "string" || !idToken) {
    res.status(400).json({ error: "Google sign-in needs a verified token. Please reload the page and try again." });
    return;
  }

  const settings = await readJSON("settings.json") || {};
  if (settings.enableGoogleLogin !== true) {
    res.status(403).json({ error: "Google Login is disabled on this panel." });
    return;
  }
  const projectId = typeof settings.firebaseProjectId === "string" ? settings.firebaseProjectId.trim() : "";
  if (!projectId) {
    res.status(503).json({ error: "Google Login is not configured (missing Firebase project id)." });
    return;
  }

  let identity;
  try {
    identity = await verifyFirebaseIdToken(idToken, projectId);
  } catch (err: any) {
    console.warn("[auth] Google token rejected:", err?.message || err);
    res.status(401).json({ error: "Google sign-in could not be verified." });
    return;
  }
  if (!identity.emailVerified) {
    res.status(401).json({ error: "Your Google email address is not verified." });
    return;
  }


  // Match ONLY on the stable Google uid. Matching an existing local account by email would let anyone who
  // registered a local account with someone else's (never verified) address capture that person's later
  // Google sign-in. Existing local accounts are linked explicitly via POST /api/auth/google/link while logged in.
  let userId = "";
  try {
    await updateUsers((users) => {
      let user = users.find((u: any) => u.googleId && u.googleId === identity.uid);
      if (!user) {
        const isFirstUser = users.length === 0;
        // Google sign-in must not be a way around "registration disabled".
        if (!isFirstUser && settings.enableRegistration === false) throw new HttpError(403, "User registration is currently disabled by administrator.");
        const taken = new Set(users.map((u: any) => String(u.username || "").toLowerCase()));
        const base = identity.email.split("@")[0].replace(/[^a-zA-Z0-9_.]/g, "").slice(0, 24) || "user";
        let username = base;
        while (taken.has(username.toLowerCase())) username = `${base}${crypto.randomBytes(2).toString("hex")}`;
        user = {
          id: "google-user-" + Date.now() + "-" + crypto.randomBytes(5).toString("hex"),
          username,
          email: identity.email,
          googleId: identity.uid,
          role: isFirstUser ? "admin" : "user",
          avatar: identity.picture || "",
          passwordVersion: 0,
          createdAt: new Date().toISOString(),
        };
        users.push(user);
      } else if (identity.picture && !user.avatar) {
        user.avatar = identity.picture;
      }
      userId = user.id;
    });
  } catch (err) { return sendError(res, err); }

  const user = (await readJSON("users.json") || []).find((u: any) => u.id === userId);
  // Google is only the first factor: accounts with 2FA still have to pass it.
  await completeLogin(req, res, userId, undefined, { email: user?.email, avatar: user?.avatar, googleId: user?.googleId, isGoogleUser: true });
};

// ---------------------------------------------------------------------------
// Discord account connect (link a Discord account to an existing panel user)
// ---------------------------------------------------------------------------

function getDiscordRedirectUri(req: Request): string {
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0] || req.headers.host;
  // Discord requires https redirect URIs except for localhost/127.0.0.1 dev setups.
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host || "");
  const forwardedProto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0];
  const proto = isLocal ? (forwardedProto || req.protocol || "http") : "https";
  return `${proto}://${host}/api/auth/discord/callback`;
}

// GET /api/auth/discord/connect - logged-in user requests the Discord OAuth URL
export const getDiscordConnectUrl = async (req: Request, res: Response) => {
  const settings = await readJSON("settings.json") || {};
  if (!settings.enableDiscordConnect) {
    res.status(403).json({ error: "Discord Connect is disabled on this panel." });
    return;
  }
  if (!settings.discordClientId) {
    res.status(500).json({ error: "Discord Client ID has not been configured by the administrator yet." });
    return;
  }

  const currentUser = (req as any).user;
  // Short-lived state token identifies which panel user is connecting, since
  // Discord's redirect back to us won't carry our normal auth header.
  const state = jwt.sign({ uid: currentUser.id, purpose: "discord-connect" }, JWT_SECRET, { expiresIn: "10m" });

  const redirectUri = getDiscordRedirectUri(req);
  const params = new URLSearchParams({
    client_id: settings.discordClientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "identify",
    state,
    prompt: "consent",
  });

  res.json({ url: `https://discord.com/api/oauth2/authorize?${params.toString()}` });
};

// GET /api/auth/discord/callback - Discord redirects here after user approves
export const discordCallback = async (req: Request, res: Response) => {
  const { code, state, error: discordError } = req.query as { code?: string; state?: string; error?: string };

  if (discordError || !code || !state) {
    res.redirect(`/settings?discord=error&reason=${encodeURIComponent(discordError || "missing_code")}`);
    return;
  }

  let decoded: any;
  try {
    decoded = jwt.verify(state, JWT_SECRET, { algorithms: ["HS256"] });
    if (decoded.purpose !== "discord-connect") throw new Error("bad state");
  } catch {
    res.redirect("/settings?discord=error&reason=expired_state");
    return;
  }

  const settings = await readJSON("settings.json") || {};
  if (!settings.discordClientId || !settings.discordClientSecret) {
    res.redirect("/settings?discord=error&reason=not_configured");
    return;
  }

  try {
    const axios = (await import("axios")).default;
    const redirectUri = getDiscordRedirectUri(req);

    const tokenRes = await axios.post(
      "https://discord.com/api/oauth2/token",
      new URLSearchParams({
        client_id: settings.discordClientId.trim(),
        client_secret: settings.discordClientSecret.trim(),
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );

    const accessToken = tokenRes.data.access_token;
    const profileRes = await axios.get("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    const discordUser = profileRes.data;
    const discordAvatar = discordUser.avatar
      ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
      : null;

    const users = await readJSON("users.json") || [];
    // Prevent linking the same Discord account to more than one panel user.
    const alreadyLinked = users.find((u: any) => u.discordId === discordUser.id && u.id !== decoded.uid);
    if (alreadyLinked) {
      res.redirect("/settings?discord=already-linked");
      return;
    }

    const target = users.find((u: any) => u.id === decoded.uid);
    if (!target) {
      res.redirect("/settings?discord=error&reason=user_not_found");
      return;
    }

    await updateUsers((all) => {
      const user = findUser(all, decoded.uid);
      user.discordId = discordUser.id;
      user.discordUsername = discordUser.discriminator && discordUser.discriminator !== "0"
        ? `${discordUser.username}#${discordUser.discriminator}`
        : discordUser.username;
      user.discordAvatar = discordAvatar;
    });
    res.redirect("/settings?discord=connected");
  } catch (err: any) {
    const discordErrDetail = err?.response?.data?.error_description || err?.response?.data?.error || err?.message || "unknown_error";
    console.error("Discord OAuth callback error:", err?.response?.data || err);
    res.redirect(`/settings?discord=error&reason=${encodeURIComponent(discordErrDetail)}`);
  }
};

// POST /api/auth/discord/disconnect - unlink the Discord account from the current user
export const disconnectDiscord = async (req: Request, res: Response) => {
  const currentUser = (req as any).user;
  try {
    await updateUsers((users) => {
      const target = findUser(users, currentUser.id);
      delete target.discordId;
      delete target.discordUsername;
      delete target.discordAvatar;
    });
    res.json({ success: true });
  } catch (err) { sendError(res, err); }
};
