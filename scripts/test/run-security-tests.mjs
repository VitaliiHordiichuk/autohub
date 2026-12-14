// Fresh local PostgreSQL and a strict environment allowlist: no production .env,
// email, Telegram, real accounts or running application processes.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
let binaryPath = process.env.PATH;
try {
  const pgBin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  if (path.isAbsolute(pgBin)) binaryPath = `${pgBin}:${binaryPath}`;
} catch { /* initdb/pg_ctl may already be provided directly through PATH. */ }
const root = await mkdtemp(path.join(tmpdir(), 'maka-security-pg-'));
const data = path.join(root, 'data');
const socket = path.join(root, 'socket');
await mkdir(socket, { mode: 0o700 });
const env = {
  PATH: binaryPath, LANG: 'C', LC_ALL: 'C', TZ: 'UTC', NODE_ENV: 'test',
  DOTENV_CONFIG_PATH: '/dev/null', BACKGROUND_JOBS_ENABLED: 'false',
  EMAIL_IMPORT_SCHEDULER_ENABLED: 'false', TELEGRAM_BOT_POLLING_ENABLED: 'false',
  EMAIL_DELIVERY_DISABLED: 'true', AUTH_JWT_SECRET: 'isolated-security-fixture-not-a-production-key',
  DB_HOST: socket, DB_PORT: '5432', DB_NAME: 'maka_security_test',
  DB_USER: 'security_test', DB_PASSWORD: '',
  ISOLATED_SECURITY_PGDATA: data,
};
const run = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
  child.once('error', reject);
  child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)));
});
let started = false;
try {
  await run('initdb', ['-D', data, '-U', env.DB_USER, '--auth=trust', '--encoding=UTF8', '--locale=C']);
  // Unix socket only; this fixture never listens on a network interface.
  await run('pg_ctl', ['-D', data, '-l', path.join(root, 'postgres.log'), '-o', `-h '' -k ${socket}`, '-w', 'start']);
  started = true;
  await run('createdb', ['-h', socket, '-U', env.DB_USER, env.DB_NAME]);
  const psql = ['-h', socket, '-U', env.DB_USER, '-d', env.DB_NAME, '-v', 'ON_ERROR_STOP=1'];
  await run('psql', [...psql, '-f', 'tests/helpers/security-baseline.sql']);
  await run('psql', [...psql, '-f', 'migrations/122_add_independent_employee_profiles.sql']);
  await run(process.execPath, ['--test', '--test-concurrency=1', 'tests/security-privileges.integration.test.js']);
} finally {
  if (started) await run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  await rm(root, { recursive: true, force: true });
}
