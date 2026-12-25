# XyneX Panel - production upgrade progress

Continuing the earlier batches (see PRODUCTION_AUDIT.md sections 1-7). This file tracks the 15-phase brief.

## State of the uploaded codebase
JSON files in `.data/` (not SQLite), bash-heartbeat "nodes", no job queue. 263 tests, tsc clean, eslint 0 errors, build OK.

## Done (verified by tests/commands)
* Phase 2 filesystem: `chmod 777` removed everywhere (docker.ts x2, nativeEngine.ts), secure ownership/permission model, symlink/hardlink-safe, containers run as dedicated uid. (batch 3)
* Earlier batches: mount validation, container hardening flags, backup integrity/restore recovery points, per-server operation lock, secrets at rest, hosting-mode policy, node offline detection, monitoring + Discord alerts, load-test + docker-smoke scripts.

## Not done
| Phase | Remaining |
|---|---|
| 2 Auth | Login history page, suspicious-login detection, email password reset, sub-user permission enforcement |
| 2 Docker | Verified on a real daemon; seccomp/AppArmor profile; network isolation/egress rules; per-server uid |
| 3 Storage | JSON -> SQLite with `xynex migrate`, backup/verify/rollback (design note: `services/db.ts` exposes only readJSON/writeJSON/updateJSON, so a store can be swapped behind it, but multi-file transactions need call-site work) |
| 4 Jobs | Persistent job table, retries, cancellation, restart recovery (today: in-process lock + startup recovery of interrupted installs only) |
| 5 Resources | Disk quota enforcement (XFS project quotas), real disk measurement, network limits |
| 6 Lifecycle | Crash detection, restart policy, reconciliation after Docker/VPS restart |
| 7 Backups | Scheduled backups, restore progress, interrupted-restore recovery test |
| 8 Installer/updater | Audit install.sh/update.sh (root handling, PM2 scope, `npm ci`), update with automatic rollback |
| 9 Nodes | Real agent (today's daemon only sends heartbeats) |
| 10-13 | Socket.IO event audit, structured/rotated logs + readiness endpoint, performance pass, frontend pass |
| 14 | Live Docker tests, E2E on a clean VPS, tests for IDOR/API-key/2FA/concurrency |

## Files changed in batch 3
`src/server/utils/serverPermissions.ts` (new), `src/server/services/docker.ts`, `src/server/services/nativeEngine.ts`, `src/server/services/sftp.ts`, `src/server/routes/servers.ts`, `tests/serverPermissions.test.ts` (new), `.env.example`, `PRODUCTION_AUDIT.md`, this file.

## Test results (batch 3)
tsc 0 errors; eslint 0 errors / 81 warnings (pre-existing); vitest 24 files / 263 tests pass; `npm run build` OK.

## Next step
Run `npm run smoke:docker` on a real VPS, then start the Auth phase (recovery codes, password-change invalidation) or the SQLite migration - say which first.


## Batch 4 (authentication hardening)
Completed: tasks 1-12 of the batch brief to the extent listed in `BATCH4_REPORT.md`; open items in `PRODUCTION_SECURITY_AUDIT.md`.

Files added: `services/{sessions,recoveryCodes,twoFactorPolicy,passwordReset,securityAudit,socketAuth,users}.ts`, `controllers/accountSecurity.ts`,
`scripts/security-recover.ts`, `components/{SecurityPanel,TwoFactorNotice}.tsx`, `pages/ResetPassword.tsx`, two test files.
Files modified: `server.ts`, auth controller/middleware/routes, system, api-keys, servers, discord-bot routes, `discordBotRunner.ts`,
`serverPermissions.ts`, login/settings/admin/layout UI, `AuthContext`, `package.json`, `package-lock.json`, two existing tests, audit docs.

Tests: 292 passed, 0 failed; tsc clean; build OK; eslint 34 errors (same count as before this batch) / 81 warnings.
Unverified: browser UI, Docker, VPS, real OAuth providers.
Blockers: sub-user permissions not enforced; Docker/VPS untested.


## Batch 5 (authorization and isolation)
Done: sub-user RBAC, membership write protection, 2FA enrolment reauthentication, socket join race, lint errors.
Tests: 302 passed; lint 0 errors / 81 warnings; build OK; e2e 43/43. Details: `BATCH5_REPORT.md`.
Unverified: browser UI, Docker, VPS, real OAuth. Next: click through the UI with a sub-user account, then Docker/VPS tests.
