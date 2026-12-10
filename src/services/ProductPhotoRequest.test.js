import test from'node:test';import assert from'node:assert/strict';
import{validatePhotoRequest,photoRequestIpKey,photoRequestId}from'./ProductPhotoRequestService.js';
import{photoRequestClientIp,photoRequestHandlers}from'../routes/product-photo-request.routes.js';
import{buildPhotoRequestMessage,processPhotoTelegramDelivery,startPhotoTelegramScheduler}from'./ProductPhotoTelegramScheduler.js';
const good={article:'A001982810826',phone:'067 123 45 67',messenger:'VIBER',consent:true};
test('accepts complete long articles and normalized Ukrainian or international phone numbers',()=>{
 const r=validatePhotoRequest(good);assert.equal(r.article,good.article);assert.equal(r.phone,'+380671234567');assert.equal(r.locale,'uk');
 assert.equal(validatePhotoRequest({...good,article:'A 001 982 81 08 26',phone:'+48 512 345 678',messenger:'WHATSAPP',locale:'en'}).phone,'+48512345678');
});
test('rejects malformed contacts, articles, consent, messenger and bot trap fields',()=>{
 for(const change of [{phone:'abc'},{phone:'+380000000000'},{phone:'1'.repeat(40)},{article:'A<script>'},{article:''},{messenger:'URL'},{website:'filled'},{consent:false}])assert.throws(()=>validatePhotoRequest({...good,...change}),error=>error.statusCode===400);
 assert.throws(()=>validatePhotoRequest(null));assert.throws(()=>photoRequestIpKey('192.0.2.1','short'));
 const key=photoRequestIpKey('192.0.2.1','synthetic-test-secret-'.repeat(3));assert.match(key,/^[0-9a-f]{64}$/);assert.ok(!key.includes('192.0.2.1'));
 for(const id of ['0','-1','1 OR 1=1','9223372036854775808'])assert.throws(()=>photoRequestId(id));
});
test('trusts real-IP headers only from the loopback proxy',()=>{
 assert.equal(photoRequestClientIp({socket:{remoteAddress:'127.0.0.1'},headers:{'x-real-ip':'192.0.2.1'}}),'192.0.2.1');
 assert.equal(photoRequestClientIp({socket:{remoteAddress:'192.0.2.2'},headers:{'x-real-ip':'192.0.2.1'}}),'192.0.2.2');
});
test('HTTP creation response exposes no contact details and never accepts a submitted user identity',async()=>{
 let args,result;const handlers=photoRequestHandlers({create:async a=>{args=a;return{id:'42'};}});
 const res={set(){return this;},status(code){this.code=code;return this;},json(body){result=body;return this;}};
 await handlers.create({body:{...good,userId:999},auth:{userId:7},socket:{remoteAddress:'192.0.2.1'}},res);
 assert.equal(res.code,201);assert.equal(args.userId,7);assert.deepEqual(result,{success:true,request:{id:'42'}});
});
test('Telegram text escapes data and links to the exact manager request',()=>{
 const m=buildPhotoRequestMessage({id:'42',article:'A001982810826',product_name:'Реле <MAKA>',contact_phone:'+380671234567',messenger:'VIBER'});
 assert.ok(m.text.includes('Реле &lt;MAKA&gt;'));assert.ok(m.text.includes('A001982810826'));assert.ok(m.text.includes('Viber'));
 assert.equal(m.reply_markup.inline_keyboard[0][0].url,'https://maka.com.ua/uk/admin/photo-requests?request=42');
});
test('delivery retries failed transport, skips unauthorized staff, and uses the existing transport only after loading its recipient',async()=>{
 for(const [data,outcome]of[[{skip:true},'SKIPPED'],[{retry:true},'RETRY'],[{chatId:'123',request:{id:'42',article:'A1'}},'SENT']]){
  let finished,sent=0;const result=await processPhotoTelegramDelivery({claim:async()=>({id:'1',claimToken:'test'}),load:async()=>data,finish:async(_,value)=>{finished=value;},transport:async()=>{sent++;}});
  assert.equal(result,outcome);assert.equal(finished,outcome);assert.equal(sent,outcome==='SENT'?1:0);
 }
 const logs=[];let result;assert.equal(await processPhotoTelegramDelivery({claim:async()=>({id:'1'}),load:async()=>({chatId:'123',request:{id:'42'}}),transport:async()=>{throw Error('private phone/token must not be logged');},finish:async(_,r)=>{result=r;},logger:{error:s=>logs.push(s)}}),'RETRY');
 assert.equal(result,'RETRY');assert.ok(!logs.join().includes('private phone'));
 assert.equal(await processPhotoTelegramDelivery({claim:async()=>null}),'EMPTY');
});
test('the HTTP/test process cannot start the Telegram scheduler',()=>{
 let started=false;assert.equal(startPhotoTelegramScheduler({NODE_ENV:'test',BACKGROUND_JOBS_ENABLED:'true',TELEGRAM_BOT_TOKEN:'test'},{schedule:()=>{started=true;}}),false);assert.equal(started,false);
});
test('the worker starts with default env, ticks immediately and periodically without overlapping or starting twice',async t=>{
 const keys=['NODE_ENV','BACKGROUND_JOBS_ENABLED','TELEGRAM_BOT_TOKEN'];
 const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 let releaseFirst;
 const firstPending=new Promise(resolve=>{releaseFirst=resolve;});
 t.after(()=>{
  releaseFirst();
  for(const key of keys)if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];
 });
 Object.assign(process.env,{NODE_ENV:'production',BACKGROUND_JOBS_ENABLED:'true',TELEGRAM_BOT_TOKEN:'synthetic-test-value-not-a-credential'});
 let calls=0,active=0,maxActive=0,scheduled=0,unrefs=0,callback;
 const errors=[];
 const dependencies={
  process:async()=>{
   const attempt=++calls;active++;maxActive=Math.max(maxActive,active);
   try{if(attempt===1)await firstPending;return'EMPTY';}finally{active--;}
  },
  schedule:(tick,delay)=>{scheduled++;callback=tick;assert.equal(delay,15000);return{unref(){unrefs++;}};},
  logger:{error:message=>errors.push(message)},
 };
 // Undefined is intentional: the actual worker omits env and must use process.env.
 assert.equal(startPhotoTelegramScheduler(undefined,dependencies),true);
 assert.equal(scheduled,1);assert.equal(unrefs,1);assert.equal(calls,1);
 callback();callback();assert.equal(calls,1);assert.equal(active,1);
 releaseFirst();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(active,0);
 callback();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,2);assert.equal(maxActive,1);assert.equal(active,0);
 assert.equal(startPhotoTelegramScheduler(undefined,dependencies),false);
 assert.equal(scheduled,1);assert.equal(calls,2);assert.deepEqual(errors,[]);
});
