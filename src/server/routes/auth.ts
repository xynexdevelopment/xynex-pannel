import express from "express";
import {
  login, logout, logoutAll, linkGoogle, getMe, getUsers, changePassword, changeUsername, changeEmail, changeAvatar, register, googleLogin,
  verifyTwoFactorLogin, setupTwoFactor, confirmTwoFactor, disableTwoFactor,
  getCaptchaChallenge, verifyCaptcha,
  getDiscordConnectUrl, discordCallback, disconnectDiscord
} from "../controllers/auth.js";
import { requireAuth, sessionOnly } from "../middleware/auth.js";
import { unlinkGoogle } from "../controllers/auth.js";
import { getSessions, deleteSession, revokeOtherSessions, regenerateRecoveryCodes, readPolicy, writePolicy, forgotPassword, resetPassword, createResetCode } from "../controllers/accountSecurity.js";
import { authLimiter, captchaLimiter, sensitiveLimiter } from "../middleware/rateLimit.js";

const router = express.Router();

// Captcha (used right before login - no auth, but its own limiter so it
// can't be hammered to enumerate/brute-force challenges either).
router.post("/captcha", captchaLimiter, getCaptchaChallenge);
router.post("/captcha/verify", captchaLimiter, verifyCaptcha);

// Brute-force-sensitive routes get the strict limiter on top of the
// general /api limiter already applied in server.ts.
router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/2fa/verify-login", authLimiter, verifyTwoFactorLogin);
router.post("/google", authLimiter, googleLogin);
router.post("/logout", logout);
router.post("/google/link", requireAuth, sessionOnly, sensitiveLimiter, linkGoogle);
router.post("/logout-all", requireAuth, sessionOnly, sensitiveLimiter, logoutAll);
router.get("/me", requireAuth, getMe);
router.get("/users", requireAuth, getUsers);
router.put("/password", requireAuth, sessionOnly, sensitiveLimiter, changePassword);
router.put("/username", requireAuth, sessionOnly, changeUsername);
router.put("/email", requireAuth, sessionOnly, sensitiveLimiter, changeEmail);
router.put("/avatar", requireAuth, sessionOnly, changeAvatar);

// 2FA management (requires an existing valid session)
router.post("/2fa/setup", requireAuth, sessionOnly, sensitiveLimiter, setupTwoFactor);
router.post("/2fa/confirm", requireAuth, sessionOnly, sensitiveLimiter, confirmTwoFactor);
router.post("/2fa/disable", requireAuth, sessionOnly, sensitiveLimiter, disableTwoFactor);

// Discord account connect (link/unlink a Discord account to the logged-in user)
router.get("/discord/connect", requireAuth, sessionOnly, getDiscordConnectUrl);
router.get("/discord/callback", discordCallback); // Discord redirects here directly, no auth header
router.post("/discord/disconnect", requireAuth, sessionOnly, disconnectDiscord);

router.post("/google/unlink", requireAuth, sessionOnly, sensitiveLimiter, unlinkGoogle);
router.get("/sessions", requireAuth, sessionOnly, getSessions);
router.delete("/sessions/:id", requireAuth, sessionOnly, deleteSession);
router.post("/sessions/revoke-others", requireAuth, sessionOnly, sensitiveLimiter, revokeOtherSessions);
router.post("/2fa/recovery-codes", requireAuth, sessionOnly, sensitiveLimiter, regenerateRecoveryCodes);
router.get("/2fa/policy", requireAuth, sessionOnly, readPolicy);
router.put("/2fa/policy", requireAuth, sessionOnly, sensitiveLimiter, writePolicy);
router.post("/password/forgot", authLimiter, forgotPassword);
router.post("/password/reset", authLimiter, resetPassword);
router.post("/users/:id/reset-code", requireAuth, sessionOnly, sensitiveLimiter, createResetCode);

export default router;
