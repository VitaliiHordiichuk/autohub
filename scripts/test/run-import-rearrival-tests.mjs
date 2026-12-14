// Creates a fresh local cluster; never reads .env or connects to an existing DB.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'maka-rearrival-'));
const data = path.join(root, 'data'), socket = path.join(root, 'socket');
await mkdir(socket, {mode: 0o700});
const bin = execFileSync('pg_config', ['--bindir'], {encoding:'utf8'}).trim();
const env = {PATH:`${bin}:${process.env.PATH}`, LANG:'C', LC_ALL:'C', TZ:'UTC',
  NODE_ENV:'test', DOTENV_CONFIG_PATH:'/dev/null', DB_HOST:socket, DB_PORT:'5432',
  DB_USER:'rearrival_test', DB_PASSWORD:'', DB_NAME:'maka_rearrival_test', MAKA_TEST_PGDATA:data};
const run = (cmd,args) => new Promise((resolve,reject) => {
  const child = spawn(cmd,args,{cwd,env,stdio:'inherit'});
  child.on('error',reject); child.on('exit',code => code === 0 ? resolve() : reject(Error(`${cmd}: ${code}`)));
});
let started = false;
try {
  await run('initdb',['-D',data,'-U',env.DB_USER,'--auth=trust','--encoding=UTF8','--locale=C']);
  await run('pg_ctl',['-D',data,'-l',path.join(root,'postgres.log'),'-o',`-h '' -k ${socket}`,'-w','start']);
  started = true;
  await run('createdb',['-h',socket,'-U',env.DB_USER,env.DB_NAME]);
  await run(process.execPath,['--test','tests/import-rearrival-stock.pg.mjs']);
} finally {
  if(started) await run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
  await rm(root,{recursive:true,force:true});
}
