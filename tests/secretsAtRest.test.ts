import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";

const cwd = process.cwd();
// db.ts fixes its data directory when the module is first loaded, so every test shares ONE temp dir
// (chdir before the first import) and just empties .data between tests.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xynex-secrets-"));
let sec: typeof import("../src/server/utils/security");
let at: typeof import("../src/server/services/secretsAtRest");
let db: typeof import("../src/server/services/db");

const raw = (f: string) => fs.readFileSync(path.join(tmp, ".data", f), "utf8");
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

beforeAll(async () => {
  process.chdir(tmp);
  sec = await import("../src/server/utils/security");
  at = await import("../src/server/services/secretsAtRest");
  db = await import("../src/server/services/db");
});
beforeEach(() => {
  process.chdir(tmp);
  fs.emptyDirSync(path.join(tmp, ".data"));
  delete process.env.PANEL_SECRET_KEY;
  sec._resetSecretKeyCache();
  at._resetSecretWarnings();
});
afterEach(() => { delete process.env.PANEL_SECRET_KEY; });
afterAll(() => { process.chdir(cwd); fs.removeSync(tmp); });

describe("key management", () => {
  it("falls back to .data/secret.key (created 0600) when no env key is set", () => {
    const sealed = sec.sealSecret("hunter2");
    expect(sec.isSealed(sealed)).toBe(true);
    expect(sec.openSecret(sealed)).toBe("hunter2");
    expect(sec.secretKeySource()).toBe("file");
    expect(fs.statSync(path.join(tmp, ".data", "secret.key")).mode & 0o777).toBe(0o600);
  });

  it("PANEL_SECRET_KEY takes over and no key file is written", () => {
    process.env.PANEL_SECRET_KEY = KEY_A;
    const sealed = sec.sealSecret("hunter2");
    expect(sec.openSecret(sealed)).toBe("hunter2");
    expect(sec.secretKeySource()).toBe("env");
    expect(fs.existsSync(path.join(tmp, ".data", "secret.key"))).toBe(false);
  });

  it("values sealed with the old file key stay readable after an env key is introduced", () => {
    const old = sec.sealSecret("legacy-secret");            // sealed with the file key
    process.env.PANEL_SECRET_KEY = KEY_A;
    expect(sec.openSecret(old)).toBe("legacy-secret");      // still opens (file key kept as fallback)
    const fresh = sec.sealSecret("new-secret");             // sealed with the env key
    expect(sec.openSecret(fresh)).toBe("new-secret");
  });

  it("a different key cannot open a sealed value (GCM authentication)", () => {
    process.env.PANEL_SECRET_KEY = KEY_A;
    const sealed = sec.sealSecret("top-secret");
    process.env.PANEL_SECRET_KEY = KEY_B;
    expect(() => sec.openSecret(sealed)).toThrow();
  });

  it("accepts hex, base64(32 bytes) and passphrases; ignores keys that are too short", () => {
    for (const k of [KEY_A, Buffer.alloc(32, 7).toString("base64"), "correct horse battery staple"]) {
      process.env.PANEL_SECRET_KEY = k;
      expect(sec.openSecret(sec.sealSecret("x"))).toBe("x");
      expect(sec.secretKeySource()).toBe("env");
    }
    process.env.PANEL_SECRET_KEY = "short";
    expect(sec.secretKeySource()).toBe("file"); // fell back to the key file
  });

  it("does not seal twice and still reads legacy plaintext", () => {
    const sealed = sec.sealSecret("v");
    expect(sec.openSecret(sec.openSecret(sealed))).toBe("v");
    expect(sec.openSecret("plain-legacy")).toBe("plain-legacy");
  });
});

describe("encryption at rest through db.ts", () => {
  it("settings secrets are ciphertext on disk but plaintext to the application", async () => {
    await db.writeJSON("settings.json", { cloudflareApiToken: "cf-token-123", discordWebhookUrl: "https://discord.com/api/webhooks/1/abc", siteName: "My Panel", curseforgeApiKey: "" });
    const onDisk = raw("settings.json");
    expect(onDisk).not.toContain("cf-token-123");
    expect(onDisk).not.toContain("webhooks/1/abc");
    expect(onDisk).toContain("My Panel");                // non-secret fields untouched
    expect(onDisk).toContain("enc:v1:");
    const s = await db.readJSON("settings.json");
    expect(s.cloudflareApiToken).toBe("cf-token-123");
    expect(s.discordWebhookUrl).toBe("https://discord.com/api/webhooks/1/abc");
    expect(s.curseforgeApiKey).toBe("");                 // empty stays empty (UI "not configured" check)
  });

  it("does not mutate the object the caller passed in", async () => {
    const mine = { cloudflareApiToken: "keep-me-plain" };
    await db.writeJSON("settings.json", mine);
    expect(mine.cloudflareApiToken).toBe("keep-me-plain");
  });

  it("encrypts per-record fields in arrays (database passwords, node tokens)", async () => {
    await db.writeJSON("databases.json", [{ id: "d1", dbUser: "u", dbPassword: "pw-one" }, { id: "d2", dbUser: "v", dbPassword: "pw-two" }]);
    await db.writeJSON("nodes.json", [{ id: "n1", tokenId: "visible-id", token: "node-secret-token" }, { id: "local", isLocal: true }]);
    expect(raw("databases.json")).not.toMatch(/pw-one|pw-two/);
    expect(raw("nodes.json")).not.toContain("node-secret-token");
    expect(raw("nodes.json")).toContain("visible-id");   // the id is not a secret
    const dbs = await db.readJSON("databases.json");
    expect(dbs.map((d: any) => d.dbPassword)).toEqual(["pw-one", "pw-two"]);
    const nodes = await db.readJSON("nodes.json");
    expect(nodes[0].token).toBe("node-secret-token");
    expect(nodes[1].token).toBeUndefined();
  });

  it("read-modify-write cycles never double-encrypt or lose a value", async () => {
    await db.writeJSON("settings.json", { cloudflareApiToken: "t1" });
    for (let i = 0; i < 3; i++) await db.updateJSON("settings.json", {}, (s: any) => { s.n = i; return s; });
    expect((await db.readJSON("settings.json")).cloudflareApiToken).toBe("t1");
    expect(raw("settings.json").match(/enc:v1:/g)).toHaveLength(1);
  });

  it("an undecryptable value is passed through untouched and survives a rewrite (never blanked)", async () => {
    process.env.PANEL_SECRET_KEY = KEY_A;
    await db.writeJSON("settings.json", { cloudflareApiToken: "needs-key-A" });
    const sealedOnDisk = JSON.parse(raw("settings.json")).cloudflareApiToken;

    process.env.PANEL_SECRET_KEY = KEY_B;                // operator lost / changed the key
    const read = await db.readJSON("settings.json");
    expect(read.cloudflareApiToken).toBe(sealedOnDisk);  // opaque, but NOT empty
    await db.writeJSON("settings.json", { ...read, theme: "dark" });
    expect(JSON.parse(raw("settings.json")).cloudflareApiToken).toBe(sealedOnDisk); // still the original ciphertext

    process.env.PANEL_SECRET_KEY = KEY_A;                // key restored -> everything works again
    expect((await db.readJSON("settings.json")).cloudflareApiToken).toBe("needs-key-A");
  });

  it("files without registered secret fields are written exactly as before", async () => {
    await db.writeJSON("servers.json", [{ id: "s1", token: "not-in-registry" }]);
    expect(raw("servers.json")).toContain("not-in-registry");
  });
});

describe("startup migration", () => {
  it("encrypts existing plaintext secrets, verifies them, and is idempotent", async () => {
    fs.outputFileSync(path.join(tmp, ".data", "settings.json"), JSON.stringify({ cloudflareApiToken: "old-plain-token", siteName: "x" }));
    fs.outputFileSync(path.join(tmp, ".data", "databases.json"), JSON.stringify([{ id: "d", dbPassword: "old-db-pass" }]));
    fs.outputFileSync(path.join(tmp, ".data", "nodes.json"), JSON.stringify([{ id: "n", token: "tok" }]));

    const first = await at.migrateSecretsAtRest(db);
    expect(first.sort()).toEqual(["databases.json", "nodes.json", "settings.json"]);
    expect(raw("settings.json")).not.toContain("old-plain-token");
    expect(raw("databases.json")).not.toContain("old-db-pass");
    expect((await db.readJSON("settings.json")).cloudflareApiToken).toBe("old-plain-token");
    expect((await db.readJSON("databases.json"))[0].dbPassword).toBe("old-db-pass");

    expect(await at.migrateSecretsAtRest(db)).toEqual([]);   // nothing left to do
    // no plaintext copy was left lying around
    expect(fs.readdirSync(path.join(tmp, ".data")).filter((f) => /bak|copy|restore|pre-/i.test(f))).toEqual([]);
  });

  it("puts the original file back if verification fails", async () => {
    const original = JSON.stringify({ cloudflareApiToken: "must-survive" });
    fs.outputFileSync(path.join(tmp, ".data", "settings.json"), original);
    const broken = { readJSON: async () => ({ cloudflareApiToken: "something-else" }), writeJSON: db.writeJSON };
    expect(await at.migrateSecretsAtRest(broken as any)).toEqual([]);
    expect(raw("settings.json")).toBe(original);
  });

  it("skips missing and corrupt files without throwing", async () => {
    fs.outputFileSync(path.join(tmp, ".data", "nodes.json"), "{not json");
    await expect(at.migrateSecretsAtRest(db)).resolves.toEqual([]);
  });
});

describe("API masking", () => {
  it("shows a placeholder for set secrets and nothing for unset ones", () => {
    expect(at.maskSecret("abc")).toBe(at.SECRET_MASK);
    expect(at.maskSecret("")).toBe("");
    expect(at.maskSecret(undefined)).toBe("");
    expect(at.maskSecret("abc")).not.toContain("abc");
    expect(at.isMaskedSecret(at.SECRET_MASK)).toBe(true);
    expect(at.isMaskedSecret("real-value")).toBe(false);
  });
});
