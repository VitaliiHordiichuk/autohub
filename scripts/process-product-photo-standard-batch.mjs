// Explicit, resumable managed-photo batch. Never overwrites an existing R2 key.
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir,readFile,rename,access,open} from 'node:fs/promises';
import sharp from 'sharp';

const [command,...args]=process.argv.slice(2);
const option=name=>args.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3);
if(!['plan','apply','verify'].includes(command)||!option('directory')){
 console.log('Usage: node scripts/process-product-photo-standard-batch.mjs plan|apply|verify --directory=/absolute/private/path [--limit=10]');
 if(command!=='--help')process.exitCode=1;
}else{
 const directory=path.resolve(option('directory'));
 assert.equal(option('directory'),directory,'Use an absolute batch directory');
 assert.ok(args.every(a=>/^--(?:directory|limit)=/.test(a)),'Unknown option');
 const limit=Number(option('limit')||100000);assert.ok(Number.isSafeInteger(limit)&&limit>0);
 const {pool}=await import('../src/config/db.js');
 const {IMAGE_SLOTS,sha256}=await import('../src/services/ProductImageLifecycle.js');
 const {createProductImageStorage}=await import('../src/services/ProductImageService.js');
 const {prepareProductPhotoStandard,applyProductPhotoStandard}=await import('../src/services/ProductPhotoStandardBatch.js');
 sharp.concurrency(1);sharp.cache({memory:32,files:0,items:32});
 const db=await pool.connect(),storage=createProductImageStorage();
 const json=async file=>JSON.parse(await readFile(file,'utf8'));
 const syncDirectory=async folder=>{const handle=await open(folder,'r');try{await handle.sync();}finally{await handle.close();}};
 const durable=async(file,body)=>{const handle=await open(file,'w',0o600);try{await handle.writeFile(body);await handle.sync();}finally{await handle.close();}};
 const save=async(file,value)=>{await durable(file+'.pending',JSON.stringify(value,null,2));await rename(file+'.pending',file);await syncDirectory(path.dirname(file));};
 const exists=async file=>{try{await access(file);return true;}catch{return false;}};
 const urlFields=['url','original_url',...IMAGE_SLOTS.map(s=>s.url)];
 const urls=row=>Object.fromEntries(urlFields.map(k=>[k,row[k]]));
 let locked=false;
 try{
  locked=(await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',['product-photo-standard-batch'])).rows[0].locked;
  assert.ok(locked,'Another batch is running');
  await mkdir(directory,{recursive:true,mode:0o700});
  await mkdir(directory+'/plans',{recursive:true,mode:0o700});
  await mkdir(directory+'/backups',{recursive:true,mode:0o700});
  await mkdir(directory+'/applied',{recursive:true,mode:0o700});
  await syncDirectory(directory);
  const baselineFile=directory+'/batch-baseline.json';
  if(!(await exists(baselineFile))){
   assert.equal(command,'plan','Create the plan first');
   const rows=(await db.query('SELECT * FROM product_images ORDER BY id')).rows;
   await save(baselineFile,{createdAt:new Date().toISOString(),ids:rows.map(r=>r.id),photos:rows.map(r=>({id:r.id,productId:r.product_id,priority:r.priority,urls:urls(r)}))});
  }
  const baseline=await json(baselineFile);
  if(baseline.photos.some(p=>p.priority===undefined)){
   const initial=await json(directory+'/inventory.json');
   for(const photo of baseline.photos){const row=initial.photos.find(p=>Number(p.id)===Number(photo.id));assert.ok(row,'Initial photo inventory missing');assert.equal(row.product_id,photo.productId);photo.priority=row.priority;}
   await save(baselineFile,baseline);
  }
  const validateBaseline=async()=>{
   const current=(await db.query('SELECT * FROM product_images ORDER BY id')).rows;
   assert.equal(current.length,baseline.ids.length,'Photo set changed; prepare a fresh reviewed batch');
   for(const photo of baseline.photos){const row=current.find(r=>Number(r.id)===Number(photo.id));assert.ok(row,'A baseline photo was removed');assert.equal(row.product_id,photo.productId);assert.equal(row.priority,photo.priority);assert.deepEqual(urls(row),photo.urls,'Baseline public URLs changed');}
   return current;
  };
  const validateReceipt=async receipt=>{
   const row=(await db.query('SELECT * FROM product_images WHERE id=$1',[receipt.photoId])).rows[0];assert.ok(row);
   const previous=JSON.parse(JSON.stringify(receipt.after));
   assert.deepEqual(JSON.parse(JSON.stringify(row)),previous,'Applied photo was edited after publication');
   assert.equal(row.original_storage_key,receipt.appliedSnapshot.original_storage_key);
   const planned=await json(directory+'/plans/'+receipt.photoId+'.json');
   assert.equal(row.original_storage_key,planned.snapshot.original_storage_key);
   assert.equal(sha256(await storage.read(row.original_storage_key)),planned.sourceSha256,'Immutable original changed');
   const ledger=(await db.query('SELECT * FROM product_image_objects WHERE image_id=$1',[receipt.photoId])).rows;
   for(const slot of IMAGE_SLOTS){
    const object=ledger.find(o=>o.storage_key===row[slot.key]);assert.ok(object?.published_at);assert.equal(object.state,'CURRENT');assert.equal(object.role,slot.role);
    assert.equal(object.sha256,receipt.outputSha256[slot.role]);
    assert.equal(sha256(await storage.read(row[slot.key])),receipt.outputSha256[slot.role]);
    const response=await fetch(row[slot.url],{redirect:'manual',headers:{'cache-control':'no-cache'},signal:AbortSignal.timeout(20000)});
    assert.equal(response.status,200,'Retained public image URL failed');assert.equal(response.headers.get('location'),null);
    assert.equal(sha256(Buffer.from(await response.arrayBuffer())),receipt.outputSha256[slot.role],'Retained public URL has different pixels');
   }
  };
  await validateBaseline();
  const summary={command,startedAt:new Date().toISOString(),total:baseline.ids.length,scanned:0,ready:0,applied:0,skipped:0,failed:0,reasons:{}};
  const count=(reason)=>{summary.reasons[reason]=(summary.reasons[reason]||0)+1;};
  if(command==='plan'){
   for(const id of baseline.ids){
    const file=directory+'/plans/'+id+'.json';
    if(await exists(file))continue;
    if(summary.scanned>=limit)break;
    summary.scanned++;
    let prepared;
    try{
     await db.query('BEGIN READ ONLY');
     try{prepared=await prepareProductPhotoStandard(id,{db,storage:{read:key=>storage.read(key)}});}
     finally{await db.query('ROLLBACK');}
     const saved={...prepared};delete saved.source;delete saved.processed;
     if(prepared.status==='READY'){
      const artifact=directory+'/plans/'+id;await mkdir(artifact,{recursive:true,mode:0o700});
      await syncDirectory(directory+'/plans');
      await durable(artifact+'/original.bin',prepared.source);
      for(const slot of IMAGE_SLOTS)await durable(artifact+'/'+slot.role+'.webp',slot.role==='merchant-1500'?prepared.processed.merchant.variant:prepared.processed.variants[slot.size]);
      await syncDirectory(artifact);
      saved.processed={...prepared.processed,variants:undefined,merchant:{...prepared.processed.merchant,variant:undefined}};
      summary.ready++;
     }else{summary.skipped++;count(prepared.reason||prepared.status);}
     await save(file,saved);
    }catch(error){summary.failed++;count('PREPARATION_ERROR');await save(file,{status:'ERROR',id,message:error.message});}
    if(summary.scanned%25===0)console.log(JSON.stringify({progress:true,...summary}));
   }
  }else if(command==='apply'){
   for(const id of baseline.ids)assert.ok(await exists(directory+'/plans/'+id+'.json'),'The plan is incomplete');
   for(const id of baseline.ids){
    if(summary.scanned>=limit)break;
    const file=directory+'/plans/'+id+'.json',receipt=directory+'/applied/'+id+'.json';
    if(await exists(receipt)){await validateReceipt(await json(receipt));continue;}
    if(!(await exists(file)))continue;
    const prepared=await json(file);if(prepared.status!=='READY')continue;
    summary.scanned++;
    const artifact=directory+'/plans/'+id;
    prepared.source=await readFile(artifact+'/original.bin');
    prepared.processed.variants={};
    for(const slot of IMAGE_SLOTS){const body=await readFile(artifact+'/'+slot.role+'.webp');if(slot.role==='merchant-1500')prepared.processed.merchant.variant=body;else prepared.processed.variants[slot.size]=body;}
    const outcome=await applyProductPhotoStandard(prepared,{db,storage,backup:async payload=>{
     const folder=directory+'/backups/'+id;
     if(await exists(folder+'/complete.json')){
      const saved=await json(folder+'/snapshot.json');assert.deepEqual(saved.snapshot,JSON.parse(JSON.stringify(payload.snapshot)),'Backup revision changed');
      const marker=await json(folder+'/complete.json');assert.equal(marker.snapshotSha256,sha256(await readFile(folder+'/snapshot.json')));
      for(const object of saved.objects)assert.equal(sha256(await readFile(folder+'/'+object.role+'.bin')),object.sha256,'Backup bytes changed');
      return{directory:folder,snapshotSha256:marker.snapshotSha256};
     }
     await mkdir(folder,{recursive:true,mode:0o700});
     await syncDirectory(directory+'/backups');
     const objects=[];
     for(const object of payload.objects){assert.equal(sha256(object.body),object.sha256);const known=payload.ledger.find(x=>x.storage_key===object.key);if(known?.sha256)assert.equal(known.sha256,object.sha256,'Current object differs from its ledger');await durable(folder+'/'+object.role+'.bin',object.body);const saved={...object};delete saved.body;objects.push(saved);}
     await save(folder+'/snapshot.json',{snapshot:payload.snapshot,ledger:payload.ledger,objects});
     const snapshotSha256=sha256(await readFile(folder+'/snapshot.json'));
     await save(folder+'/complete.json',{complete:true,snapshotSha256,at:new Date().toISOString()});
     return{directory:folder,snapshotSha256};
    }});
    if(['APPLIED','UNCHANGED'].includes(outcome.status)){
     const current=(await db.query('SELECT * FROM product_images WHERE id=$1',[id])).rows[0];
     assert.deepEqual(urls(current),baseline.photos.find(p=>Number(p.id)===Number(id)).urls,'A public URL changed');
     await save(receipt,{...outcome,photoId:id,appliedAt:new Date().toISOString(),after:current});summary.applied++;
    }else{summary.skipped++;count(outcome.reason||outcome.status);}
    console.log(JSON.stringify({progress:true,id,outcome:outcome.status,...summary}));
   }
  }
  if(command==='verify'){
   for(const id of baseline.ids){const receipt=directory+'/applied/'+id+'.json';if(await exists(receipt)){await validateReceipt(await json(receipt));summary.scanned++;summary.applied++;if(summary.scanned%10===0)console.log(JSON.stringify({progress:true,...summary}));}}
  }
  const current=await validateBaseline();
  summary.baselinePublicUrlsUnchanged=true;summary.finalPhotoCount=current.length;summary.initialPhotoCount=baseline.ids.length;
  summary.completedAt=new Date().toISOString();
  await save(directory+'/'+command+'-latest.json',summary);console.log(JSON.stringify(summary));
 }catch(error){console.error(JSON.stringify({failed:true,command,message:error.message}));process.exitCode=1;}
 finally{if(locked)await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',['product-photo-standard-batch']);db.release();await pool.end();}
}
