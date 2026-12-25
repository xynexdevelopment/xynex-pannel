# Batch 4 report - authentication hardening

## Summary
Server-side work for recovery codes, admin 2FA policy, sessions, password reset, OAuth linking, API keys,
Socket.IO and permission-reconcile races is in place. **This does not make the panel production-ready.**
Current status of every finding: `PRODUCTION_SECURITY_AUDIT.md`.

## Vulnerabilities fixed
1. Google sign-in bypassed 2FA.
2. Logout / revocation did not apply to Socket.IO.
3. An admin API key (or stolen session) could link a Google account to the admin and take it over.
4. Concurrent writes could undo a session revocation; a deleted API key could reappear.
5. Google sign-in created accounts while registration was disabled.
6. Permission walk could be redirected by swapping a file for a symlink between check and chmod.

## Behaviour changes (check before deploying)
* API keys can no longer do account actions, create/delete users, set passwords, end sessions, save panel settings or connect Cloudflare.
* Linking Google now needs `password` (and `code` with 2FA). One existing test was updated to send it; its assertions are unchanged and one was added.
* Enabling/disabling 2FA ends other sessions and returns a new `token` that API clients must use.
* Wrong password/code on reauthentication returns 403 (was 401, which signed the browser out).
* Existing 2FA users have no recovery codes until they generate them in Settings.

## Emergency recovery (on the panel host)
    npm run security:recover -- disable-admin-2fa-policy
    npm run security:recover -- reset-2fa <username>
    npm run security:recover -- reset-code <username>

## Using the reset flow
There is no button for admins yet: `POST /api/auth/users/:id/reset-code` (session token) or the CLI above.
The user enters the code at `/reset-password`.

## Race conditions addressed
Overlapping walks after the second timer, lost requests, first pass postponed forever, no retry,
timers left at shutdown, deleted folders, files changing mid-walk.

## Dependencies
`proxy-addr` added (already installed through Express). `package-lock.json` updated; **`bun.lock` not updated**.

## Tests
* Before: 263 passed. After: **292 passed, 0 failed** (26 files), as root.
* Added: `tests/accountSecurity.test.ts`, `tests/socketSecurity.test.ts` (boots the real server), race tests in `tests/serverPermissions.test.ts`.
* Permission suite also run as `nobody`: 22 passed, 1 root-only test skipped.
* `tsc` clean, `vite build` OK. ESLint: 34 errors / 81 warnings, the same error count as the uploaded code
  (the batch 3 note saying "0 errors" was not accurate for this upload).
* Not run: browser UI, Docker, real Google/Discord sign-in (Google uses a test signing key), VPS, `npm run test:e2e`.

## Next recommended batch
Enforce sub-user permissions (HTTP and sockets), then live Docker/VPS tests.
