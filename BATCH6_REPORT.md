# Batch 6 report

**Not production-ready. No real Docker daemon, VPS or quota filesystem was used.**

## Changes
- Install containers: RAM/CPU caps; timeout (INSTALL_TIMEOUT_MINUTES, default 30). Only that container is force-removed; bind-mounted data is not deleted.
- Disk quotas: kernel project quotas, OFF by default. Applied before create/install, on start/restart and on resource change. If enabled and they cannot be applied, the operation is refused.
- Audit: 0 known findings (npm audit). Overrides: readdir-glob>minimatch ^11, pm2>semver ^7.8.6. bun.lock regenerated from package-lock.json.

## Enabling quotas
1. Server data (.data/servers) on XFS (recommended) or ext4 (project,quota features), mounted with `prjquota`.
2. Panel runs as root, with `xfs_quota`, or `chattr` + `setquota`.
3. Set DISK_QUOTA_MODE=xfs|ext4 and DISK_QUOTA_MOUNT=<mount point>. Disk limit is in GB; 0 = unlimited.

## Verify on your VPS before relying on it
In a test server: `dd if=/dev/zero of=fill bs=1M count=<over limit>` must fail with "quota exceeded" or "no space". Repeat through SFTP, file upload and after a restore.

## Known limits
- **A customer container can probably escape quotas without Docker userns-remap**: a file owner in the host user namespace may change a file's project ID. Enable userns-remap (check file ownership still works) and test.
- ext4: writes by the root panel (uploads, restores) can exceed the limit. XFS is preferred.
- Running servers are not covered until restarted. Restored folders are re-tagged at next start.
- Docker's own restart policy can restart a container without re-applying.
- Container writable layer and backups are not counted.
- Image pull has no timeout; install containers orphaned by a panel crash are not swept.
- Quota errors during server creation may only appear in logs.

## Test results
tsc clean; ESLint 0 errors, 81 warnings; vitest 309/309; build OK; e2e 43/43.
tests/installQuota.test.ts and installerLimits.test.ts are MOCKED / config-only: they prove command construction and cleanup logic, not enforcement. Mounting a quota filesystem failed in the sandbox.
Failure recovery covered: failed container start, quota tool failure then retry. Not covered: panel crash mid-install.

## Not started
Persistent job queue (waits for Docker/VPS verification), node agent, multi-node.
