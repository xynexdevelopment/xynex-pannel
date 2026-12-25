# Batch 5 report - authorization and multi-tenant isolation

**The panel is still not proven production-ready: Docker, a VPS and the browser UI were not tested.**

## Vulnerabilities fixed
1. High: sub-user permissions were stored but not enforced.
2. High: a handler writing a stale copy of servers.json could restore a removed sub-user or previous owner.
3. A stolen session could enrol its own authenticator.
4. joinServer could complete after access had been removed (check/join gap).
5. Schedule updates accepted any action string.

## New controls
* `services/authorization.ts`: one deny-by-default rule table for HTTP, the same membership check for sockets.
* `services/membership.ts`: the only path that changes owner or sub-users.
* 2FA setup requires the password (Google-only accounts: a sign-in under 10 minutes old); the pending secret is bound to that session for 10 minutes.
* Audit events: `authz.denied`, `server.subuser.saved`, `server.subuser.removed`.

## Permissions
| Permission | Allows |
|---|---|
| (none) | server page, stats, activity, console output, install log, lists of worlds/addons/resources/modpacks |
| start / stop / restart | that power action |
| console | send commands (NEW) |
| files | file manager, world upload/delete/download |
| properties | read and save server.properties only |
| plugins | plugin install, install-resource |
| mods | mods, modpacks, addons, FiveM resources |
| settings | game rules, active world, view startup |
| backup | list, create, download, delete backups; download worlds |

Owner/staff only: everything else, including restore, verify, reinstall, version, startup edits, schedules, databases, SFTP, sub-users, RCON, players, network, EULA.
`files` is powerful: it can read any file in that server's folder. Grant it only to trusted people.

## Breaking changes (check before deploying)
* Existing sub-users are limited to their ticked permissions. **None of them can send console commands until you tick the new "console" permission.**
* Sub-users now see shared servers in their server list.
* `POST /api/auth/2fa/setup` needs `{ "password": "..." }`. A setup in progress during the upgrade must be restarted.
* Saving a sub-user with an unknown permission or user returns 400/404.
* `writeJSON("servers.json")` keeps owner and subUsers of existing servers; use `updateMembership`.

## Files
Added: `src/server/services/{authorization,membership}.ts`, `tests/authorization.test.ts`.
Changed: `server.ts`, `services/db.ts`, `routes/servers.ts`, `controllers/{servers,auth,schedules}.ts`, `SettingsPage.tsx`, `SubUsersManager.tsx`, `eslint.config.js`, `scripts/e2e-smoke.mjs`, `tests/accountSecurity.test.ts` (one call now sends the password; assertion unchanged), audit docs.

## Test results (run in a Linux sandbox)
* `npm run lint`: tsc clean, ESLint 0 errors, 81 warnings (was 34 errors, all missing Node globals for discord-bot).
* `npm run test`: 302 passed, 0 failed (27 files; 292 before).
* `npm run build`: OK.
* `npm run test:e2e`: 43/43 passed.
* Not run: browser UI, Docker, VPS, real Google/Discord sign-in.

## Remaining
See `PRODUCTION_SECURITY_AUDIT.md`. Not every endpoint and permission pair has its own test.
The UI does not yet hide tabs or buttons a sub-user cannot use; the server refuses them.

## Deploy
1. `npm run backup`, and keep a copy of the current release.
2. Deploy the code, `npm ci && npm run build`, restart. No data migration.
3. Review each server's sub-users and tick `console` where wanted.

## Rollback
Restore the previous release, rebuild and restart. The data stays readable, but sub-user permissions stop being enforced again, and the 2FA fix is lost.
