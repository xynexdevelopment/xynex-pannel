/* The one place that decides who may do what with a server. HTTP routes and Socket.IO both use it.
   Staff and the server owner: everything the controllers allow. Sub-users: only what a rule below grants.
   A route with no rule is "manage" (owner/staff), so new routes are closed to sub-users by default. */
export const SUB_PERMISSIONS = ["start", "stop", "restart", "console", "files", "plugins", "mods", "settings", "properties", "backup"] as const;
export type SubPermission = (typeof SUB_PERMISSIONS)[number];
/** "view": any member. "manage": owner or staff. A list: a sub-user needs ANY one of them. */
export type Rule = "view" | "manage" | readonly SubPermission[];

export const isStaffUser = (user: any): boolean => user?.role === "admin" || user?.role === "owner";

export interface ServerAccess { staff: boolean; isOwner: boolean; isSub: boolean; permissions: SubPermission[] }

export function serverAccess(user: any, server: any): ServerAccess | null {
  if (!user?.id || !server) return null;
  const staff = isStaffUser(user);
  const isOwner = server.owner === user.id;
  const sub = Array.isArray(server.subUsers) ? server.subUsers.find((s: any) => s?.userId === user.id) : undefined;
  if (!staff && !isOwner && !sub) return null;
  // Missing or malformed permissions grant nothing beyond "view".
  const permissions = Array.isArray(sub?.permissions) ? SUB_PERMISSIONS.filter((p) => sub.permissions.includes(p)) : [];
  return { staff, isOwner, isSub: !!sub, permissions };
}

export function allows(access: ServerAccess | null, rule: Rule): boolean {
  if (!access) return false;
  if (access.staff || access.isOwner || rule === "view") return true;
  if (rule === "manage") return false;
  return rule.some((p) => access.permissions.includes(p));
}

const PROPERTIES_FILE = "server.properties";

const RULES: Array<[method: string, path: RegExp, rule: Rule]> = [
  ["GET", /^$/, "view"],
  ["GET", /^\/(stats|activity|install-logs|addons|resources|worlds|worlds\/gamerules)$/, "view"],
  ["GET", /^\/modpacks\/(search|install-log|[^/]+\/versions)$/, "view"],
  ["POST", /^\/start$/, ["start"]],
  ["POST", /^\/stop$/, ["stop"]],
  ["POST", /^\/restart$/, ["restart"]],
  ["POST", /^\/command$/, ["console"]],
  ["GET", /^\/files(\/download)?$/, ["files"]],
  ["POST", /^\/files\/(upload|upload-chunk|upload-complete|rename|save|create|mkdir|unzip|zip)$/, ["files"]],
  ["DELETE", /^\/files$/, ["files"]],
  ["POST", /^\/worlds\/(upload|install-curseforge)$/, ["files"]],
  ["DELETE", /^\/worlds$/, ["files"]],
  ["GET", /^\/worlds\/download$/, ["files", "backup"]],
  ["PUT", /^\/worlds\/(active|gamerules)$/, ["settings"]],
  ["GET", /^\/startup$/, ["settings"]],
  ["POST", /^\/(addons\/upload|resources\/(upload|git|framework)|modpacks\/install|mods\/install)$/, ["mods"]],
  ["PUT", /^\/resources\/toggle$/, ["mods"]],
  ["DELETE", /^\/(addons|resources)$/, ["mods"]],
  ["POST", /^\/(plugins\/install|install-resource)$/, ["plugins"]],
  ["GET", /^\/backups(\/[^/]+)?$/, ["backup"]],
  ["POST", /^\/backups$/, ["backup"]],
  ["DELETE", /^\/backups\/[^/]+$/, ["backup"]],
];

/** `subPath` is the part after /api/servers/:id. Matching mirrors Express (case-insensitive, optional slash). */
export function ruleFor(method: string, subPath: string, input: { query?: any; body?: any } = {}): Rule {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const p = subPath.toLowerCase().replace(/\/+$/, "");
  // "properties" opens exactly one file, compared against the same field the controller uses.
  if ((verb === "GET" && p === "/files" && input.query?.path === PROPERTIES_FILE) ||
      (verb === "POST" && p === "/files/save" && input.body?.filePath === PROPERTIES_FILE)) return ["properties", "files"];
  return RULES.find(([m, re]) => m === verb && re.test(p))?.[2] ?? "manage";
}

/** What a sub-user may see of the server record. */
export function visibleServer(server: any, access: ServerAccess): any {
  if (access.staff || access.isOwner) return server;
  const { subUsers: _subUsers, ...rest } = server;
  if (!access.permissions.includes("settings")) {
    for (const key of ["env", "environment", "variables", "startupVariables", "startupCommand"]) delete rest[key];
  }
  return { ...rest, access: { permissions: access.permissions } };
}
