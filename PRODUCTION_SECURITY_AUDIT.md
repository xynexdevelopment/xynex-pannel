# XyneX Panel - security status (as of batch 5)

Single source of truth. `PRODUCTION_AUDIT.md` and `SECURITY_AUDIT.md` are history.
"Verified" means an automated test run in a Linux sandbox. **The panel is not production-ready.**

## Fixed and verified (automated tests)
| Area | Finding -> current behaviour |
|---|---|
| Auth | Google sign-in skipped 2FA -> same second-factor step as password login (shares `completeLogin`; the 2FA step is tested with password login) |
| Sockets | Logged-out / revoked tokens could connect and live sockets were never cut -> same checks as HTTP, immediate disconnect, per-event recheck |
| OAuth linking | A session or admin API key alone could link a Google account (account takeover) -> session only + password (+ 2FA) |
| API keys | Could manage the creator's account and other users -> blocked; delete could be undone by the last-used write; bad expiry meant "never" |
| Races | users.json writers could restore an old passwordVersion -> all go through one serialised update; TOTP / recovery / reset codes are single-use under concurrency |
| Recovery codes | 10 codes, hashed, single use, throttled, regeneration needs reauthentication |
| Admin 2FA | Optional policy with grace period; applies to existing sessions, API keys; owner-only if an owner exists; CLI recovery |
| Sessions | List, revoke one / others / all; password change and 2FA changes end sessions |
| Password reset | Admin/CLI one-time code (30 min, hashed, single use), does not bypass 2FA |
| Permissions | chmod 777 removed (batch 3); dirs 750, files 640, executables 750; hard links skipped; symlinks never followed; changes made through file descriptors; one walk per folder; debounce keeps requests, retries, flushes on shutdown |

| Sub-users (batch 5) | Permissions not enforced -> central deny-by-default rules; stale writes cannot undo removal |
| 2FA enrolment (batch 5) | Session alone was enough -> password (or fresh sign-in) and same session |

## Fixed but not independently tested
* Google sign-in now respects "registration disabled" (first user still allowed).
* `POST /auth/google/unlink`, the socket IP-ban check, the 15 s socket sweep.
* `/bot-config` refuses read-only keys; per-key limit of 600 requests/minute.
* All new UI (Security panel, recovery-code login, reset page, 2FA notice): type-checked and built, **never clicked in a browser**.

## Not fixed
* API key scopes are only `*` / `write` / `read`; no per-server scopes. Full admin keys still reach other admin routes (nodes, mounts, eggs, bans).
* Google ID tokens: no nonce or replay protection on the server beyond signature, issuer, audience and expiry (the popup flow is handled by the Firebase SDK).
* Discord connect `state` is not single-use or bound to the browser.
* No email password reset (no mail transport).

## Requires real VPS testing
* Reverse proxy / Cloudflare: client IPs for sessions, rate limits and socket bans (`TRUST_PROXY`).
* Permission ownership changes on a real server folder while a game server is writing; SFTP.

## Requires Docker testing
* `User: uid:gid` on real images (from batch 3; still never run against a daemon).

## Known limitations
* Single process only: sessions, revocations, throttles and file locks are in process memory / local files.
* The admin 2FA policy does not cover SFTP (separate per-server passwords).
* When the policy is enforced, API keys (including the Discord bot's) of a non-compliant admin stop working.
* The captcha sends its own answer to the client; it only slows naive scripts.
* Mid-walk parent-directory protection uses `/proc/self/fd` (Linux only). One shared uid for all servers.
* Other JSON files (e.g. servers.json) still have read-then-write races.
* Any signed-in user can list all user ids and usernames (`GET /api/auth/users`; the sub-user picker shows them too).
* `node_status_changed` (node id and status) and settings/update notices are broadcast to every signed-in socket.
* Read-only API keys can still download files and backups and read database passwords their creator can see.
* API keys survive their creator's password change; delete them separately.
* Most non-membership writes to servers.json are still read-then-write and can lose each other's changes (status, settings).
* `GET /api/servers/:id/playit` writes an IP alias on a GET (staff only).
