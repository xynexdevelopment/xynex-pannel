import fs from "fs";
import path from "path";

/* Append-only security event log (.data/security-audit.log, JSON lines, 0600).
   NEVER pass passwords, tokens, recovery codes, API keys or TOTP values in `details`. */
export function audit(event: string, details: Record<string, string | number | boolean | null | undefined> = {}): void {
  try {
    const dir = path.join(process.cwd(), ".data");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "security-audit.log");
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + ".1");
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), event, ...details }) + "\n", { mode: 0o600 });
  } catch (e: any) {
    console.error(`[audit] could not record ${event}:`, e?.message || e);
  }
}
