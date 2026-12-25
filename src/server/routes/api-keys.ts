import express from "express";
import crypto from "crypto";
import { requireAdmin, API_KEY_SCOPES } from "../middleware/auth.js";
import { readJSON, updateJSON } from "../services/db.js";
import { audit } from "../services/securityAudit.js";

const router = express.Router();

router.use(requireAdmin);
// API keys must never be able to mint/list/revoke other API keys (privilege persistence).
router.use((req, res, next) => {
  if ((req as any).user?.isApiKey) return res.status(403).json({ error: "API keys cannot manage API keys" });
  next();
});

// List API Keys
router.get("/", async (req, res) => {
  try {
    const apiKeys = await readJSON("api_keys.json") || [];
    // Omit key_hash when listing
    const keysWithoutHash = apiKeys.map((key: any) => ({
      id: key.id,
      label: key.label,
      scopes: key.scopes,
      created_by: key.created_by,
      created_at: key.created_at,
      expires_at: key.expires_at,
      last_used_at: key.last_used_at,
      revoked: key.revoked
    }));
    res.json(keysWithoutHash);
  } catch (err: any) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Create API Key
router.post("/", async (req, res) => {
  try {
    const { label, scopes, expires_at } = req.body;
    const user = (req as any).user;

    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((x: unknown) => !(API_KEY_SCOPES as readonly string[]).includes(x as string)))) {
      return res.status(400).json({ error: `scopes must be a non-empty array of: ${API_KEY_SCOPES.join(", ")}` });
    }

    if (expires_at && !(typeof expires_at === "string" && Date.parse(expires_at) > Date.now())) {
      return res.status(400).json({ error: "expires_at must be a date in the future" });
    }

    // 192 bits of randomness (the previous 14-char alphabet key had ~83 bits and a modulo bias).
    const keyString = `xynex-${crypto.randomBytes(24).toString("base64url")}`;
    
    // Hash the key for storage
    const keyHash = crypto.createHash('sha256').update(keyString).digest('hex');

    const newKey = {
      id: crypto.randomUUID(),
      key_hash: keyHash,
      label: label || "Unnamed Key",
      scopes: scopes || ["*"],
      created_by: user.id,
      created_at: new Date().toISOString(),
      expires_at: expires_at || null,
      last_used_at: null,
      revoked: false
    };

    await updateJSON<any[]>("api_keys.json", [], (keys) => [...keys, newKey]);
    audit("apikey.created", { keyId: newKey.id, by: user.id, scopes: newKey.scopes.join(",") });

    res.json({
      success: true,
      key: keyString, // Only show once
      id: newKey.id,
      label: newKey.label,
      scopes: newKey.scopes,
      expires_at: newKey.expires_at
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Rotate: same label, scopes and expiry, new secret; the old secret stops working in the same write.
router.post("/:id/rotate", async (req, res) => {
  try {
    const user = (req as any).user;
    const keyString = `xynex-${crypto.randomBytes(24).toString("base64url")}`;
    let found = false;
    await updateJSON<any[]>("api_keys.json", [], (keys) => keys.map((k: any) => {
      // Only the creator may rotate: the new secret acts with the creator's role.
      if (k.id !== req.params.id || k.revoked || k.created_by !== user.id) return k;
      found = true;
      return { ...k, key_hash: crypto.createHash("sha256").update(keyString).digest("hex"), rotated_at: new Date().toISOString(), last_used_at: null };
    }));
    if (!found) return res.status(404).json({ error: "Key not found (you can only rotate your own keys)" });
    audit("apikey.rotated", { keyId: req.params.id, by: user.id });
    res.set("Cache-Control", "no-store").json({ success: true, key: keyString });
  } catch {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Delete API Key
router.delete("/:id", async (req, res) => {
  try {
    let found = false;
    await updateJSON<any[]>("api_keys.json", [], (keys) => keys.filter((k: any) => {
      if (k.id !== req.params.id) return true;
      found = true;
      return false;
    }));
    if (!found) return res.status(404).json({ error: "Key not found" });
    audit("apikey.deleted", { keyId: req.params.id, by: (req as any).user.id });
    res.json({ success: true, message: "Key deleted successfully" });
  } catch {
    res.status(500).json({ error: "Internal Server Error" });
  }
});


export default router;
