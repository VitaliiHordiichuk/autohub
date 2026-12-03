# MAKA production source and process map

## Versioned processes

| Role | Repository entry point | Existing PM2 name |
| --- | --- | --- |
| HTTP API, loopback :4012 | `maka-txt-production-http-4012.mjs` | `makahub-txt-prod-backend-4012` |
| MAKAtron polling, staff/customer commands | `scripts/telegram-catalog-worker.mjs` | `makatron-bot-identity-20261106` |
| TXT and VIN delivery, no polling | `maka-txt-inquiry-telegram-worker-v2.mjs` | `maka-txt-inquiry-telegram-worker-v2` |
| Latest EMAIL price import | `src/scripts/maka-latest-email-price-worker.mjs --serve` | `maka-latest-email-price-worker` |
| Database history retention | `src/scripts/maka-data-retention-worker.mjs` | `maka-price-automation` |
| Frontend, loopback :3075 | Frontend `node_modules/next/dist/bin/next start` | `makahub-txt-prod-frontend-3075` |

The Backend also includes `scripts/run-production-txt-stage-job.mjs` and
`scripts/run-audited-stage-job.mjs`. The existing guarded TXT admin workflow
launches these short-lived children; they are not extra PM2 jobs.

`ops/ecosystem.config.cjs` describes these six existing names. It deliberately
does not rename them during path migration, which would risk duplicate workers.
Do not start `src/server.js` as an additional API: it supports older combined
startup behavior. The dedicated HTTP entry point starts no schedulers.

## Target layout

```text
/srv/maka/
  releases/<immutable-release>/
    backend/                 # one reviewed Backend tag, npm ci
    frontend/                # one reviewed Frontend tag, verified .next-release
  shared/
    env/                     # private files, outside Git
      api.env
      telegram.env
      email.env
      retention.env
    txt/                     # persistent uploads, moved only by a separate task
  current -> releases/<immutable-release>
  previous -> releases/<previous-verified-release>
```

This is a target layout, not an instruction to move current data. Initially
`MAKA_TXT_UPLOAD_ROOT` must still point to the existing live upload directory;
the TXT database/storage identity guards must not be relaxed to rename it.
PostgreSQL and remote photo storage are not application releases. Never move,
rewrite or delete photo records/URLs as part of a code release.

## Private configuration and preflight

Before an approved switch, migrate the existing configuration into the four
owned regular files above, mode `0600`, without printing or committing values.
Preserve current API secrets and application feature flags, including search,
transactional mail, analytics, TXT admin, catalogue and photo flags. The Telegram
file holds the MAKAtron token, DB access and shared search bridge settings; do
not substitute the legacy bot token from another environment file.

Required nonsecret path variables:

```text
MAKA_RELEASE_BACKEND_DIR=/srv/maka/releases/<release>/backend
MAKA_RELEASE_FRONTEND_DIR=/srv/maka/releases/<release>/frontend
MAKA_RUNTIME_ENV_DIR=/srv/maka/shared/env
MAKA_TXT_UPLOAD_ROOT=<existing-production-upload-directory>
```

Export these paths and run `npm run runtime:check`. This read-only preflight
checks entry points, private file permissions, local dependencies and the
verified Frontend build. It starts no services and does not connect to DB,
Telegram or EMAIL. It does not validate production credentials remotely.
The outbox uses `MAKA_TELEGRAM_ENV_FILE`; its old dated path remains only as a
compatibility fallback for the current deployment.

The process configuration overrides old scheduler flags: one latest-only
importer, one polling bot, one notification worker and one retention worker.
It does not enable new image/translation jobs. Isolated TXT staging credentials
and its guarded PostgreSQL cluster remain external test infrastructure.

## Release and rollback

1. Use approved main SHAs and immutable tags in both repositories. Record the
   pair, lockfile hashes, build ID and previous pair in the release manifest.
2. Install from lockfiles in new release directories. In Frontend run TypeScript,
   relevant tests, `npm run build:release` and `npm run verify:release`. These keep
   the public API at `https://maka.com.ua` and visitor tracking enabled.
3. Check migration compatibility and the actual ledger; do not replay migrations
   because main was behind. VPS migration 124 is not duplicated: tracked 131
   supplies the same permission change.
4. Run preflight and read-only smoke checks. Save previous paths and private
   process configuration. Obtain deployment approval before switching.
5. Move only the intended processes, one owner at a time. Wait for active EMAIL
   imports. Stop old polling/import owners before replacements. Never restart all
   PM2 apps as part of a Frontend-only release.
6. Verify pages, static files, API and workers, then update current/previous.

On failure restore the recorded previous application paths and configuration.
Database rollback is a separate decision; never automatically run DOWN migrations.
CI cannot deploy, import, send messages, delete uploads or apply migrations.

## 2026-12-03 consolidation evidence

Source baseline: Backend `e986a934ef87c8812170170224edb4a7efc2fee1`, published
Frontend `280340d29290a1559010c08d9894f98f0783a430`. Backend main was 55 commits
behind this source; Frontend main was 75 commits behind its published source.

The verified live-source snapshot from the same day's cleanup contains 616 API
files identical to Git and 36 differing files. The bot has no production-only
source paths. Reviewed Git versions of import recovery, public pickup privacy,
linked-customer checkout, Telegram identity/language and scheduler ownership are
preserved: older VPS variants would remove those fixes and are not blindly copied.

The two missing TXT launchers are restored byte-for-byte. Old :4011 launchers,
the first outbox launcher and duplicate migration 124 are not current owners.
Retention is already versioned; its external VPS bootstrap is replaced by the
repository entry point only during an approved release.

Live paths remain unchanged. This PR performs no migration, configuration move,
PM2 restart or production deployment.

The first consolidation CI exposed seven expectations left from classification
proposals that release `6ed1394` had deliberately excluded. The import service is
identical to existing main and the live API; the detector adds only the approved
glass changes. Tests now protect that baseline: existing SAFE brakes/steering
roots and battery detection, real resolver behavior, glass and manual protection.
No tests are skipped and no classification implementation is changed to make CI
pass. The proposed precise part rules, rear-lamp/bumper-trim recognition and extra
veto policy remain separate unfinished work; their original specifications remain
in the preserved source history at `e986a93`.

## Account history synchronization

Migration `138_account_search_history` creates a separate per-user personal search
history and copies the latest existing authenticated searches from the last
30 days (at most 50 per user). It does not modify analytics, orders or products.
The API records personal searches for every signed-in role independently of the
existing analytics exclusion for staff. Search-history PUT and all viewed-history
calls validate the frontend's expected account ID against the session. Viewed
history is available to all signed-in roles and retains its 12-product limit.
Both histories expire after 30 days; the existing Retention service includes the
new table. Apply the migration before the API/Frontend release; reload Retention
when idle to load the additional cleanup rule. No EMAIL or bot change is needed.

Run `node scripts/test/run-account-history-tests.mjs` for a synthetic temporary
PostgreSQL cluster and targeted migration/API/concurrency/analytics checks.
This runner never loads `.env` or connects to an existing database.
