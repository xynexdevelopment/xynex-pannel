import { readJSON } from "./db.js";

/* "Administrators must use 2FA" policy, stored as settings.json `securityPolicy`.
   A non-compliant admin/owner can still sign in, but after the grace period may only reach the
   endpoints needed to enrol (ENROLMENT_PATHS). Emergency recovery: `npm run security:recover`. */
export interface SecurityPolicy { requireAdmin2FA: boolean; graceDays: number; enabledAt: string | null }
export const MAX_GRACE_DAYS = 30;

export async function getPolicy(): Promise<SecurityPolicy> {
  const p = ((await readJSON("settings.json")) as any)?.securityPolicy || {};
  return {
    requireAdmin2FA: p.requireAdmin2FA === true,
    graceDays: Number.isFinite(p.graceDays) ? Math.min(MAX_GRACE_DAYS, Math.max(0, p.graceDays)) : 7,
    enabledAt: typeof p.enabledAt === "string" ? p.enabledAt : null,
  };
}

export const isStaffRole = (role: unknown) => role === "admin" || role === "owner";

export function evaluate(user: any, policy: SecurityPolicy, now = Date.now()) {
  const required = policy.requireAdmin2FA && isStaffRole(user?.role || "user");
  const compliant = !!(user?.twoFactorEnabled && user?.twoFactorSecret);
  if (!required) return { required, compliant, enforced: false, deadline: null as string | null };
  const started = Date.parse(policy.enabledAt || "") || 0;
  const deadlineMs = user?.require2FAImmediately ? 0 : started + policy.graceDays * 86_400_000;
  return { required, compliant, enforced: !compliant && now >= deadlineMs, deadline: new Date(deadlineMs).toISOString() };
}

const ENROLMENT_PATHS = new Set([
  "/api/auth/me", "/api/auth/logout", "/api/auth/logout-all", "/api/auth/password",
  "/api/auth/2fa/setup", "/api/auth/2fa/confirm",
]);
export const isEnrolmentPath = (url: unknown) => ENROLMENT_PATHS.has(String(url || "").split("?")[0].replace(/\/+$/, "").toLowerCase());

export const ENFORCED_MESSAGE =
  "Two-factor authentication is required for administrator accounts. Open Settings, choose 'Enable Two-Factor Authentication' and scan the QR code.";
