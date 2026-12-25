/* Emergency recovery, run on the panel host from the panel folder (needs filesystem access to .data):
     npm run security:recover -- disable-admin-2fa-policy
     npm run security:recover -- reset-2fa <username>
     npm run security:recover -- reset-code <username>
   Every action is written to .data/security-audit.log. */
import "dotenv/config";
import { readJSON, updateJSON } from "../src/server/services/db.js";
import { updateUsers } from "../src/server/services/users.js";
import { issueResetToken } from "../src/server/services/passwordReset.js";
import { audit } from "../src/server/services/securityAudit.js";

export async function recover(action: string, username?: string): Promise<string> {
  if (action === "disable-admin-2fa-policy") {
    await updateJSON<any>("settings.json", {}, (s) => ({ ...s, securityPolicy: { ...s.securityPolicy, requireAdmin2FA: false, enabledAt: null } }));
    audit("recovery.policy_disabled", { via: "cli" });
    return "Admin 2FA requirement disabled.";
  }
  const user = ((await readJSON("users.json")) || []).find((u: any) => u.username === username);
  if (!user) throw new Error(`No such user: ${username ?? "(none given)"}`);
  if (action === "reset-2fa") {
    await updateUsers((users) => {
      const u = users.find((x: any) => x.id === user.id);
      for (const k of ["twoFactorSecret", "twoFactorTempSecret", "twoFactorLastStep", "recoveryCodeHashes", "require2FAImmediately"]) delete u[k];
      u.twoFactorEnabled = false;
      u.passwordVersion = (u.passwordVersion || 0) + 1;
    });
    audit("recovery.2fa_reset", { userId: user.id, via: "cli" });
    return `2FA removed for ${username} and all sessions ended.`;
  }
  if (action === "reset-code") {
    if (!user.password) throw new Error("That account has no password (Google sign-in).");
    const { token, expiresAt } = await issueResetToken(user.id);
    audit("recovery.reset_code_issued", { userId: user.id, via: "cli" });
    return `One-time reset code (expires ${expiresAt}), enter it at /reset-password:\n${token}`;
  }
  throw new Error("Usage: security:recover -- disable-admin-2fa-policy | reset-2fa <user> | reset-code <user>");
}

if (process.argv[1]?.endsWith("security-recover.ts")) {
  recover(process.argv[2], process.argv[3]).then((m) => console.log(m)).catch((e) => { console.error(e.message); process.exit(1); });
}
