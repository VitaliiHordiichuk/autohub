# MAKA development and releases

GitHub is the source of application code. Use short `feature/<topic>` or
`fix/<topic>` branches from current `main` and open PRs to `main`. Publishing or
merging code does not deploy it or apply migrations.

## Everyday work

1. Fetch main, preserve local work, then create a branch. Keep one logical change
   per PR. Do not edit production source or copy whole server folders into Git.
2. Run relevant existing checks and require **Backend regression checks** before
   merge. Review migrations, access control, import behavior and worker ownership.
3. Merge after approval. Do not force-push shared branches. Preserve branches with
   unique commits; retirement of old PRs/branches requires separate confirmation.
4. Create an immutable release tag from the approved main commit. Record the
   exact Backend/Frontend SHA pair, lockfile hashes, Node version and migration needs.
5. Prepare a new immutable release directory, verify it, then promote only after
   deployment approval. Keep one previous verified release and its configuration.

## Processes and data

The six roles and their single-owner flags are defined in
[`ops/runtime-config.cjs`](../ops/runtime-config.cjs). Backend processes use one
reviewed Backend checkout; Frontend uses its own pinned checkout. The read-only
`npm run runtime:check` validates the proposed paths before any approved switch.
See [OPERATIONS.md](OPERATIONS.md) for private configuration and rollback.

The HTTP API does not start EMAIL, polling, notification or retention schedulers.
The latest-only worker owns EMAIL imports; legacy scheduling stays disabled.
Retention and TXT/VIN delivery have separate owners. Never start a second bot
with the same token. Keep secrets, DB files, uploaded TXT, photo originals and
public photo URLs outside release directories and outside Git.

CI uses Node 24, locked dependencies and disposable test resources. It has no
production credentials and cannot deploy, import, send messages, delete uploads
or run production migrations. Branch protection should require the always-running
checks; do not make a path-filtered optional job unconditionally required.

Database rollback is separate from code rollback. Do not automatically run DOWN
migrations, move tags, reset history or delete active source files.

## Consolidation

The 2026-12-03 baseline retains published source history and restores the two
VPS-only TXT child-process launchers. It does not move production directories or
restart services. Old PRs #19, #20 and #21 must be checked against the final
integration by commit ancestry before retirement. Remaining unverified behavior
must stay explicitly gated; a green unit job is not production rollout approval.
