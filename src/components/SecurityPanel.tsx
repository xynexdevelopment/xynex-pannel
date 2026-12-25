import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { useAuth } from "../context/AuthContext";

const input = "w-full bg-muted border border-border focus:border-theme-500 rounded-xl px-4 py-2.5 text-foreground outline-none";
const button = "bg-theme-500 hover:bg-theme-600 disabled:opacity-50 text-foreground font-semibold px-5 py-2.5 rounded-xl transition-all";
const quiet = "px-4 py-2 rounded-xl border border-border-subtle text-sm text-muted-foreground hover:text-foreground transition-all";

/** Recovery codes, active sessions and (for staff) the admin 2FA policy. */
export default function SecurityPanel({ newCodes }: { newCodes: string[] | null }) {
  const { user, replaceToken, refreshUser } = useAuth();
  const [codes, setCodes] = useState<string[] | null>(newCodes);
  const [sessions, setSessions] = useState<any[]>([]);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [policy, setPolicy] = useState<any>(null);
  const [error, setError] = useState("");
  const isStaff = user?.role === "admin" || user?.role === "owner";

  useEffect(() => { setCodes(newCodes); }, [newCodes]);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); } catch (e: any) { setError(e.response?.data?.error || "Request failed"); }
  };
  const loadSessions = useCallback(async () => {
    try { setSessions((await axios.get("/api/auth/sessions")).data); } catch { setSessions([]); }
  }, []);
  useEffect(() => {
    loadSessions();
    if (isStaff) axios.get("/api/auth/2fa/policy").then((r) => setPolicy(r.data)).catch(() => setPolicy(null));
  }, [loadSessions, isStaff, user?.twoFactorEnabled]);

  const regenerate = () => run(async () => {
    const res = await axios.post("/api/auth/2fa/recovery-codes", { password, code });
    setCodes(res.data.recoveryCodes); setPassword(""); setCode(""); await refreshUser();
  });
  const savePolicy = (requireAdmin2FA: boolean) => run(async () => {
    const res = await axios.put("/api/auth/2fa/policy", { requireAdmin2FA, graceDays: policy.graceDays, password, code });
    setPolicy(res.data); setPassword(""); setCode("");
  });

  return (
    <div className="border-t border-border-subtle pt-6 mt-6 max-w-md flex flex-col gap-4">
      {error && <div role="alert" className="p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-red-300 text-sm">{error}</div>}

      {codes && (
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/10">
          <p className="text-sm font-semibold text-foreground mb-2">Save these recovery codes now. They will not be shown again.</p>
          <pre className="text-sm font-mono select-all text-foreground">{codes.join("\n")}</pre>
          <button type="button" className={`${quiet} mt-3`} onClick={() => setCodes(null)}>I saved them</button>
        </div>
      )}

      {(user?.twoFactorEnabled || policy) && (
        <>
          <h3 className="text-lg font-semibold text-foreground">Recovery and policy</h3>
          <p className="text-sm text-muted-foreground">Confirm with your password and a current 6-digit code.</p>
          <input className={input} type="password" placeholder="Current password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <input className={input} inputMode="numeric" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
        </>
      )}
      {user?.twoFactorEnabled && (
        <div className="flex items-center gap-3 flex-wrap">
          <button type="button" className={button} onClick={regenerate}>New recovery codes</button>
          <span className="text-xs text-muted-foreground">{user.recoveryCodesRemaining ?? 0} unused. New codes cancel the old ones.</span>
        </div>
      )}
      {policy && (
        <div className="flex items-center gap-3 flex-wrap">
          <button type="button" className={button} onClick={() => savePolicy(!policy.requireAdmin2FA)}>
            {policy.requireAdmin2FA ? "Stop requiring admin 2FA" : "Require 2FA for admins"}
          </button>
          <label className="text-xs text-muted-foreground flex items-center gap-2">
            Grace days
            <input className={`${input} w-20`} type="number" min={0} max={30} value={policy.graceDays}
              onChange={(e) => setPolicy({ ...policy, graceDays: Number(e.target.value) })} />
          </label>
        </div>
      )}

      <h3 className="text-lg font-semibold text-foreground mt-2">Active sessions</h3>
      {sessions.map((s) => (
        <div key={s.id} className="flex items-center justify-between gap-3 p-3 rounded-xl border border-border-subtle">
          <div className="min-w-0">
            <p className="text-sm text-foreground truncate">{s.userAgent || "Unknown device"}{s.current ? " (this device)" : ""}</p>
            <p className="text-xs text-muted-foreground">{s.ip} · signed in {new Date(s.createdAt).toLocaleString()} · active {new Date(s.lastSeenAt).toLocaleString()}</p>
          </div>
          {!s.current && (
            <button type="button" className={quiet} onClick={() => run(async () => { await axios.delete(`/api/auth/sessions/${s.id}`); await loadSessions(); })}>Revoke</button>
          )}
        </div>
      ))}
      <button type="button" className={quiet} onClick={() => run(async () => {
        const res = await axios.post("/api/auth/sessions/revoke-others");
        replaceToken(res.data.token); setTimeout(loadSessions, 0);
      })}>Sign out all other devices</button>
    </div>
  );
}
