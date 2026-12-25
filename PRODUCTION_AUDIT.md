# XyneX Panel - Production readiness audit

> **Historical record.** The current, source-checked status of every finding is in `PRODUCTION_SECURITY_AUDIT.md`. Where the two differ, that file wins.

Status: **Batch 1 of a multi-batch effort.** This document says what exists, what was verified, what was
changed in this batch, and - just as important - what is **not** done yet. Nothing below is marked done
unless a test or a command run proves it (see "Verification").

> Scope note: the task brief was cut off in the middle of "Phase 10 - Logging & audit". Phases 0-9 were
> received in full; whatever Phase 10 and later asked for was not available and has not been addressed.

## 1. Project inventory (Phase 0)

| Area | What it is |
|---|---|
| Stack | TypeScript, Node 22. Express 4 API + socket.io, React 19 / Vite 6 frontend (served by Express in production), pm2 (`ecosystem.config.cjs`). |
| Entry points | `server.ts` (panel), `scripts/*` (createuser, backup-data, restore-data, e2e-smoke), `install.sh` / `update.sh` / `autostart.sh` / `healthcheck.sh`. |
| Storage | **JSON files in `.data/`** (`users.json`, `servers.json`, `allocations.json`, ...). Atomic writes (temp + rename, 0600), per-file write queue, `updateJSON` read-modify-write helper. There is no SQL database and therefore no migration system. MySQL is only used to provision per-server customer databases. |
| Auth | bcrypt (cost 12), JWT sessions with per-token revocation, TOTP 2FA (replay-protected), per-account + per-IP throttling, API keys with enforced scopes, Google login with server-side Firebase ID-token verification. |
| Execution engines | `docker.ts` (Docker/Podman via dockerode), `nativeEngine.ts` (plain host processes, used automatically when no container socket exists), "sandbox" demo mode. |
| Nodes | Node records, allocations, and a daemon heartbeat endpoint (`lastHeartbeat`). Staleness is computed client-side. |
| Background work | `scheduler.ts` (auto-suspend), `taskScheduler.ts` (Pterodactyl-style schedules), SFTP server (jailed), Discord bot runner. Long operations (install, backup, restore, version change) run inside the request/process - there is no job queue. |
| Tests | Vitest, 17 files / 171 tests (63 added in this batch). |
| Docs | `README.md`, `SECURITY_AUDIT.md` (rounds 1-4), `docs/TARGETED_FIXES.md`. |

## 2. Security mechanisms that already existed (verified in code, not re-done)

Command-injection fixes (`execFile`), `safeZip` extraction, SSRF guard, helmet + CSP, CORS allow-list, trusted-proxy
aware client IP, atomic JSON writes, Google-login bypass fix, per-account lockout, TOTP replay protection, API-key
scope enforcement, path-traversal helpers (`isInside`, `safeResolve`, `serverRoot`), SFTP jail + throttling,
graceful shutdown, `npm run backup` / `restore` for the JSON data. Details: `SECURITY_AUDIT.md`.

## 3. Findings fixed in this batch

| # | Sev. | Finding | Fix | Proof |
|---|---|---|---|---|
| F1 | **High** | **Admin "mounts" had no validation.** `sourcePath` could be `/`, `/etc`, the Docker socket or the panel's own `.data` (users, JWT secret) and a mount applies to *every* server by default. The bind string `src:target:ro` was also built by concatenation, so a `:` in a path injected options. | `validateMountPaths` (blocks system dirs, sockets, the panel data dir and anything containing the install folder, resolves symlinks, rejects `: , NUL` and control chars, reserved container targets, optional `MOUNT_ALLOWED_ROOTS`). Checked when a mount is created **and again when a container is built** - old entries that violate the rules are skipped with a warning, never deleted. | `tests/containerSecurity.test.ts` (30 tests incl. symlink escape + injection) |
| F2 | Med-High | Customer containers had no capability drop, no `no-new-privileges`, no PID limit, no ulimits. | `runtimeHardening()` merged into all 3 runtime container creations; lighter `installerHardening()` for install containers. Defaults chosen so itzg / Pterodactyl images keep working (see 5). | unit tests on the generated options (not run against a live daemon - see 6) |
| F3 | Medium | With no Docker socket the panel **silently** switched to running customer servers as unisolated host processes. | Startup now logs a loud warning naming the risk; `ALLOW_NATIVE_ENGINE=false` refuses native mode. **Default stays "allowed"** so existing installs don't break. | startup log (`describeEngine`) |
| F4 | **High** | *Introduced earlier in this same session:* the new "Restore backup" endpoint had no recovery point, no archive verification, no API-level confirmation and no rollback. | Reworked: explicit `confirm: true` required by the API; archive verified first (checksum + structure); automatic **recovery point** of current data; disk-space check; automatic **rollback** if extraction fails; restore refused while server runs. | `tests/backups.test.ts` (tamper, traversal, mid-extract failure + rollback, no-disk-room; mutation-checked) |
| F5 | Medium | Backups: a crash left a corrupt `.zip` that was listed as a valid backup; no checksums, no size limit, no disk check, no retention. | Write to `.partial` -> verify -> rename; SHA-256 sidecar; `MAX_BACKUP_BYTES`; free-space reserve; `BACKUP_RETENTION_COUNT`; **Verify** button/endpoint (checksum + structure + CRC of every file, nothing written to disk); stale `.partial` cleanup. | `tests/backups.test.ts` |
| F6 | Medium | Nothing stopped conflicting operations (restore vs start vs delete vs backup vs version change). | In-process per-server operation lock with TTL (stale-lock takeover) + router middleware that answers `409` to state-changing requests while restore / reinstall / version-change / delete runs (stop/terminate stay allowed). | `tests/serverLocks.test.ts` |
| F7 | Medium | After a panel restart a server mid-install stayed `installing` **forever** (and the new installing popup would have trapped the user). | `recoverInterruptedOperations()` at startup marks it `install_failed` (Reinstall available) and deletes partial backup files. | `tests/backups.test.ts` |
| F8 | Medium | Version change with "wipe data" deleted the whole server folder with no safety net. | A recovery point is taken first; if it can't be made, nothing is wiped. | covered by shared recovery-point tests; endpoint path not integration-tested |

## 4. Not done yet (honest list)

**Authentication (Phase 1)** - *not implemented or not verified:* 2FA **recovery codes** do not exist; session
invalidation after password change, admin-enforced 2FA, the password-reset flow and OAuth account-linking were **not
reviewed**. (API keys *do* have hashing, scopes, expiry and revocation. Secrets: see section 7 - an earlier version of
this document wrongly said the Discord bot token and 2FA seeds were plaintext; they were already sealed.)
**Isolation (Phase 2):** server folder `chmod 777` was removed in batch 3 (section 8); **disk limits are not
enforced by the infrastructure** (Docker needs XFS project quotas; today it is only stored/displayed); no network
egress restrictions; native engine has no resource limits at all.
**Data (Phase 3):** JSON files are not a database: multi-file updates (servers + allocations) are not transactional,
there are no migrations/indexes/foreign keys. Moving to SQLite is the right fix but is a project of its own with a
data migration - deliberately **not** attempted in a hardening batch.
**Backups (Phase 4):** scheduled automatic backups (the service layer is ready: `createBackupArchive` +
`applyRetention`, it only needs a schedule-task action), backup encryption, restore progress, failure notifications.
Verification does **not** do a full test-restore into a temp directory; it streams every file through the
decompressor and checks CRC instead (cheaper, no disk use).
**Reliability / jobs / nodes / monitoring (Phases 5-9):** crash detection with bounded restart policy, job progress and
cancellation, a real queue, node maintenance/draining/capacity, offline-node status handling, a monitoring dashboard
and alerting. Only `/api/health` exists. The new operation lock is **in-process only** and does not cover
server-creation installs or socket.io console commands.
**Dependencies:** `npm audit` reports 3 *moderate* findings (`minimatch` ReDoS via archiver -> readdir-glob). The only
offered fix downgrades archiver to 7.x (breaking). The vulnerable pattern matching is fed constant patterns here, but
that was assessed by reading the code, not tested. High/critical: 0.

## 5. Compatibility notes

* No endpoint, page or feature was removed. New API: `POST /api/servers/:id/backups/:file/verify`. **Changed:**
  `POST .../restore` now requires `{ "confirm": true }` (the shipped UI sends it).
* Hardening is on by default. If an unusual image misbehaves: `CONTAINER_HARDENING=off` restores the old behaviour.
  `DAC_OVERRIDE`, `FOWNER` and `NET_BIND_SERVICE` are **kept** by default because standard images chown their data folder
  and drop from root; opt in to dropping them with `CONTAINER_CAP_DROP_STRICT=true`.
* `PidsLimit` 1024 and `nofile` 65536 are generous but new. Raise via `CONTAINER_PIDS_LIMIT` / `CONTAINER_NOFILE_LIMIT`.
  Existing containers pick the new options up the next time they are (re)created.
* Existing `mounts.json` entries that break the new rules are skipped (warning in the log), not removed.
* A restore now needs free disk space for a recovery point (`MIN_FREE_DISK_BYTES`, default 1 GiB reserve).

## 6. Verification (what was actually run, after batch 2)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | exit 0 |
| `npx eslint src server.ts scripts tests` | 0 errors, 81 warnings (style/`exhaustive-deps`, none new in logic) |
| `npx vitest run` | 23 files, **245 tests passed** |
| `vite build`, server bundle (esbuild) | both succeed |
| Live boot of the real panel (temp dir, seeded legacy plaintext) | secrets migrated, heartbeat/monitoring/masking/rate limiting checked, load tests run (section 7) |
| Mutation check (batch 1) | removing the mount-injection check, the recovery point, or the rollback each made tests fail |
| `npm audit --omit=dev` | 0 high/critical, 3 moderate (archiver -> readdir-glob -> minimatch; the only fix is a breaking downgrade) |

**Not verified:** no real Docker/Podman daemon was available (container options are tested as objects; `smoke:docker`
exists for you to run), no production-scale data, no long soak test, no real webhook delivery, no public-mode deployment.

## 7. Batch 2 - secrets, hosting policy, monitoring, load testing

### Correction
Batch 1 of this document claimed secrets such as the Discord bot token were stored in plaintext. That was written
without checking and was **wrong**: 2FA seeds and the Discord bot token were already AES-256-GCM sealed (`sealSecret` /
`openSecret`). What really was plaintext: six third-party credentials in `settings.json`, per-server database passwords
(`databases.json`), node daemon tokens (`nodes.json`) and the MySQL root password (`mysql-root.json`).

### What changed
| # | Area | Change | Verified how |
|---|---|---|---|
| F9 | Secrets | The same sealing mechanism now covers the fields above, **transparently inside `db.ts`** (no controller changed). Legacy plaintext still reads and is sealed by a verified startup migration (a file that fails verification is put back; no plaintext copy is left on disk). A value that cannot be decrypted is passed through untouched, never blanked. Optional `PANEL_SECRET_KEY` (env, outside `.data`); values sealed with the old key file stay readable. | `tests/secretsAtRest.test.ts`; **live boot** with seeded legacy plaintext: all three files became ciphertext, `secret.key` is 0600, node heartbeat still authenticates with the original token, wrong token rejected, rewrite after heartbeat stayed encrypted |
| F10 | Secrets in API | Settings endpoints return a mask for every secret that is set; saving the mask back leaves the stored value alone. | live: `GET integrations/cloudflare` masked; `PUT` with the mask kept the sealed value; a new value was stored sealed and read back masked |
| F11 | Native engine | `HOSTING_MODE=public`: native engine is forced off; with no container runtime the panel **refuses to create/start servers** instead of simulating or falling back. In private mode native still works (loud warning) but only admins may own native servers (`NATIVE_ALLOW_USER_SERVERS=true` to relax). | `tests/hostingPolicy.test.ts`; startup warning seen on a live boot (private mode). Public mode not exercised on a live public deployment |
| F12 | Nodes | **Bug fixed:** a node was marked `connected` by the first heartbeat and *never* marked offline again, so a dead node kept receiving servers. A 30 s monitor now flips status both ways (`NODE_OFFLINE_AFTER_SECONDS`, default 120). | `tests/monitoring*.test.ts`; live heartbeat -> `online` in the report |
| F13 | Monitoring | Heartbeat accepts optional, validated metrics (CPU/RAM/disk/load); new nodes get a `heartbeat.sh` that sends them, old daemons keep working (no metrics). Alert rules for panel + node CPU/RAM/disk and node offline, with confirm/clear cycles, reminders and one "resolved" message, sent to the Discord webhook. Admin API `GET /api/system/monitoring`. | unit + integration tests (webhook mocked); live: old-style heartbeat accepted, metrics stored, report correct |
| F14 | Docker testing | `npm run smoke:docker` - runs on the real host and checks, against a live daemon, that the hardening / limits / port bindings / mount rules the panel sends are really enforced (optionally boots itzg Minecraft). | helpers unit-tested; with no Docker it exits 2 with a clear message. **It has NOT been run against a real daemon - that is yours to run** |
| F15 | Load testing | `npm run load-test` (no dependencies): health / authenticated API / brute-force scenarios, a parallel responsiveness probe, optional RSS tracking, guard against non-local targets. | run live, see below |

### Measured (sandbox: 1 vCPU shared with the load generator, `tsx` dev run, tiny data set - **not** production numbers)
| Scenario | Result |
|---|---|
| `GET /api/health`, 50 connections, spoofed client IPs, 15 s | ~1,500 req/s, p50 27 ms, p99 87 ms, 0 errors |
| Authenticated `GET /api/servers` (empty list), 50 connections, 12 s x3 | 1.1-1.3k req/s, p99 98-118 ms, 0 errors |
| Same flood from ONE client IP | 291 answered, then 429 for the rest; the health probe stayed responsive (p99 52 ms) |
| 30+ wrong-password logins from a fresh IP | throttled after **7** attempts (limit 8 per 15 min) |
| Process memory over the three rounds | 300 -> 381 -> 296 MB: no runaway growth. 36 s is **too short to rule out a slow leak** |

Two mistakes were found and fixed in the load-test script itself while verifying it: the first "abuse" run reported PASS
only because the client was already throttled by an earlier run, and the first RSS figure came from the `tsx` launcher
instead of the node process. The script now reports an already-throttled client as inconclusive (FAIL).
The empty server list is the cheap case; with hundreds of servers every request re-reads and parses `servers.json`, which
was **not** tested.

### Facts about the architecture worth knowing
* The remote "node daemon" installed by `install.sh` is a **bash heartbeat loop**. It runs nothing: servers are always
  created and executed by the panel host's Docker/native engine. Phase 7 items such as node agent authentication, command
  queues and server migration between nodes therefore do not apply yet - they would first need a real agent.
* The panel rate-limits per client IP, so a single machine cannot measure capacity (hence `--spoof-ip`, which works only
  against a test instance because the default `TRUST_PROXY=loopback` trusts a proxy on the same host).

### Still open after batch 2
* **JSON storage -> transactional database**, and a **persistent job queue** (scheduled backups depend on it). Not started:
  both rewrite the data layer every feature uses, and the right design depends on which codebase is the real one (project
  notes mention an earlier SQLite migration, but the uploaded project is JSON-based).
* **Host permissions:** server folder `chmod 777` was removed in batch 3 (section 8); per-server UIDs still need real Docker testing. Disk quotas
  are still not enforced by the infrastructure.
* **Run `npm run smoke:docker` on the VPS** (and once with `-- --minecraft`) before trusting the container hardening.
* Monitoring has an API and Discord alerts but **no dashboard UI**; alert delivery to a real webhook was only tested with
  a mocked fetch. No server-crash alerts. No key-rotation tool for `PANEL_SECRET_KEY`. Backups made before the secrets
  migration (`npm run backup`) still contain the old plaintext values - delete them once the migration is confirmed.
* By default the encryption key still lives in `.data/secret.key`, next to the data it protects: that stops leaked JSON /
  support dumps, not an attacker who can read the whole `.data` folder. Set `PANEL_SECRET_KEY` outside `.data` for that.

## 8. Batch 3 - server folder permissions (chmod 777 removed)

| # | Sev. | Finding | Fix | Proof |
|---|---|---|---|---|
| F16 | **High** | Every server folder was made `chmod -R 777` (before start, after install, and in the native engine): any local user or any container that could see the path could read and modify every customer's files. | New `utils/serverPermissions.ts`: one dedicated run-as uid:gid (default 988, `SERVER_RUN_UID/GID`; a non-root panel uses its own ids), dirs 750, files 640, executables 750, setuid/setgid stripped. Walk uses lstat/lchown only (symlinks never followed or chmod'ed), skips hard-linked files, refuses `/`, relative and symlinked roots. Customer runtime containers now start with `User: uid:gid`. Legacy 777 folders are repaired on the next start. | `tests/serverPermissions.test.ts` (18 tests, real filesystem, incl. root-only chown test); mutation check: following symlinks makes a test fail |
| F17 | Medium | Files the panel itself writes into a server folder (uploads, edits, extraction, SFTP, mod downloads) would now be owned by the panel user. | Debounced, symlink-safe re-own after every mutating `/api/servers/:id/*` request and SFTP write/mkdir/rename, with a second later pass for background jobs. | unit tests of the debounce/serialisation; **not** exercised through live HTTP uploads |

### Not verified in batch 3 (read this before deploying)
* **No live Docker/Podman daemon was available.** `User: uid:gid` on customer containers is unit-checked only. Images that insist on running as root
  or that write outside their volume as another user may misbehave; run `npm run smoke:docker -- --minecraft` and start one server of each egg type.
  Escape hatch without 777: `SERVER_RUN_UID=0`.
* One shared uid for all servers: separation between customers still rests on container isolation, not on per-server uids.
* The reconcile after panel writes is eventual (3 s, then 45 s), not instant; a file written by the panel may be unwritable for the container for that window.
* Servers whose files are owned by an id the panel cannot chown (non-root panel with root-owned legacy files) are reported in the log and may fail to start.
* Mounts defined by admins are never re-owned (only the server folder is).
