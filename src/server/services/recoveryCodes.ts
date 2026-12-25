import crypto from "crypto";

/* 2FA recovery codes. 80 random bits each, so a fast hash (SHA-256) is sufficient: there is nothing to
   guess offline, unlike a password. Only hashes are stored; a used code's hash is removed. */
export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no 0/O/1/I

const normalize = (code: unknown) => String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const looksLikeRecoveryCode = (code: unknown) => normalize(code).length === 16;
const hashCode = (code: unknown) => crypto.createHash("sha256").update(normalize(code)).digest("hex");

export function generateRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = Array.from(crypto.randomBytes(16), (b) => ALPHABET[b & 31]).join("");
    return raw.match(/.{4}/g)!.join("-");
  });
  return { codes, hashes: codes.map(hashCode) };
}

/** Removes the matching hash from `user`. Call inside updateUsers() so that it is atomic. */
export function consumeRecoveryCode(user: any, code: unknown): boolean {
  if (!looksLikeRecoveryCode(code)) return false;
  const list: string[] = Array.isArray(user.recoveryCodeHashes) ? user.recoveryCodeHashes : [];
  const i = list.indexOf(hashCode(code));
  if (i === -1) return false;
  user.recoveryCodeHashes = list.filter((_, n) => n !== i);
  return true;
}
