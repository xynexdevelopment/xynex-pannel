import React, { useState } from "react";
import axios from "axios";
import { Link } from "react-router-dom";

const input = "w-full bg-muted border border-border focus:border-theme-500 rounded-xl px-4 py-2.5 text-foreground outline-none";

export default function ResetPassword() {
  const [token, setToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [done, setDone] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage("");
    try {
      await axios.post("/api/auth/password/reset", { token: token.trim(), newPassword, code: code.trim() });
      setDone(true);
    } catch (err: any) {
      setMessage(err.response?.data?.error || "Reset failed");
    }
  };

  return (
    <div className="min-h-[100dvh] w-full flex items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-card border border-border-subtle rounded-3xl p-6 flex flex-col gap-3">
        <h1 className="text-xl font-bold text-foreground">Reset password</h1>
        {done ? (
          <p className="text-sm text-foreground">Password changed. All devices were signed out.</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">Ask a panel administrator for a one-time reset code. Email reset is not configured.</p>
            <input className={input} required placeholder="Reset code" value={token} onChange={(e) => setToken(e.target.value)} />
            <input className={input} required type="password" minLength={8} placeholder="New password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
            <input className={input} placeholder="2FA or recovery code (if enabled)" value={code} onChange={(e) => setCode(e.target.value)} />
            {message && <p role="alert" className="text-sm text-red-300">{message}</p>}
            <button type="submit" className="bg-theme-500 hover:bg-theme-600 text-foreground font-semibold px-5 py-2.5 rounded-xl">Set new password</button>
          </>
        )}
        <Link to="/login" className="text-sm text-muted-foreground hover:text-foreground">Back to sign in</Link>
      </form>
    </div>
  );
}
