// Disposable resources only: no project .env, production DB, storage or Telegram.
import{spawn}from'node:child_process';import{mkdtemp,mkdir}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';import{fileURLToPath}from'node:url';import net from'node:net';
const cwd=fileURLToPath(new URL('../../',import.meta.url));
const safe={PATH:process.env.PATH,LANG:'C',LC_ALL:'C',TZ:'UTC',NODE_ENV:'test',DOTENV_CONFIG_PATH:'/dev/null',BACKGROUND_JOBS_ENABLED:'false',DB_HOST:'127.0.0.1',DB_PORT:'1',DB_NAME:'photo_requests_test',DB_USER:'none',DB_PASSWORD:''};
const run=(cmd,args,env=safe)=>new Promise((resolve,reject)=>{const c=spawn(cmd,args,{cwd,env,stdio:'inherit'});c.once('error',reject);c.once('exit',code=>code===0?resolve():reject(Error(`${cmd} exited ${code}`)));});
await run(process.execPath,['--test','src/services/ProductPhotoRequest.test.js']);
if(process.env.CI==='true'&&process.env.MAKA_ARRIVALS_TEST_PORT==='55449'){
 await run(process.execPath,['--test','tests/product-photo-requests.integration.test.js'],{...safe,DB_PORT:'55449',DB_NAME:'maka_arrivals_test',DB_USER:'maka_arrivals_ci',DB_PASSWORD:'maka_ci_only'});
}else{
 const root=await mkdtemp(path.join(tmpdir(),'maka-photo-request-pg-')),data=path.join(root,'data'),socket=path.join(root,'socket');await mkdir(socket,{mode:0o700});
 const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});let started=false;
 try{
  await run('initdb',['-D',data,'-U','photo_request_test','--auth=trust','--encoding=UTF8','--locale=C']);
  await run('pg_ctl',['-D',data,'-l',path.join(root,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${socket}`,'-w','start']);started=true;
  await run('createdb',['-h','127.0.0.1','-p',String(port),'-U','photo_request_test','photo_requests_test']);
  await run(process.execPath,['--test','tests/product-photo-requests.integration.test.js'],{...safe,DB_PORT:String(port),DB_USER:'photo_request_test'});
 }finally{if(started)await run('pg_ctl',['-D',data,'-m','fast','-w','stop']);}
}
