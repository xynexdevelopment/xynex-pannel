import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

/** Tells an administrator that 2FA is required, and when access becomes restricted. */
export default function TwoFactorNotice() {
  const { user } = useAuth();
  const policy = user?.twoFactorPolicy;
  if (!policy?.required || policy.compliant || user.twoFactorEnabled) return null;
  return (
    <div role="alert" className="px-4 py-2 text-sm text-center bg-amber-500/15 border-b border-amber-500/30 text-foreground">
      {policy.enforced ? "Administrator access is locked until you set up 2FA. " : `Set up 2FA before ${new Date(policy.deadline).toLocaleDateString()}. `}
      <Link to="/settings" className="underline font-semibold">Open Settings and enable Two-Factor Authentication</Link>
    </div>
  );
}
