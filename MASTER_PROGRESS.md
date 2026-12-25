# MASTER PROGRESS (Batch 6, checkpoint 2)

Details: BATCH6_REPORT.md.

## Done (code + mocked/local tests)
Installer limits and timeout, project-quota support, 0 audit findings, bun.lock synced.

## Results
tsc clean; ESLint 0 errors (81 warnings); vitest 309/309; build OK; e2e 43/43.

## Pending verification (blocks the job queue)
Real Docker install timeout; real XFS/ext4 quota enforcement; userns-remap escape test; VPS deploy.

## Remaining risks
Quota escape via project ID change without userns-remap; see report "Known limits".

## Then
Persistent job queue, node agent, multi-node. Audit documents from the master brief are still unwritten.

## Migration / deployment
No data migration (new .data/quota-projects.json appears only with quotas on). Not deployed.

## Batch 7 (checkpoint 1)
Done: image pull timeout; startup sweep of orphaned install containers (mocked tests only; assumes one panel process per folder).
Next: real Docker/VPS checks from Batch 6, then the persistent job queue.

## Batch 7 (checkpoint 2)
Done: automatic daily panel-data backup with retention (same disk only; not game files).

## Batch 8
Done: Crash Doctor on the console (client-side log hints). Not yet checked in a real browser.
