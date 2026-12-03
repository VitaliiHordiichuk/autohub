import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { createRuntimeConfig } from "./runtime-config.cjs";

// Read-only preflight. It does not contact PM2, PostgreSQL, Telegram or EMAIL.
const configuration = createRuntimeConfig();
const files = new Set();
for (const app of configuration.apps) {
  lstatSync(app.script);
  for (const key of ["DOTENV_CONFIG_PATH", "MAKA_TELEGRAM_ENV_FILE", "MAKA_EMAIL_ENV_FILE", "MAKA_RETENTION_ENV_FILE"]) {
    const file = app.env[key];
    if (!file || files.has(file)) continue;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())) {
      throw new Error(`Runtime environment must be an owned private file: ${file}`);
    }
    files.add(file);
  }
  if (app.env.MAKA_TXT_UPLOAD_ROOT) {
    const stat = lstatSync(app.env.MAKA_TXT_UPLOAD_ROOT);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("TXT upload root must remain a real external directory");
  }
}
const frontend = configuration.apps.find(app => app.name === "makahub-txt-prod-frontend-3075");
const verifyModule = join(frontend.cwd, "scripts/verify-release.mjs");
const { pathToFileURL } = await import("node:url");
const { verifyReleaseBuild } = await import(pathToFileURL(verifyModule).href);
const build = verifyReleaseBuild(resolve(frontend.cwd, ".next-release"));
const backend = configuration.apps[0].cwd;
const require = createRequire(join(backend, "package.json"));
for (const dependency of Object.keys(JSON.parse(readFileSync(join(backend, "package.json"), "utf8")).dependencies)) {
  const path = realpathSync(require.resolve(dependency));
  if (!path.startsWith(realpathSync(backend) + "/")) throw new Error(`Dependency is outside this release: ${dependency}`);
}
console.log(JSON.stringify({ processes: configuration.apps.map(app => ({ name: app.name, script: app.script })), privateConfigurationFiles: files.size, frontendBuild: build }, null, 2));
