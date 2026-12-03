const { isAbsolute, resolve, join } = require("node:path");

// Configuration only: importing this module never starts a process or reads secrets.
function createRuntimeConfig(input = process.env) {
  const absolute = (name, fallback) => {
    const value = input[name] || fallback;
    if (typeof value !== "string" || !isAbsolute(value)) {
      throw new Error(`${name} must be an absolute path`);
    }
    return resolve(value);
  };
  const backend = absolute("MAKA_RELEASE_BACKEND_DIR", resolve(__dirname, ".."));
  const frontend = absolute("MAKA_RELEASE_FRONTEND_DIR");
  const configuration = absolute("MAKA_RUNTIME_ENV_DIR");
  const uploads = absolute("MAKA_TXT_UPLOAD_ROOT");
  const common = {
    NODE_ENV: "production",
    DOTENV_CONFIG_PATH: join(configuration, "api.env"),
    BACKGROUND_JOBS_ENABLED: "false",
    MAKA_EMAIL_IMPORT_OWNER: "latest",
    EMAIL_IMPORT_SCHEDULER_ENABLED: "false",
    DATA_RETENTION_OWNER: "dedicated",
    DATA_RETENTION_ENABLED: "false",
    TELEGRAM_BOT_POLLING_ENABLED: "false",
    MAKA_SPECIAL_ORDER_OUTBOX_WORKER_ENABLED: "false",
    MAKA_VIN_TELEGRAM_ENABLED: "false",
    MAKA_TXT_UPLOAD_ROOT: uploads,
  };
  const worker = (name, script, env = {}, args = []) => ({
    name, cwd: backend, script: join(backend, script), args,
    interpreter: process.execPath,
    exec_mode: "fork", instances: 1, autorestart: true,
    restart_delay: 3000, kill_timeout: 30000,
    env: { ...common, ...env },
  });
  // Existing names deliberately remain stable: a future path migration must
  // replace these processes, rather than create a second polling/import owner.
  return { apps: [
    worker("makahub-txt-prod-backend-4012", "maka-txt-production-http-4012.mjs", {
      PORT: "4012",
    }),
    worker("makatron-bot-identity-20261106", "scripts/telegram-catalog-worker.mjs", {
      DOTENV_CONFIG_PATH: join(configuration, "telegram.env"),
      TELEGRAM_BOT_USERNAME: "MAKA_com_ua_bot",
      TELEGRAM_BOT_POLLING_ENABLED: "true",
      TELEGRAM_BOT_LINKING_ENABLED: "true",
      TELEGRAM_CATALOG_GUEST_ONLY: "false",
      TELEGRAM_STAFF_ENABLED: "true",
      MAKATRON_SHARED_SITE_SEARCH_ENABLED: "true",
      MAKATRON_SEARCH_BRIDGE_URL: "http://127.0.0.1:4012",
    }),
    worker("maka-txt-inquiry-telegram-worker-v2", "maka-txt-inquiry-telegram-worker-v2.mjs", {
      BACKGROUND_JOBS_ENABLED: "true",
      MAKA_TXT_INQUIRIES_ENABLED: "true",
      MAKA_SPECIAL_ORDER_OUTBOX_WORKER_ENABLED: "true",
      MAKA_VIN_TELEGRAM_ENABLED: "true",
      MAKA_TELEGRAM_ENV_FILE: join(configuration, "telegram.env"),
    }),
    worker("maka-latest-email-price-worker", "src/scripts/maka-latest-email-price-worker.mjs", {
      DOTENV_CONFIG_PATH: join(configuration, "email.env"),
      MAKA_EMAIL_ENV_FILE: join(configuration, "email.env"),
    }, ["--serve"]),
    worker("maka-price-automation", "src/scripts/maka-data-retention-worker.mjs", {
      DOTENV_CONFIG_PATH: join(configuration, "retention.env"),
      MAKA_RETENTION_ENV_FILE: join(configuration, "retention.env"),
      DATA_RETENTION_ENABLED: "true",
    }),
    {
      name: "makahub-txt-prod-frontend-3075", cwd: frontend,
      script: join(frontend, "node_modules/next/dist/bin/next"),
      args: ["start", "-H", "127.0.0.1", "-p", "3075"],
      interpreter: process.execPath, exec_mode: "fork", instances: 1,
      autorestart: true, restart_delay: 3000, kill_timeout: 30000,
      env: {
        NODE_ENV: "production", AUTOHUB_BUILD_DIR: ".next-release",
        NEXT_PUBLIC_MAKA_PREVIEW: "false",
        NEXT_PUBLIC_API_URL: "https://maka.com.ua",
        NEXT_PUBLIC_SITE_URL: "https://maka.com.ua",
        INTERNAL_API_URL: "https://maka.com.ua",
        INTERNAL_CATALOG_API_URL: "https://maka.com.ua",
        NEXT_PUBLIC_GA_LOCAL_TEST: "false",
        NEXT_PUBLIC_SITE_TRAFFIC_ENABLED: "true",
        NEXT_PUBLIC_SITE_TRAFFIC_LOCAL_TEST: "false",
      },
    },
  ] };
}

module.exports = { createRuntimeConfig };
