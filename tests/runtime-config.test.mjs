import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRuntimeConfig } from "../ops/runtime-config.cjs";
import { isSpecialOrderInquiryOutboxWorkerEnabled } from "../src/services/SpecialOrderInquiryOutboxSchedulerStaffV2.js";
import { isVinTelegramDeliveryEnabled } from "../src/services/VinTelegramDeliveryScheduler.js";

const input = {
  MAKA_RELEASE_FRONTEND_DIR: "/srv/maka/releases/reviewed/frontend",
  MAKA_RUNTIME_ENV_DIR: "/srv/maka/shared/env",
  MAKA_TXT_UPLOAD_ROOT: "/srv/maka/shared/txt",
};
const config = createRuntimeConfig(input);
const role = name => config.apps.find(app => app.name === name);

test("all six production roles have one owner and versioned backend entry points", () => {
  assert.equal(config.apps.length, 6);
  assert.equal(new Set(config.apps.map(app => app.name)).size, 6);
  for (const app of config.apps) {
    assert.equal(app.instances, 1);
    assert.equal(app.exec_mode, "fork");
    if (app.cwd !== input.MAKA_RELEASE_FRONTEND_DIR) assert.ok(existsSync(app.script), app.script);
  }
});

test("API starts only HTTP and cannot own import, polling, outbox or retention", () => {
  const api = role("makahub-txt-prod-backend-4012");
  const source = readFileSync(api.script, "utf8");
  assert.match(source, /app\.listen\(4012, "127\.0\.0\.1"\)/);
  assert.doesNotMatch(source, /start.*Scheduler|startTelegramBot/);
  assert.equal(api.env.BACKGROUND_JOBS_ENABLED, "false");
  assert.equal(api.env.TELEGRAM_BOT_POLLING_ENABLED, "false");
  assert.equal(api.env.DATA_RETENTION_OWNER, "dedicated");
  assert.equal(isSpecialOrderInquiryOutboxWorkerEnabled({ ...api.env, TELEGRAM_BOT_TOKEN: "test" }), false);
  assert.equal(isVinTelegramDeliveryEnabled({ ...api.env, TELEGRAM_BOT_TOKEN: "test" }), false);
});

test("only the separate bot polls and only the notification worker owns TXT and VIN delivery", () => {
  const backend = config.apps.filter(app => app.cwd !== input.MAKA_RELEASE_FRONTEND_DIR);
  assert.deepEqual(backend.filter(app => app.env.TELEGRAM_BOT_POLLING_ENABLED === "true").map(app => app.name), ["makatron-bot-identity-20261106"]);
  const notifications = role("maka-txt-inquiry-telegram-worker-v2");
  assert.equal(isSpecialOrderInquiryOutboxWorkerEnabled({ ...notifications.env, TELEGRAM_BOT_TOKEN: "test" }), true);
  assert.equal(isVinTelegramDeliveryEnabled({ ...notifications.env, TELEGRAM_BOT_TOKEN: "test" }), true);
  assert.equal(notifications.env.MAKA_TELEGRAM_ENV_FILE, input.MAKA_RUNTIME_ENV_DIR + "/telegram.env");
});

test("EMAIL has latest-only ownership and retention cannot start EMAIL or a server", () => {
  for (const app of config.apps.filter(app => app.cwd !== input.MAKA_RELEASE_FRONTEND_DIR)) {
    assert.equal(app.env.MAKA_EMAIL_IMPORT_OWNER, "latest");
    assert.equal(app.env.EMAIL_IMPORT_SCHEDULER_ENABLED, "false");
  }
  const email = role("maka-latest-email-price-worker");
  assert.deepEqual(email.args, ["--serve"]);
  assert.equal(email.env.MAKA_EMAIL_ENV_FILE, input.MAKA_RUNTIME_ENV_DIR + "/email.env");
  const retention = role("maka-price-automation");
  assert.equal(retention.env.DATA_RETENTION_OWNER, "dedicated");
  assert.equal(retention.env.DATA_RETENTION_ENABLED, "true");
  assert.doesNotMatch(readFileSync(retention.script, "utf8"), /startEmailImportScheduler\(|startTelegramBot\(|app\.listen\(/);
});

test("relocating the release changes every code path without old VPS directory dependencies", () => {
  const moved = createRuntimeConfig({ ...input, MAKA_RELEASE_BACKEND_DIR: "/srv/maka/releases/another/backend" });
  for (const app of moved.apps.filter(app => app.cwd !== input.MAKA_RELEASE_FRONTEND_DIR)) {
    assert.equal(app.cwd, "/srv/maka/releases/another/backend");
    assert.ok(app.script.startsWith(app.cwd + "/"));
  }
  assert.doesNotMatch(JSON.stringify(moved), /maka-txt-release-20261112|maka-bot-identity-preview|maka-price-automation\/worker/);
});

test("runtime configuration requires explicit absolute external paths and contains no credentials", () => {
  for (const key of ["MAKA_RELEASE_FRONTEND_DIR", "MAKA_RUNTIME_ENV_DIR", "MAKA_TXT_UPLOAD_ROOT"]) {
    assert.throws(() => createRuntimeConfig({ ...input, [key]: undefined }), new RegExp(key));
    assert.throws(() => createRuntimeConfig({ ...input, [key]: "relative/path" }), new RegExp(key));
  }
  for (const app of config.apps) assert.ok(Object.keys(app.env).every(key => !/PASSWORD|TOKEN|SECRET|ACCESS_KEY/.test(key)));
  const frontend = role("makahub-txt-prod-frontend-3075");
  assert.equal(frontend.env.NEXT_PUBLIC_SITE_TRAFFIC_ENABLED, "true");
  assert.equal(frontend.env.NEXT_PUBLIC_MAKA_PREVIEW, "false");
  assert.equal(frontend.env.AUTOHUB_BUILD_DIR, ".next-release");
});

test("both detached TXT import launchers are included in the checkout", () => {
  for (const name of ["run-production-txt-stage-job.mjs", "run-audited-stage-job.mjs"]) {
    assert.ok(existsSync(new URL("../scripts/" + name, import.meta.url)));
  }
});

test("all local imports reachable from the six backend entry points exist in the repository", () => {
  const pending = config.apps.filter(app => app.cwd !== input.MAKA_RELEASE_FRONTEND_DIR).map(app => app.script);
  pending.push(new URL("../scripts/run-production-txt-stage-job.mjs", import.meta.url).pathname);
  pending.push(new URL("../scripts/run-audited-stage-job.mjs", import.meta.url).pathname);
  const visited = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    assert.ok(existsSync(file), file);
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\b(?:from\s*|import\s*\(\s*|import\s*)["'](\.[^"']+)["']/g)) {
      pending.push(resolve(dirname(file), match[1]));
    }
  }
  assert.ok(visited.size > 100);
});
