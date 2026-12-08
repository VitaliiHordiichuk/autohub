import test,{before,after,beforeEach}from'node:test';import assert from'node:assert/strict';import{readFile}from'node:fs/promises';
import pg from'pg';import express from'express';import{once}from'node:events';
import{createPhotoRequest,listPhotoRequests,updatePhotoRequest}from'../src/services/ProductPhotoRequestService.js';
import{claimPhotoTelegramDelivery,loadPhotoTelegramDelivery,finishPhotoTelegramDelivery}from'../src/repositories/ProductPhotoTelegramRepository.js';
import{processPhotoTelegramDelivery}from'../src/services/ProductPhotoTelegramScheduler.js';
import{createPhotoRequestRouters,photoRequestHandlers}from'../src/routes/product-photo-request.routes.js';
import{AuthService}from'../src/services/AuthService.js';
import{runDataRetention}from'../src/services/DataRetentionService.js';
const enabled=process.env.NODE_ENV==='test'&&/_test$/.test(process.env.DB_NAME||'')&&['127.0.0.1','localhost'].includes(process.env.DB_HOST);
const db=new pg.Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,options:'-c search_path=product_photo_request_test,pg_catalog'});
const runTransaction=async fn=>{const c=await db.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}};
const deps={runTransaction,ipSecret:'only-synthetic-photo-request-secret-'.repeat(2)};
const input={article:'A001982810826',phone:'0671234567',messenger:'VIBER',consent:true,locale:'uk'};
const create=(changes={},extra={})=>createPhotoRequest({input:{...input,...changes},ip:'192.0.2.1',...extra},deps);
let server,base;
before(async()=>{
 assert.ok(enabled,'Disposable localhost *_test databases only');
 await db.query(`CREATE SCHEMA product_photo_request_test;
 DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autohub_app')THEN CREATE ROLE autohub_app NOLOGIN;END IF;END $$;
 CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
 CREATE TABLE users(id SERIAL PRIMARY KEY,is_active BOOLEAN DEFAULT TRUE);
 CREATE TABLE employee_profiles(user_id INTEGER PRIMARY KEY,staff_role TEXT,access_enabled BOOLEAN DEFAULT TRUE,telegram_allowed BOOLEAN DEFAULT TRUE,removed_at TIMESTAMPTZ);
 CREATE TABLE makatron_staff_links(user_id INTEGER PRIMARY KEY,telegram_chat_id BIGINT,telegram_user_id BIGINT,notifications_enabled BOOLEAN DEFAULT TRUE);
 CREATE TABLE products(id SERIAL PRIMARY KEY,article TEXT,name TEXT,article_normalized TEXT,is_active BOOLEAN DEFAULT TRUE,return_policy_override TEXT);
 CREATE TABLE suppliers(id SERIAL PRIMARY KEY,name TEXT,type TEXT,is_active BOOLEAN DEFAULT TRUE,warehouse_priority_enabled BOOLEAN DEFAULT FALSE);
 CREATE TABLE warehouses(id SERIAL PRIMARY KEY,name TEXT,city TEXT,type TEXT,priority INTEGER,is_active BOOLEAN DEFAULT TRUE,supplier_id INTEGER,return_policy_override TEXT);
 CREATE TABLE product_offers(id SERIAL PRIMARY KEY,product_id INTEGER,warehouse_id INTEGER,supplier_id INTEGER,quantity NUMERIC,purchase_price NUMERIC,retail_price NUMERIC,manual_retail_price NUMERIC,minimum_sale_price NUMERIC,price_mode TEXT DEFAULT 'AUTO',delivery_days INTEGER DEFAULT 0,source_type TEXT DEFAULT 'OWN_STOCK',is_available BOOLEAN DEFAULT TRUE,is_hidden BOOLEAN DEFAULT FALSE,return_policy_override TEXT);
 CREATE TABLE stock_reservations(id SERIAL PRIMARY KEY,product_offer_id INTEGER,quantity NUMERIC,status TEXT,order_id INTEGER,reserved_until TIMESTAMPTZ,cart_id INTEGER,checkout_session_id INTEGER);
 CREATE TABLE checkout_sessions(id SERIAL PRIMARY KEY,status TEXT,expires_at TIMESTAMPTZ,user_id INTEGER);
 CREATE TABLE product_translations(product_id INTEGER,provider TEXT,name TEXT);
 CREATE TABLE product_images(id SERIAL PRIMARY KEY,product_id INTEGER,url TEXT);
 CREATE TABLE user_notifications(id BIGSERIAL PRIMARY KEY,user_id INTEGER,event_key VARCHAR(160),type VARCHAR(50),order_id INTEGER,payload JSONB,read_at TIMESTAMP,created_at TIMESTAMP DEFAULT NOW(),UNIQUE(user_id,event_key));
 INSERT INTO users VALUES(1,TRUE),(2,TRUE),(3,TRUE);
 INSERT INTO employee_profiles(user_id,staff_role)VALUES(1,'ADMIN'),(2,'MANAGER'),(3,'CLIENT');
 INSERT INTO makatron_staff_links(user_id,telegram_chat_id,telegram_user_id)VALUES(1,111111,111111),(2,222222,222222);
 INSERT INTO products(article,name,article_normalized)VALUES('A001982810826','Фото ще немає','A001982810826'),('A4513230340','Друга позиція','A4513230340'),('REAL','З фото','REAL');
 INSERT INTO product_images(product_id,url)VALUES(3,'https://example.test/unchanged.jpg');`);
 const migration=await readFile(new URL('../migrations/140_product_photo_requests.sql',import.meta.url),'utf8');
 const c=await db.connect();try{await assert.rejects(c.query(migration.replace('INSERT INTO schema_migrations','SELECT 1/0; INSERT INTO schema_migrations')),/division by zero/);}finally{await c.query('ROLLBACK');c.release();}
 assert.equal((await db.query("SELECT to_regclass('product_photo_requests') AS name")).rows[0].name,null);
 await db.query(migration);
 assert.equal((await db.query('SELECT COUNT(*)::integer AS n FROM products')).rows[0].n,3);
 assert.equal((await db.query('SELECT url FROM product_images')).rows[0].url,'https://example.test/unchanged.jpg');
 const handlers=photoRequestHandlers({create:args=>createPhotoRequest(args,deps),list:q=>listPhotoRequests(q,db),update:(id,input,userId)=>updatePhotoRequest(id,input,userId,db)});
 const routers=createPhotoRequestRouters({handlers}),app=express();app.use(express.json());app.use('/api/photo-requests',routers.publicRouter);app.use('/api/manager/photo-requests',routers.managerRouter);
 server=app.listen(0,'127.0.0.1');await once(server,'listening');base=`http://127.0.0.1:${server.address().port}`;
});
beforeEach(async()=>{await db.query('TRUNCATE product_photo_requests,user_notifications,stock_reservations,product_offers,warehouses,suppliers RESTART IDENTITY');await db.query("INSERT INTO suppliers(id,name,type)VALUES(1,'Own','OWN'),(2,'Partner','PARTNER');INSERT INTO warehouses(id,name,city,type,supplier_id)VALUES(1,'Own','City','OWN',1),(2,'Partner','City','SUPPLIER',2);INSERT INTO product_offers(product_id,warehouse_id,quantity,retail_price)VALUES(1,1,2,100),(2,1,1,100);UPDATE employee_profiles SET access_enabled=TRUE,telegram_allowed=TRUE;UPDATE makatron_staff_links SET notifications_enabled=TRUE");});
after(async()=>{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}if(enabled)await db.query('DROP SCHEMA IF EXISTS product_photo_request_test CASCADE');await db.end();});

test('persists a guest request and two private staff notices atomically without touching image records',async()=>{
 const row=await create();assert.deepEqual(Object.keys(row).sort(),['createdAt','id']);
 const notices=(await db.query('SELECT * FROM user_notifications ORDER BY user_id')).rows;assert.deepEqual(notices.map(n=>n.user_id),[1,2]);assert.ok(!JSON.stringify(notices).includes('+380'));
 const stored=(await listPhotoRequests({},db)).items[0];assert.equal(stored.phone,'+380671234567');assert.equal(stored.article,input.article);
 assert.equal((await db.query('SELECT COUNT(*)::integer AS n FROM product_images')).rows[0].n,1);
});
test('rolls back the request if staff notification persistence fails',async()=>{
 await assert.rejects(createPhotoRequest({input,ip:'192.0.2.1'},{...deps,notify:async()=>{throw Error('injected failure');}}),/injected failure/);
 assert.equal((await listPhotoRequests({},db)).total,0);assert.equal((await db.query('SELECT COUNT(*)::integer AS n FROM user_notifications')).rows[0].n,0);
});
test('concurrent duplicate submissions create one request and one notification per employee',async()=>{
 const results=await Promise.allSettled([create(),create()]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'DUPLICATE_PHOTO_REQUEST');
 assert.equal((await listPhotoRequests({},db)).total,1);assert.equal((await db.query('SELECT COUNT(*)::integer AS n FROM user_notifications')).rows[0].n,2);
});
test('rejects existing photos, missing products and submissions beyond the phone limit',async()=>{
 await assert.rejects(create({article:'REAL'}),e=>e.code==='PHOTO_ALREADY_AVAILABLE');await assert.rejects(create({article:'MISSING'}),e=>e.code==='PRODUCT_NOT_FOUND');
 await create();await db.query("INSERT INTO product_photo_requests(product_id,article,product_name,contact_phone,messenger,ip_key,status) SELECT product_id,article,product_name,contact_phone,messenger,ip_key,'CLOSED' FROM product_photo_requests CROSS JOIN generate_series(1,2)");
 await assert.rejects(create({article:'A4513230340'}),e=>e.code==='PHOTO_REQUEST_RATE_LIMIT');
});
test('rejects absent, hidden, inactive, fully reserved and supplier-only stock without creating requests or notices',async()=>{
 for(const change of [
  'UPDATE product_offers SET quantity=0 WHERE product_id=1',
  'UPDATE product_offers SET is_hidden=TRUE WHERE product_id=1',
  'UPDATE product_offers SET is_available=FALSE WHERE product_id=1',
  'UPDATE warehouses SET is_active=FALSE WHERE id=1',
  'UPDATE suppliers SET is_active=FALSE WHERE id=1',
  'UPDATE product_offers SET warehouse_id=2 WHERE product_id=1',
  "INSERT INTO stock_reservations(product_offer_id,quantity,status)VALUES(1,2,'ORDER_PENDING')",
 ]){
  await db.query(change);await assert.rejects(create(),e=>e.code==='PHOTO_NOT_IN_STOCK'&&e.statusCode===409);
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM product_photo_requests')).rows[0].n,0);assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM user_notifications')).rows[0].n,0);
  await db.query('UPDATE product_offers SET quantity=2,is_hidden=FALSE,is_available=TRUE,warehouse_id=1 WHERE product_id=1;UPDATE warehouses SET is_active=TRUE;UPDATE suppliers SET is_active=TRUE;TRUNCATE stock_reservations');
 }
 await db.query('UPDATE product_offers SET quantity=0 WHERE product_id=1');
 const rejected=await fetch(base+'/api/photo-requests',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});assert.equal(rejected.status,409);assert.equal((await rejected.json()).code,'PHOTO_NOT_IN_STOCK');
 await db.query('UPDATE product_offers SET quantity=2 WHERE product_id=1');
 const saved=await create();assert.ok(saved.id,'back in own stock allows a request again');
});
test('delivers to the explicitly paired admin and manager and retries a failed send durably',async()=>{
 await create();const claim=()=>claimPhotoTelegramDelivery(db),load=d=>loadPhotoTelegramDelivery(d,db),finish=(d,o)=>finishPhotoTelegramDelivery(d,o,db);
 const sent=[];const process=transport=>processPhotoTelegramDelivery({claim,load,finish,transport,logger:{error(){}}});
 assert.equal(await process(async()=>{throw Error('temporary');}),'RETRY');
 assert.equal(await process(async(chat,message)=>sent.push({chat,message})),'SENT');
 await db.query("UPDATE user_notifications SET payload=jsonb_set(payload,'{telegramPhoto,nextAttemptAt}','0') WHERE payload #>> '{telegramPhoto,status}'='PENDING'");
 assert.equal(await process(async(chat,message)=>sent.push({chat,message})),'SENT');assert.deepEqual(sent.map(s=>s.chat).sort(),['111111','222222']);
 assert.ok(sent.every(s=>s.message.text.includes(input.article)&&s.message.text.includes('+380671234567')));
 assert.equal(await claim(),null);
});
test('rechecks employee access and recovers expired in-flight claims without changing unread state',async()=>{
 await create();const first=await claimPhotoTelegramDelivery(db);await db.query("UPDATE user_notifications SET payload=jsonb_set(payload,'{telegramPhoto,leaseUntil}','0') WHERE id=$1",[first.id]);
 const next=await claimPhotoTelegramDelivery(db);assert.equal(next.id,first.id);assert.notEqual(next.claimToken,first.claimToken);assert.equal(await loadPhotoTelegramDelivery(first,db),null);
 await assert.rejects(finishPhotoTelegramDelivery(first,'SENT',db),/CLAIM_LOST/);
 await db.query('UPDATE employee_profiles SET access_enabled=FALSE WHERE user_id=1');assert.deepEqual(await loadPhotoTelegramDelivery(next,db),{skip:true});
 assert.ok((await db.query('SELECT read_at FROM user_notifications')).rows.every(row=>row.read_at===null));
});
test('manager status closes only the requested record, while malformed filters are rejected',async()=>{
 const r=await create();await updatePhotoRequest(r.id,{status:'IN_PROGRESS'},2,db);assert.equal((await listPhotoRequests({},db)).items[0].status,'IN_PROGRESS');
 await updatePhotoRequest(r.id,{status:'CLOSED'},2,db);assert.equal((await listPhotoRequests({},db)).total,0);assert.equal((await listPhotoRequests({request:r.id},db)).total,1);
 await assert.rejects(listPhotoRequests({status:"' OR TRUE"},db));await assert.rejects(updatePhotoRequest(r.id,{status:'INVALID'},2,db));
});
test('real HTTP guards allow guest creation and staff management, denying guest/client contact access',async t=>{
 t.mock.method(AuthService,'verifySessionToken',async token=>{const roles={admin:['ADMIN',1],manager:['MANAGER',2],client:['CLIENT',3]};const identity=roles[token];if(!identity)throw Object.assign(Error('expired'),{statusCode:401});return{role:identity[0],userId:identity[1]};});
 const post=await fetch(base+'/api/photo-requests',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});assert.equal(post.status,201);assert.ok(!JSON.stringify(await post.json()).includes('067'));
 for(const [token,status]of[[null,401],['client',403],['admin',200],['manager',200]]){
  const r=await fetch(base+'/api/manager/photo-requests',{headers:token?{Authorization:'Bearer '+token}:{}});assert.equal(r.status,status);
  const body=await r.text();assert.equal(body.includes('+380671234567'),status===200);
 }
});
test('the existing retention job removes only expired photo requests under its 90-day policy',async()=>{
 await create();await db.query("INSERT INTO product_photo_requests(product_id,article,product_name,contact_phone,messenger,ip_key,created_at) SELECT product_id,article,product_name,contact_phone,messenger,ip_key,NOW()-INTERVAL '91 days' FROM product_photo_requests");
 const c=await db.connect();const adapter={query:async(sql,args)=>{
  if(sql.includes('product_photo_requests')||/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)||sql==='SELECT CURRENT_TIMESTAMP AS now')return c.query(sql,args);
  if(sql.includes('to_regclass'))return{rows:[{ready:true}]};if(sql.includes('pg_try_advisory_lock'))return{rows:[{locked:true}]};
  return{rows:[],rowCount:0};
 },release:()=>c.release()};
 const result=await runDataRetention({dbPool:{connect:async()=>adapter},dryRun:false,force:true});
 assert.equal(result.deleted?.product_photo_requests??result.summary?.deleted?.product_photo_requests,1);assert.equal((await listPhotoRequests({},db)).total,1);
});
