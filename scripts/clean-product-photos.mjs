// Explicit, resumable maintenance. No startup hook and no deletion by default.
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir,readFile,writeFile,rename,open,access} from 'node:fs/promises';
import sharp from 'sharp';
import {pool} from '../src/config/db.js';
import {createProductImageStorage} from '../src/services/ProductImageService.js';
import {prepareCleanProductPhoto,applyCleanProductPhoto} from '../src/services/CleanProductPhotoBatch.js';
import {IMAGE_SLOTS,sha256} from '../src/services/ProductImageLifecycle.js';
import {collectProductImageGarbage} from '../src/services/ProductImageGarbageCollector.js';

const [command,...args]=process.argv.slice(2),option=name=>args.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3);
assert.ok(['plan','apply','verify','cleanup'].includes(command),'Expected plan|apply|verify|cleanup');
assert.ok(args.every(a=>/^--(?:directory|limit|concurrency|ids)=/.test(a)),'Unknown option');
const directory=option('directory');assert.ok(directory&&path.isAbsolute(directory)&&path.resolve(directory)===directory,'Use an absolute private directory');
const concurrency=Number(option('concurrency')||3),limit=Number(option('limit')||100000);assert.ok(Number.isSafeInteger(concurrency)&&concurrency>=1&&concurrency<=4);assert.ok(Number.isSafeInteger(limit)&&limit>0);
const selected=option('ids')?.split(',').map(Number);if(selected)assert.ok(selected.every(id=>Number.isSafeInteger(id)&&id>0));
sharp.concurrency(1);sharp.cache({memory:24,files:0,items:24});
const storage=createProductImageStorage(),exists=async file=>{try{await access(file);return true;}catch{return false;}};
const syncFolder=async dir=>{const h=await open(dir,'r');try{await h.sync();}finally{await h.close();}};
async function durable(file,bytes){const h=await open(file,'w',0o600);try{await h.writeFile(bytes);await h.sync();}finally{await h.close();}}
let serial=0;
async function save(file,value){const pending=file+'.pending-'+process.pid+'-'+(++serial);await durable(pending,JSON.stringify(value,null,2));await rename(pending,file);await syncFolder(path.dirname(file));}
const json=async file=>JSON.parse(await readFile(file,'utf8'));
const urlFields=['url','original_url',...IMAGE_SLOTS.map(s=>s.url)],urls=row=>Object.fromEntries(urlFields.map(k=>[k,row[k]]));
async function encode(value,folder){
 if(Buffer.isBuffer(value)){const hash=sha256(value),file=folder+'/'+hash+'.bin';if(await exists(file))assert.equal(sha256(await readFile(file)),hash);else await durable(file,value);return{__cleanPhotoBlob:hash};}
 if(value instanceof Date)return value.toISOString();
 if(Array.isArray(value))return Promise.all(value.map(v=>encode(v,folder)));
 if(value&&typeof value==='object'){const out={};for(const[k,v]of Object.entries(value))out[k]=await encode(v,folder);return out;}return value;
}
async function decode(value,folder){
 if(value&&typeof value==='object'&&Object.keys(value).length===1&&/^[a-f0-9]{64}$/.test(value.__cleanPhotoBlob||'')){const b=await readFile(folder+'/'+value.__cleanPhotoBlob+'.bin');assert.equal(sha256(b),value.__cleanPhotoBlob);return b;}
 if(Array.isArray(value))return Promise.all(value.map(v=>decode(v,folder)));
 if(value&&typeof value==='object'){const out={};for(const[k,v]of Object.entries(value))out[k]=await decode(v,folder);return out;}return value;
}
let locked=false;const owner=await pool.connect();
try{
 locked=(await owner.query("SELECT pg_try_advisory_lock(hashtextextended('clean-product-photos-batch',0)) AS locked")).rows[0].locked;assert.ok(locked,'A clean-photo batch is already running');
 await mkdir(directory,{recursive:true,mode:0o700});await mkdir(directory+'/photos',{recursive:true,mode:0o700});await mkdir(directory+'/receipts',{recursive:true,mode:0o700});
 if(!(await exists(directory+'/baseline.json'))){assert.equal(command,'plan','Prepare a plan before publication');const rows=(await owner.query('SELECT * FROM product_images ORDER BY id')).rows;const objects=(await owner.query('SELECT * FROM product_image_objects ORDER BY storage_key')).rows;await save(directory+'/baseline.json',{at:new Date().toISOString(),photos:rows,objects});}
 const baseline=await json(directory+'/baseline.json');let ids=baseline.photos.map(p=>Number(p.id));if(selected)ids=ids.filter(id=>selected.includes(id));
 const todo=[];for(const id of ids){const marker=directory+'/photos/'+id+'/plan.json',receipt=directory+'/receipts/'+id+'.json';if(command==='plan'&&await exists(marker))continue;if(command==='apply'&&await exists(receipt))continue;todo.push(id);}const chosen=todo.slice(0,limit);
 const summary={command,startedAt:new Date().toISOString(),total:baseline.photos.length,selected:chosen.length,done:0,ready:0,applied:0,unchanged:0,verified:0,skipped:0,failed:0,reasons:{},freedBytes:0};
 const count=reason=>summary.reasons[reason]=(summary.reasons[reason]||0)+1;
 async function verify(id,db){
  const file=directory+'/receipts/'+id+'.json';if(!(await exists(file)))return false;
  const receipt=await json(file),plan=await json(directory+'/photos/'+id+'/plan.json'),row=(await db.query('SELECT * FROM product_images WHERE id=$1',[id])).rows[0];assert.ok(row,'A published photo was removed');
  assert.deepEqual(urls(row),urls(baseline.photos.find(p=>Number(p.id)===id)),'A public image URL changed');assert.equal(row.original_storage_key,plan.snapshot.original_storage_key);assert.equal(row.merchant_storage_key_1500,plan.snapshot.merchant_storage_key_1500);assert.equal(row.image_branding_mode,'CLEAN');assert.equal(row.image_display_frame?.stamp??null,null);
  for(const slot of IMAGE_SLOTS.filter(s=>s.role.startsWith('site-'))){const body=await storage.read(row[slot.key]);assert.equal(sha256(body),plan.outputSha256[slot.role],'Published bytes differ');const r=await fetch(row[slot.url],{redirect:'manual',headers:{'cache-control':'no-cache'},signal:AbortSignal.timeout(30000)});assert.equal(r.status,200,'Retained URL unavailable');assert.equal(sha256(Buffer.from(await r.arrayBuffer())),plan.outputSha256[slot.role],'Public URL has stale or different bytes');}
  const source=plan.beforeObjects.find(o=>o.role==='original'),merchant=plan.beforeObjects.find(o=>o.role==='merchant-1500');assert.equal(sha256(await storage.read(source.key)),source.sha256,'Original changed');assert.equal(sha256(await storage.read(merchant.key)),merchant.sha256,'Merchant photo changed');
  await save(directory+'/receipts/'+id+'.verified.json',{id,verifiedAt:new Date().toISOString(),receiptSha256:sha256(await readFile(file))});return true;
 }
 if(command==='cleanup'){
  assert.ok(!selected,'Cleanup requires the complete verified batch');
  const verifiedIds=[];
  for(const photo of baseline.photos){const file=directory+'/receipts/'+photo.id+'.json';assert.ok(await exists(file),'An image has no successful receipt');assert.ok(await exists(directory+'/receipts/'+photo.id+'.verified.json'),'An image has not been verified');const receipt=await json(file),verified=await json(directory+'/receipts/'+photo.id+'.verified.json');assert.ok(['APPLIED','UNCHANGED'].includes(receipt.status),'An image has no successful receipt');assert.equal(Number(receipt.id),Number(photo.id));assert.equal(Number(verified.id),Number(photo.id));assert.equal(verified.receiptSha256,sha256(await readFile(file)));verifiedIds.push(Number(photo.id));}
  // Include prior retired site versions for the verified images, but never let this
  // explicit batch collect another image, a merchant master, an original or a raw legacy URL.
  const retired=(await owner.query("SELECT storage_key,image_id,product_id,role,sha256 FROM product_image_objects WHERE image_id=ANY($1::bigint[]) AND state IN('RETIRED','DELETING') AND role IN('site-1500','site-1200','site-800','site-400') AND NOT legacy_public",[verifiedIds])).rows;
  const candidates=retired.filter(object=>/^[a-f0-9]{64}$/.test(object.sha256||'')&&object.storage_key===`products/${object.product_id}/processed/photo-${object.image_id}-${object.sha256}-${object.role}.webp`).map(object=>object.storage_key);
  for(const key of candidates)await owner.query("UPDATE product_image_objects SET delete_after=NOW() WHERE storage_key=$1 AND state='RETIRED' AND role LIKE 'site-%' AND NOT legacy_public",[key]);
  process.env.PRODUCT_IMAGE_GC_ENABLED='true';
  for(let n=0;n<100;n++){const before=(await owner.query("SELECT storage_key,byte_size FROM product_image_objects WHERE storage_key=ANY($1::text[]) AND state IN('STAGED','RETIRED','DELETING') AND role<>'original' AND NOT legacy_public AND delete_after<=NOW() ORDER BY delete_after,storage_key LIMIT 100",[candidates])).rows;const collected=await collectProductImageGarbage({apply:true,limit:100,storageKeys:candidates},{db:owner,storage});for(const item of collected.results){if(item.result==='deleted'){summary.applied++;summary.freedBytes+=Number(before.find(b=>b.storage_key===item.key)?.byte_size||0);}else count(item.result);}summary.done+=collected.scanned;if(!collected.scanned||!collected.results.some(x=>x.result==='deleted'))break;}
 }else{
  let cursor=0;async function worker(){while(cursor<chosen.length){const id=chosen[cursor++],folder=directory+'/photos/'+id;const db=await pool.connect();try{
   if(command==='plan'){
    await mkdir(folder,{recursive:true,mode:0o700});await db.query('BEGIN READ ONLY');let prepared;try{prepared=await prepareCleanProductPhoto(id,{db,storage});}finally{await db.query('ROLLBACK');}
    const encoded=await encode(prepared,folder);await syncFolder(folder);await save(folder+'/plan.json',encoded);if(prepared.status==='READY')summary.ready++;else if(prepared.status==='UNCHANGED')summary.unchanged++;else{summary.skipped++;count(prepared.reason||prepared.status);}
   }else if(command==='apply'){
    const encoded=await json(folder+'/plan.json');if(!['READY','UNCHANGED'].includes(encoded.status)){summary.skipped++;count(encoded.reason||encoded.status);continue;}
    const prepared=await decode(encoded,folder);let outcome;
    if(prepared.status==='UNCHANGED')outcome={status:'UNCHANGED',id,appliedSnapshot:prepared.snapshot,cleanupCandidates:[]};
    else outcome=await applyCleanProductPhoto(prepared,{db,storage,backup:async payload=>{const file=folder+'/backup.json';const encodedBackup=await encode(payload,folder);await syncFolder(folder);if(await exists(file))assert.deepEqual(await json(file),encodedBackup,'Backup revision changed');else await save(file,encodedBackup);const digest=sha256(await readFile(file));await save(folder+'/backup-complete.json',{complete:true,sha256:digest});return{complete:true,directory:folder,sha256:digest};}});
    if(['APPLIED','UNCHANGED'].includes(outcome.status)){assert.deepEqual(urls(outcome.appliedSnapshot),urls(prepared.snapshot));await save(directory+'/receipts/'+id+'.json',outcome);summary[outcome.status==='APPLIED'?'applied':'unchanged']++;}else{summary.skipped++;count(outcome.reason||outcome.status);}
   }else if(await verify(id,db))summary.verified++;else{summary.skipped++;count('NO_RECEIPT');}
  }catch(error){summary.failed++;count(error.code||error.message);await save(folder+'/error-'+command+'.json',{id,error:error.message,at:new Date().toISOString()});}finally{db.release();summary.done++;if(summary.done%10===0||summary.done===chosen.length){await save(directory+'/'+command+'-progress.json',summary);console.log(JSON.stringify({...summary,progress:true}));}}}}
  await Promise.all(Array.from({length:concurrency},worker));
 }
 const current=(await owner.query('SELECT * FROM product_images ORDER BY id')).rows;
 for(const photo of baseline.photos){const row=current.find(p=>Number(p.id)===Number(photo.id));assert.ok(row,'An initial photo disappeared');assert.deepEqual(urls(row),urls(photo),'A public URL changed');assert.equal(row.product_id,photo.product_id);assert.equal(row.priority,photo.priority);assert.equal(row.original_storage_key,photo.original_storage_key);}
 summary.finalPhotoCount=current.length;summary.initialPhotoCount=baseline.photos.length;summary.publicUrlsUnchanged=true;summary.completedAt=new Date().toISOString();await save(directory+'/'+command+'-latest.json',summary);console.log(JSON.stringify(summary));if(summary.failed)process.exitCode=1;
}finally{if(locked)await owner.query("SELECT pg_advisory_unlock(hashtextextended('clean-product-photos-batch',0))");owner.release();await pool.end();}
