import { monitoringReport } from "../services/monitoring.js";
import { maskSecret, isMaskedSecret } from "../services/secretsAtRest.js";
import { assertPublicHttpUrl } from "../utils/security.js";
import path from "path";
import fs from "fs-extra";
import fsSync from "fs";
import express from "express";
import { BCRYPT_ROUNDS } from "../utils/security.js";
import { getVersions } from "../services/docker.js";
import { requireAuth, sessionOnly } from "../middleware/auth.js";
import { updateUsers, findUser, HttpError } from "../services/users.js";
import { dropUserSessions } from "../services/sessions.js";
import { dropResetTokens } from "../services/passwordReset.js";
import { revalidateSockets } from "../services/socketAuth.js";
import { audit } from "../services/securityAudit.js";
import os from "os";
import { readJSON, updateJSON } from "../services/db.js";
import bcrypt from "bcryptjs";
import { upsertTunnelHostname, upsertTunnelDns } from "../services/cloudflare.js";
import { banIp, unbanIp, listBannedIps } from "../middleware/ipBan.js";
import { getTrafficSnapshot, getTrackedIpCount } from "../middleware/trafficStats.js";

const router = express.Router();

router.use(requireAuth);

// Role hierarchy: only an "owner" may create, modify, delete or take over an "owner" account,
// so a regular admin (or a leaked admin API key) can't escalate to / lock out the owner.
const VALID_ROLES = ["user", "admin", "owner"];
const targetProtected = (actor: any, target: any) =>
  target && (target.role === "owner") && actor.role !== "owner";

router.get("/next-port", async (req, res) => {
  try {
    const settings = await readJSON("settings.json") || {};
    // Default to a 19100-50000 auto-incrementing range out of the box so
    // server creation always gets a free port without an admin having to
    // configure a node port range first. An admin-configured range (if set)
    // still takes priority.
    const start = Number(settings.nodePortRangeStart) || 19100;
    const end = Number(settings.nodePortRangeEnd) || 50000;
    if (end < start) {
      return res.json({ available: false, message: "No port range configured for this node yet." });
    }
    const servers = await readJSON("servers.json") || [];
    const usedPorts = new Set(servers.map((s: any) => Number(s.port)));
    for (let p = start; p <= end; p++) {
      if (!usedPorts.has(p)) {
        return res.json({ available: true, port: p, nodeIp: settings.nodeIp || "0.0.0.0" });
      }
    }
    res.json({ available: false, message: "Every port in the configured range is already in use." });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to find an available port" });
  }
});

router.get("/versions", async (req, res) => {
  const type = (req.query.type as string) || "PAPER";
  const versions = await getVersions(type);
  res.json(versions);
});

// Deprecated endpoint for backward compatibility
router.get("/paper-versions", async (req, res) => {
  const versions = await getVersions("PAPER");
  res.json(versions);
});

// Real host CPU% sampled in the background (delta of os.cpus() times), so the
// dashboard shows an actual percentage instead of a load-average guess.
let lastCpu = os.cpus().map((c) => ({ ...c.times }));
let cpuPercent = 0;
const sampleCpu = () => {
  const now = os.cpus().map((c) => ({ ...c.times }));
  let idle = 0;
  let total = 0;
  now.forEach((t, i) => {
    const prev = lastCpu[i] || t;
    const d = {
      user: t.user - prev.user, nice: t.nice - prev.nice, sys: t.sys - prev.sys,
      idle: t.idle - prev.idle, irq: t.irq - prev.irq,
    };
    idle += d.idle;
    total += d.user + d.nice + d.sys + d.idle + d.irq;
  });
  lastCpu = now;
  if (total > 0) cpuPercent = Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100)));
};
setInterval(sampleCpu, 3000).unref();

router.get("/stats", async (req, res) => {
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();

  // Real disk usage of the volume the panel runs on (fs.statfs, Node 18.15+).
  let totalDisk = 0;
  let usedDisk = 0;
  let diskUsage = 0;
  try {
    const st: any = await (await import("fs")).promises.statfs(process.cwd());
    totalDisk = Number(st.blocks) * Number(st.bsize);
    usedDisk = (Number(st.blocks) - Number(st.bavail)) * Number(st.bsize);
    diskUsage = totalDisk > 0 ? Math.round((usedDisk / totalDisk) * 100) : 0;
  } catch { /* statfs unavailable: leave zeros */ }

  res.json({
    cpuUsage: Math.round(os.loadavg()[0] * 100) / 100, // load average (kept for existing screens)
    cpuPercent,
    cpuCores: os.cpus().length,
    totalMemory,
    freeMemory,
    ramUsage: Math.round(((totalMemory - freeMemory) / totalMemory) * 100),
    totalDisk,
    usedDisk,
    diskUsage,
    uptimeSeconds: Math.round(os.uptime()),
  });
});

router.get("/users", async (req, res) => {
  const user = (req as any).user;
  if(user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden"});
  const users = await readJSON("users.json") || [];
  // never return passwords
  res.json(users.map((u: any) => ({ id: u.id, username: u.username, role: u.role || 'admin', isGoogleUser: !!u.googleId, createdAt: u.createdAt, lastIp: u.lastIp || null, lastLoginAt: u.lastLoginAt || null })));
});

router.post("/users", sessionOnly, async (req, res) => {
  const user = (req as any).user;
  if(user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden"});
  const { username, password, role } = req.body;
  if (!username || !password || !role) return res.status(400).json({ error: "Missing fields" });
  if (typeof username !== "string" || typeof password !== "string" || typeof role !== "string") return res.status(400).json({ error: "Invalid fields" });
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: "Invalid role" });
  if (role === "owner" && user.role !== "owner") return res.status(403).json({ error: "Only an owner can create owner accounts" });
  if (username.trim().length < 3) return res.status(400).json({ error: "Username must be at least 3 characters" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  if ((user as any).isApiKey) return res.status(403).json({ error: "API keys cannot create users" });

  const users = await readJSON("users.json") || [];
  if (users.find((u: any) => u.username === username)) return res.status(400).json({ error: "Username taken" });

  const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const newUserId = Date.now().toString();
  try {
    await updateUsers((all) => {
      if (all.some((u: any) => u.username === username)) throw new HttpError(400, "Username taken");
      all.push({ id: newUserId, username, password: hashedPassword, role, createdAt: new Date().toISOString() });
    });
  } catch (e: any) { return res.status(e.status || 500).json({ error: e.message }); }
  audit("admin.user.created", { userId: newUserId, by: user.id, role });
  res.json({ success: true, id: newUserId, username, role });
});

router.delete("/users/:id", sessionOnly, async (req, res) => {
  const user = (req as any).user;
  if(user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden"});
  
  const users = await readJSON("users.json") || [];
  const victim = users.find((u: any) => u.id === req.params.id);
  if (victim && targetProtected(user, victim)) return res.status(403).json({ error: "Only an owner can delete an owner account" });
  if (req.params.id === user.id) return res.status(400).json({ error: "You cannot delete your own account" });
  await updateUsers((all) => { const i = all.findIndex((u: any) => u.id === req.params.id); if (i !== -1) all.splice(i, 1); });
  dropUserSessions(req.params.id);
  await dropResetTokens(req.params.id);
  audit("admin.user.deleted", { userId: req.params.id, by: user.id });
  await revalidateSockets();
  res.json({ success: true });
});


router.put("/users/:id/password", sessionOnly, async (req, res) => {
  const user = (req as any).user;
  if(user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden"});
  const { newPassword } = req.body;
  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: "Password must be 8-128 characters" });
  }
  
  const users = await readJSON("users.json") || [];
  const targetIndex = users.findIndex((u: any) => u.id === req.params.id);
  if (targetIndex === -1) return res.status(404).json({ error: "User not found" });
  if (targetProtected(user, users[targetIndex])) return res.status(403).json({ error: "Only an owner can change an owner's password" });
  
  if (users[targetIndex].id === "temp-admin") {
    return res.status(400).json({ error: "Cannot change password of default admin account." });
  }

  if (users[targetIndex].googleId || !users[targetIndex].password) {
    return res.status(400).json({ error: "Cannot change password for Google authenticated accounts." });
  }
  
  const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await updateUsers((all) => {
    const target = findUser(all, req.params.id);
    target.password = hashedPassword;
    target.passwordVersion = (target.passwordVersion || 0) + 1;
  });
  dropUserSessions(req.params.id);
  await dropResetTokens(req.params.id);
  audit("admin.user.password_set", { userId: req.params.id, by: user.id });
  await revalidateSockets();
  res.json({ success: true });
});

// Force-logout a user everywhere immediately by bumping their
// passwordVersion - every existing JWT for that account fails the
// passwordVersion check in requireAuth/requireAdmin on its very next
// request, without needing a server-side session store.
router.post("/users/:id/terminate", sessionOnly, async (req, res) => {
  const admin = (req as any).user;
  if (admin.role !== "admin" && admin.role !== "owner") return res.status(403).json({ error: "Forbidden" });

  const users = await readJSON("users.json") || [];
  const targetIndex = users.findIndex((u: any) => u.id === req.params.id);
  if (targetIndex === -1) return res.status(404).json({ error: "User not found" });
  if (targetProtected(admin, users[targetIndex])) return res.status(403).json({ error: "Only an owner can terminate an owner's sessions" });

  if (users[targetIndex].id === "temp-admin") {
    return res.status(400).json({ error: "Cannot terminate sessions for the default admin account." });
  }

  await updateUsers((all) => { const t = findUser(all, req.params.id); t.passwordVersion = (t.passwordVersion || 0) + 1; });
  dropUserSessions(req.params.id);
  audit("admin.user.sessions_terminated", { userId: req.params.id, by: admin.id });
  await revalidateSockets();
  res.json({ success: true });
});

// Ban the last IP address a given user logged in from. Requires the user
// to have logged in at least once since IP tracking was added.
router.post("/users/:id/ban-ip", async (req, res) => {
  const admin = (req as any).user;
  if (admin.role !== "admin" && admin.role !== "owner") return res.status(403).json({ error: "Forbidden" });

  const users = await readJSON("users.json") || [];
  const target = users.find((u: any) => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: "User not found" });

  if (!target.lastIp) {
    return res.status(400).json({ error: "No known IP address on record for this user yet (they need to log in at least once first)." });
  }

  await banIp(target.lastIp, `Banned via Admin Panel (user: ${target.username})`, admin.username || admin.id);
  res.json({ success: true, ip: target.lastIp });
});

router.get("/banned-ips", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  res.json(await listBannedIps());
});

router.post("/banned-ips", async (req, res) => {
  const admin = (req as any).user;
  if (admin.role !== "admin" && admin.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  const { ip, reason } = req.body;
  if (!ip || typeof ip !== "string") return res.status(400).json({ error: "An IP address is required" });
  await banIp(ip.trim(), reason || "", admin.username || admin.id);
  res.json({ success: true });
});

router.delete("/banned-ips/:ip", async (req, res) => {
  const admin = (req as any).user;
  if (admin.role !== "admin" && admin.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  await unbanIp(decodeURIComponent(req.params.ip));
  res.json({ success: true });
});

// Live per-IP traffic snapshot (requests in the last ~60s), for the admin
// "Traffic" tab. Lets an admin spot a flood and ban the source IP directly.
router.get("/traffic", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  res.json({
    rows: getTrafficSnapshot(50),
    trackedIps: getTrackedIpCount(),
  });
});

router.get("/cloudflare", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  const settings = await readJSON("settings.json") || {};
  res.json({
    cloudflareDomain: settings.cloudflareDomain || "",
    cloudflareApiToken: maskSecret(settings.cloudflareApiToken),
    cloudflareAccountId: settings.cloudflareAccountId || "",
    cloudflareTunnelId: settings.cloudflareTunnelId || "",
    cloudflareNoTlsVerify: settings.cloudflareNoTlsVerify !== undefined ? settings.cloudflareNoTlsVerify : true,
  });
});

router.post("/cloudflare/connect", sessionOnly, async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });

  const settings = await readJSON("settings.json") || {};
  const { cloudflareDomain, cloudflareApiToken, cloudflareAccountId, cloudflareTunnelId, cloudflareNoTlsVerify } = settings;

  if (!cloudflareDomain || !cloudflareApiToken || !cloudflareAccountId || !cloudflareTunnelId) {
    return res.status(400).json({ error: "Domain, API Token, Account ID, and Tunnel ID are all required." });
  }

  try {
    const creds = { apiToken: cloudflareApiToken, accountId: cloudflareAccountId, tunnelId: cloudflareTunnelId };
    await upsertTunnelHostname(creds, cloudflareDomain, "http://localhost:6767", cloudflareNoTlsVerify !== false);

    let dnsConfigured = false;
    try {
      dnsConfigured = await upsertTunnelDns(creds, cloudflareDomain);
    } catch (e) {
      dnsConfigured = false;
    }

    res.json({
      success: true,
      dnsConfigured,
      message: dnsConfigured
        ? `${cloudflareDomain} is now routed to this panel over HTTPS.`
        : `Route configured, but DNS could not be created automatically — add a CNAME record for ${cloudflareDomain} pointing to ${cloudflareTunnelId}.cfargotunnel.com manually.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to configure Cloudflare Tunnel" });
  }
});

router.get("/integrations", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  const settings = await readJSON("settings.json") || {};
  res.json({
    curseforgeApiKey: maskSecret(settings.curseforgeApiKey),
    aiSupportEnabled: settings.aiSupportEnabled !== undefined ? settings.aiSupportEnabled : false,
    aiSupportProvider: settings.aiSupportProvider || "groq",
    aiSupportGroqApiKey: maskSecret(settings.aiSupportGroqApiKey),
    aiSupportGeminiApiKey: maskSecret(settings.aiSupportGeminiApiKey),
    aiSupportName: settings.aiSupportName || "",
    aiSupportLogo: settings.aiSupportLogo || "",
    discordClientId: settings.discordClientId || "",
    discordClientSecret: maskSecret(settings.discordClientSecret),
    enableDiscordConnect: settings.enableDiscordConnect !== undefined ? settings.enableDiscordConnect : false,
    discordWebhookUrl: maskSecret(settings.discordWebhookUrl),
    discordNotifyServerEvents: settings.discordNotifyServerEvents !== undefined ? settings.discordNotifyServerEvents : false,
  });
});

// Admin-only operational overview: engine/hosting mode, host load, node liveness + reported metrics, active alerts.
router.get("/monitoring", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  try { res.json(await monitoringReport()); }
  catch (e: any) { res.status(500).json({ error: e.message || "Failed to build monitoring report" }); }
});

router.post("/test-discord-webhook", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  const { webhookUrl } = req.body;
  const url = (webhookUrl && !isMaskedSecret(webhookUrl)) ? webhookUrl : (await readJSON("settings.json") || {}).discordWebhookUrl;
  if (!url) return res.status(400).json({ error: "No webhook URL configured." });
  try {
    await assertPublicHttpUrl(String(url));
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{ title: "✅ Test Notification", description: "Your XyneX Panel Discord webhook is working!", color: 0x6366f1, timestamp: new Date().toISOString() }],
      }),
    });
    if (!resp.ok) return res.status(400).json({ error: `Discord rejected the request (HTTP ${resp.status}). Double-check the webhook URL.` });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to reach Discord." });
  }
});

router.put("/settings", sessionOnly, async (req, res) => {
  const user = (req as any).user;
  if(user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden"});
  const { 
    panelName, panelLogo, panelBackgroundImage, panelBackgroundBlur, 
    enablePlayit, enableTutorial, enableLoginAnimation, enableRegistration, theme, customTheme,
    navLayout, announcementEnabled, announcementText, announcementColor,
    enableGoogleLogin, firebaseApiKey, firebaseAuthDomain, firebaseProjectId,
    firebaseStorageBucket, firebaseMessagingSenderId, firebaseAppId,
    cloudflareDomain, cloudflareApiToken, cloudflareAccountId, cloudflareTunnelId, cloudflareNoTlsVerify,
    nodeIp, nodePortRangeStart, nodePortRangeEnd,
    curseforgeApiKey, aiSupportEnabled, aiSupportProvider, aiSupportGroqApiKey, aiSupportGeminiApiKey, aiSupportName, aiSupportLogo,
    discordClientId, discordClientSecret, enableDiscordConnect,
    maintenanceMode, maintenanceMessage,
    discordWebhookUrl, discordNotifyServerEvents
  } = req.body;
  const settings = await readJSON("settings.json") || {};
  if (panelName !== undefined) {
    settings.panelName = panelName || "XyneX Panel";
    try {
      const fs = await import("fs/promises");
      const path = await import("path");
      const targetPaths = [
        path.join(process.cwd(), "index.html"),
        path.join(process.cwd(), "dist", "index.html")
      ];
      for (const p of targetPaths) {
        try {
          let html = await fs.readFile(p, "utf-8");
          html = html.replace(/<title>.*<\/title>/i, `<title>${settings.panelName}</title>`);
          await fs.writeFile(p, html, "utf-8");
        } catch (e) {
          // Ignore if file doesn't exist
        }
      }
    } catch (err) {
      console.error("Error updating html title:", err);
    }
  }
  if (panelLogo !== undefined) settings.panelLogo = panelLogo;
  if (panelBackgroundImage !== undefined) settings.panelBackgroundImage = panelBackgroundImage;
  if (panelBackgroundBlur !== undefined) settings.panelBackgroundBlur = panelBackgroundBlur;
  if (enablePlayit !== undefined) settings.enablePlayit = enablePlayit;
  if (enableTutorial !== undefined) settings.enableTutorial = enableTutorial;
  if (enableLoginAnimation !== undefined) settings.enableLoginAnimation = enableLoginAnimation;
  if (enableRegistration !== undefined) settings.enableRegistration = enableRegistration;
  if (theme !== undefined) settings.theme = theme;
  if (customTheme !== undefined) settings.customTheme = customTheme;
  if (navLayout !== undefined) settings.navLayout = navLayout;
  if (announcementEnabled !== undefined) settings.announcementEnabled = announcementEnabled;
  if (announcementText !== undefined) settings.announcementText = announcementText;
  if (announcementColor !== undefined) settings.announcementColor = announcementColor;
  if (enableGoogleLogin !== undefined) settings.enableGoogleLogin = enableGoogleLogin;
  if (firebaseApiKey !== undefined) settings.firebaseApiKey = firebaseApiKey;
  if (firebaseAuthDomain !== undefined) settings.firebaseAuthDomain = firebaseAuthDomain;
  if (firebaseProjectId !== undefined) settings.firebaseProjectId = firebaseProjectId;
  if (firebaseStorageBucket !== undefined) settings.firebaseStorageBucket = firebaseStorageBucket;
  if (firebaseMessagingSenderId !== undefined) settings.firebaseMessagingSenderId = firebaseMessagingSenderId;
  if (firebaseAppId !== undefined) settings.firebaseAppId = firebaseAppId;
  if (cloudflareDomain !== undefined) settings.cloudflareDomain = cloudflareDomain;
  if (cloudflareApiToken !== undefined && !isMaskedSecret(cloudflareApiToken)) settings.cloudflareApiToken = cloudflareApiToken;
  if (cloudflareAccountId !== undefined) settings.cloudflareAccountId = cloudflareAccountId;
  if (cloudflareTunnelId !== undefined) settings.cloudflareTunnelId = cloudflareTunnelId;
  if (cloudflareNoTlsVerify !== undefined) settings.cloudflareNoTlsVerify = cloudflareNoTlsVerify;
  if (nodeIp !== undefined) settings.nodeIp = nodeIp;
  if (maintenanceMode !== undefined) settings.maintenanceMode = maintenanceMode;
  if (maintenanceMessage !== undefined) settings.maintenanceMessage = maintenanceMessage;
  if (discordWebhookUrl !== undefined && !isMaskedSecret(discordWebhookUrl)) {
    if (discordWebhookUrl) { try { await assertPublicHttpUrl(String(discordWebhookUrl)); } catch (e: any) { return res.status(400).json({ error: `Webhook URL rejected: ${e.message}` }); } }
    settings.discordWebhookUrl = discordWebhookUrl;
  }
  if (discordNotifyServerEvents !== undefined) settings.discordNotifyServerEvents = discordNotifyServerEvents;
  if (nodePortRangeStart !== undefined) settings.nodePortRangeStart = nodePortRangeStart;
  if (nodePortRangeEnd !== undefined) settings.nodePortRangeEnd = nodePortRangeEnd;
  if (curseforgeApiKey !== undefined && !isMaskedSecret(curseforgeApiKey)) settings.curseforgeApiKey = curseforgeApiKey;
  if (aiSupportEnabled !== undefined) settings.aiSupportEnabled = aiSupportEnabled;
  if (aiSupportProvider !== undefined) settings.aiSupportProvider = aiSupportProvider;
  if (aiSupportGroqApiKey !== undefined && !isMaskedSecret(aiSupportGroqApiKey)) settings.aiSupportGroqApiKey = aiSupportGroqApiKey;
  if (aiSupportGeminiApiKey !== undefined && !isMaskedSecret(aiSupportGeminiApiKey)) settings.aiSupportGeminiApiKey = aiSupportGeminiApiKey;
  if (aiSupportName !== undefined) settings.aiSupportName = aiSupportName;
  if (aiSupportLogo !== undefined) settings.aiSupportLogo = aiSupportLogo;
  if (discordClientId !== undefined) settings.discordClientId = String(discordClientId).trim();
  if (discordClientSecret !== undefined && !isMaskedSecret(discordClientSecret)) settings.discordClientSecret = String(discordClientSecret).trim();
  if (enableDiscordConnect !== undefined) settings.enableDiscordConnect = enableDiscordConnect;
  await updateJSON<any>("settings.json", {}, (fresh) => ({ ...settings, securityPolicy: fresh.securityPolicy }));
  req.app.get("io")?.emit("settings_updated");
  res.json({ success: true });
});

const UPDATE_LOG = path.join(process.cwd(), "update.log");
const UPDATE_LOCK = path.join(process.cwd(), ".update.lock");

router.get("/update/status", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  let log = "";
  try { log = (await fs.readFile(UPDATE_LOG, "utf8")).split("\n").slice(-60).join("\n"); } catch { /* no log yet */ }
  let running = false;
  try { const st = await fs.stat(UPDATE_LOCK); running = Date.now() - st.mtimeMs < 30 * 60 * 1000; } catch { /* no lock */ }
  res.json({ running, log, hasScript: await fs.pathExists(path.join(process.cwd(), "update.sh")) });
});

router.post("/update", async (req, res) => {
  const user = (req as any).user;
  if (user.role !== "admin" && user.role !== "owner") return res.status(403).json({ error: "Forbidden" });
  if ((user as any).isApiKey) return res.status(403).json({ error: "API keys cannot trigger updates" });

  const script = path.join(process.cwd(), "update.sh");
  if (!(await fs.pathExists(script))) {
    return res.status(404).json({ error: "update.sh was not found in the panel folder. Run 'bash install.sh update' once on the server to fetch it, then use this button." });
  }
  try { const st = await fs.stat(UPDATE_LOCK); if (Date.now() - st.mtimeMs < 30 * 60 * 1000) return res.status(409).json({ error: "An update is already running." }); } catch { /* no lock */ }

  const io = req.app.get("io");
  if (io) io.emit("system_update_started");
  res.json({ success: true, message: "Update started. Your data is backed up automatically before anything changes." });

  // Detached + logged: the script ends by restarting PM2 (which kills this very process),
  // so it must not be a child that dies with us.
  setTimeout(async () => {
    try {
      const { spawn } = await import("child_process");
      const out = fsSync.openSync(UPDATE_LOG, "w");
      const child = spawn("bash", [script], { cwd: process.cwd(), detached: true, stdio: ["ignore", out, out] });
      child.on("error", (err) => console.error("[update] failed to start:", err.message));
      child.unref();
    } catch (err: any) {
      console.error("[update] failed to start:", err?.message || err);
    }
  }, 1000);
});

export default router;
