import fs from "fs";
import path from "path";
import { isSealed, openSecret, sealSecret } from "../utils/security.js";

/* Transparent encryption of secret fields in the JSON data files.

   db.ts calls encryptRegistered() on every write and decryptRegistered() on every read, so no controller had to
   change: code keeps seeing plaintext in memory while the files on disk (and therefore copies of .data, backups,
   pasted support dumps) hold "enc:v1:..." values. It reuses sealSecret/openSecret (AES-256-GCM), so there is a
   single secret-storage mechanism in the project.

   Safety rules:
   - legacy plaintext is still readable, and is sealed on the next write or by migrateSecretsAtRest() at startup
   - a value that cannot be decrypted (wrong key) is passed through UNCHANGED, never blanked - otherwise the next
     write would overwrite the only copy with garbage
   - empty values are not sealed (nothing to protect, and "" must stay falsy for the UI's "not configured" checks) */

type Registry = Record<string, { kind: "object" | "array"; fields: string[] }>;

export const SECRET_FIELDS: Registry = {
  // third-party credentials entered in the admin UI (the webhook URL embeds its own token)
  "settings.json": {
    kind: "object",
    fields: ["discordClientSecret", "cloudflareApiToken", "curseforgeApiKey", "aiSupportGroqApiKey", "aiSupportGeminiApiKey", "discordWebhookUrl"],
  },
  // per-server customer database passwords
  "databases.json": { kind: "array", fields: ["dbPassword"] },
  // node daemon tokens (reversible on purpose: the admin copies the token into the node installer)
  "nodes.json": { kind: "array", fields: ["token"] },
};

const warned = new Set<string>();
const warnOnce = (key: string, msg: string) => { if (!warned.has(key)) { warned.add(key); console.error(msg); } };

function mapRecords(file: string, data: any, fn: (rec: any, field: string) => void): void {
  const reg = SECRET_FIELDS[file];
  if (!reg || data === null || typeof data !== "object") return;
  const records = reg.kind === "array" ? (Array.isArray(data) ? data : []) : [data];
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    for (const field of reg.fields) fn(rec, field);
  }
}

/** Returns a copy of `data` with registered secret fields sealed. Files without registered fields are returned as is. */
export function encryptRegistered<T = any>(file: string, data: T): T {
  if (!SECRET_FIELDS[file] || data === null || typeof data !== "object") return data;
  const copy = structuredClone(data); // never mutate what the caller still holds
  mapRecords(file, copy, (rec, field) => {
    const v = rec[field];
    if (typeof v === "string" && v !== "" && !isSealed(v)) rec[field] = sealSecret(v);
  });
  return copy;
}

/** Decrypts registered secret fields in place (the object was just parsed, nothing else references it). */
export function decryptRegistered<T = any>(file: string, data: T): T {
  mapRecords(file, data, (rec, field) => {
    const v = rec[field];
    if (!isSealed(v)) return;
    try { rec[field] = openSecret(v); }
    catch { warnOnce(`${file}:${field}`, `[secrets] cannot decrypt ${file} "${field}" - wrong PANEL_SECRET_KEY / secret.key? The stored value is left untouched.`); }
  });
  return data;
}

export function hasPlaintextSecrets(file: string, data: any): boolean {
  let found = false;
  mapRecords(file, data, (rec, field) => { const v = rec[field]; if (typeof v === "string" && v !== "" && !isSealed(v)) found = true; });
  return found;
}

/**
 * Startup migration: seals every registered plaintext secret already on disk.
 * Each file is verified after rewriting (decrypts back to exactly the original); if not, the original bytes are
 * put back. No plaintext copy is kept on disk. Returns the files that were migrated.
 */
export async function migrateSecretsAtRest(
  io: { readJSON: (f: string) => Promise<any>; writeJSON: (f: string, d: any) => Promise<void> },
): Promise<string[]> {
  const dataDir = path.join(process.cwd(), ".data");
  const migrated: string[] = [];
  for (const file of Object.keys(SECRET_FIELDS)) {
    const full = path.join(dataDir, file);
    let raw: string;
    try { raw = fs.readFileSync(full, "utf8"); } catch { continue; }
    let original: any;
    try { original = JSON.parse(raw); } catch { continue; } // corrupt files are handled (and kept aside) by readJSON
    if (!hasPlaintextSecrets(file, original)) continue;

    await io.writeJSON(file, structuredClone(original)); // encrypts on the way out
    const back = await io.readJSON(file);                // decrypts on the way in
    if (JSON.stringify(back) === JSON.stringify(original) && !hasPlaintextSecrets(file, JSON.parse(fs.readFileSync(full, "utf8")))) {
      migrated.push(file);
    } else {
      console.error(`[secrets] verification failed for ${file} - restoring the original file`);
      const tmp = `${full}.restore.tmp`;
      fs.writeFileSync(tmp, raw, { mode: 0o600 });
      fs.renameSync(tmp, full);
    }
  }
  if (migrated.length) console.log(`[secrets] encrypted plaintext secrets at rest in: ${migrated.join(", ")}`);
  return migrated;
}

/* API responses: the admin UI gets a placeholder instead of the stored secret, so a stolen session or a
   browser extension can't read third-party keys back out of /api/system/settings. Saving the placeholder
   unchanged means "keep the current value"; an empty string clears it; anything else replaces it. */
export const SECRET_MASK = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
export const maskSecret = (v: unknown): string => (typeof v === "string" && v !== "" ? SECRET_MASK : "");
export const isMaskedSecret = (v: unknown): boolean => v === SECRET_MASK;

/** Test helper. */
export function _resetSecretWarnings() { warned.clear(); }
