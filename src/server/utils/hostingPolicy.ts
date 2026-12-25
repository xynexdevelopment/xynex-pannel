/* Hosting policy: when is it acceptable to run customer code, and where?

   HOSTING_MODE=private (default)  one trusted operator / friends. The native engine (plain host processes) may be used
                                   when no Docker/Podman socket exists, with a loud startup warning.
   HOSTING_MODE=public             strangers' code. Never run it without container isolation: native mode is forced
                                   off, and if there is no container runtime the panel REFUSES to create or start
                                   servers instead of simulating or falling back.

   Independent of the mode:
     ALLOW_NATIVE_ENGINE=false      never use the native engine
     NATIVE_ALLOW_USER_SERVERS=true allow non-admin owners on native servers (default: admins only, because a native
                                    server runs as the panel's own OS user) */

type Env = Record<string, string | undefined>;
export type HostingMode = "private" | "public";
export type Engine = "docker" | "native" | "sandbox";

const isOn = (v: string | undefined) => ["1", "true", "yes", "on"].includes((v || "").trim().toLowerCase());

export function hostingMode(env: Env = process.env): HostingMode {
  return (env.HOSTING_MODE || "").trim().toLowerCase() === "public" ? "public" : "private";
}

export function nativeEngineAllowed(env: Env = process.env): boolean {
  return (env.ALLOW_NATIVE_ENGINE || "").trim().toLowerCase() !== "false" && hostingMode(env) !== "public";
}

/** Why customer code must not be executed right now, or null when it may be. */
export function executionBlockedReason(engine: Engine, env: Env = process.env): string | null {
  if (hostingMode(env) === "public" && engine !== "docker") {
    return "This panel is in public hosting mode (HOSTING_MODE=public) but no Docker/Podman runtime is available. " +
      "Servers are not created or started without container isolation. Install Docker/Podman and restart the panel.";
  }
  return null;
}

/** Existing "native-<id>" servers must not start where the native engine is not allowed. */
export function nativeStartBlockedReason(containerId: string, nativePrefix: string, env: Env = process.env): string | null {
  if (containerId.startsWith(nativePrefix) && !nativeEngineAllowed(env)) {
    return hostingMode(env) === "public"
      ? "Native (non-container) servers are disabled in public hosting mode. Recreate this server on a Docker/Podman host."
      : "The native engine is disabled (ALLOW_NATIVE_ENGINE=false). Recreate this server on a Docker/Podman host.";
  }
  return null;
}

/** Native servers run as the panel's own OS user, so only trusted (admin) owners may have them. */
export function nativeOwnerBlockedReason(engine: Engine, ownerRole: string | undefined, env: Env = process.env): string | null {
  if (engine !== "native") return null;
  if (isOn(env.NATIVE_ALLOW_USER_SERVERS)) return null;
  if (ownerRole === "admin" || ownerRole === "owner") return null;
  return "The native engine has no container isolation, so servers on it can only be owned by admins " +
    "(set NATIVE_ALLOW_USER_SERVERS=true to override, or install Docker/Podman).";
}
