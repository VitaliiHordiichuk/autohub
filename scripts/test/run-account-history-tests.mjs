// Synthetic local PostgreSQL only: no .env, snapshots or production connections.
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import net from 'node:net';
const root=fileURLToPath(new URL('../../',import.meta.url));
const directory=await mkdtemp(path.join(tmpdir(),'maka-history-pg-test-'));
const data=directory+'/data',socket=directory+'/socket',user='history_test',database='account_history_test';
await mkdir(socket,{mode:0o700});
const env={PATH:process.env.PATH,LANG:'C',LC_ALL:'C',TZ:'UTC'};
const run=(command,args,environment=env)=>new Promise((resolve,reject)=>{const child=spawn(command,args,{cwd:root,env:environment,stdio:'inherit'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error(command+' exited '+code)));});
const port=await new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>resolve(port));});});
const psql=(db,args)=>run('psql',['-X','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',String(port),'-U',user,'-d',db,...args]);
let started=false;
console.log(JSON.stringify({directory,database,port,syntheticDataOnly:true}));
try{
 await run('initdb',['-D',data,'-U',user,'--auth-local=trust','--auth-host=trust','--encoding=UTF8','--locale=C']);
 await run('pg_ctl',['-D',data,'-l',directory+'/postgres.log','-o',`-h 127.0.0.1 -p ${port} -k ${socket}`,'-w','start']);started=true;
 await psql('postgres',['-c','CREATE DATABASE '+database]);
 await psql(database,['-f',root+'tests/helpers/account-history-baseline.sql']);
 await psql(database,['-f',root+'migrations/138_account_search_history.sql']);
 await run(process.execPath,['--test','--test-concurrency=1','tests/account-history.integration.mjs','src/services/SearchAnalyticsService.test.js','src/services/RecentlyViewedProductService.test.js'],{
  ...env,NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null',DB_HOST:'127.0.0.1',DB_PORT:String(port),DB_NAME:database,DB_USER:user,DB_PASSWORD:'',
 });
}finally{if(started)await run('pg_ctl',['-D',data,'-m','fast','-w','stop']);console.log('Stopped synthetic cluster: '+directory);}
