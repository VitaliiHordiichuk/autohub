import test,{before,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {pool} from '../src/config/db.js';
import {AuthService} from '../src/services/AuthService.js';
import {optionalAuthSilent} from '../src/middleware/auth.middleware.js';
import {clientSearchHistoryRouter} from '../src/routes/client-search-history.routes.js';
import {accountRecentlyViewedRouter} from '../src/routes/recently-viewed.routes.js';
import {RecentlyViewedProductService} from '../src/services/RecentlyViewedProductService.js';
import {ClientSearchHistoryRepository,normalizeSearchHistoryItems} from '../src/repositories/ClientSearchHistoryRepository.js';
import {searchByText} from '../src/controllers/search.controller.js';
import {PublicSearchSuggestionRepository} from '../src/repositories/PublicSearchSuggestionRepository.js';
import {CustomerPricingService} from '../src/services/CustomerPricingService.js';
import {OfferService} from '../src/services/OfferService.js';
import {PublicAvailabilityContextService} from '../src/services/PublicAvailabilityContextService.js';

let server,origin;
const roles={client:{userId:1,role:'CLIENT'},admin:{userId:2,role:'ADMIN'},manager:{userId:3,role:'MANAGER'},other:{userId:4,role:'CLIENT'}};
before(async()=>{
 assert.equal(process.env.DB_NAME,'account_history_test');
 mock.method(AuthService,'verifySessionToken',async token=>{if(!roles[token])throw Error('invalid');return roles[token];});
 // Presentation is unchanged; these doubles isolate the route's role/identity guards.
 mock.method(RecentlyViewedProductService,'listAccount',async({userId})=>[{article:'ACCOUNT-'+userId}]);
 mock.method(RecentlyViewedProductService,'mergeAccount',async({userId})=>[{article:'ACCOUNT-'+userId}]);
 mock.method(PublicSearchSuggestionRepository,'search',async()=>({products:[],pagination:{page:1,total:0}}));
 mock.method(CustomerPricingService,'getContext',async()=>({}));
 mock.method(OfferService,'getOffersByProductIds',async()=>new Map());
 mock.method(PublicAvailabilityContextService,'fromRequest',async()=>({}));
 const app=express();app.use(express.json());
 app.use('/api/account/search-history',clientSearchHistoryRouter);
 app.use('/api/account/recently-viewed',accountRecentlyViewedRouter);
 app.get('/api/search/text',optionalAuthSilent,searchByText);
 server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 origin='http://127.0.0.1:'+server.address().port;
});
after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await pool.end();mock.restoreAll();});
async function request(path,role='client',body){
 const response=await fetch(origin+path,{method:body?'PUT':'GET',headers:{...(role?{Authorization:'Bearer '+role}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 return{response,data:await response.json()};
}
test('migration preserves the latest signed-in searches while excluding guests and expired rows',async()=>{
 const items=await ClientSearchHistoryRepository.list({userId:1});
 assert.deepEqual(items.map(item=>item.query),['a123']);assert.equal(items[0].productName,'Fixture product');
 const legacy=await pool.query('SELECT COUNT(*)::int AS count FROM search_events');assert.equal(legacy.rows[0].count,4);
});
test('both history endpoints require auth and permit clients, admins, and managers',async()=>{
 for(const endpoint of ['search-history','recently-viewed']){
  assert.equal((await request('/api/account/'+endpoint,null)).response.status,401);
  for(const [role,identity]of Object.entries(roles)){
   const result=await request(`/api/account/${endpoint}?expectedUserId=${identity.userId}`,role);
   assert.equal(result.response.status,200,role+' '+endpoint);
   assert.match(result.response.headers.get('cache-control'),/no-store/);
  }
 }
});
test('stale account identities and invalid payloads cannot write to a different account',async()=>{
 for(const endpoint of ['search-history','recently-viewed']){
  const mismatch=await request('/api/account/'+endpoint,'other',{expectedUserId:1,items:[]});assert.equal(mismatch.response.status,409);
 }
 assert.equal((await request('/api/account/search-history','other',{items:[]})).response.status,400);
 assert.equal((await request('/api/account/search-history','other',{expectedUserId:4,items:{}})).response.status,400);
 assert.deepEqual(await ClientSearchHistoryRepository.list({userId:4}),[]);
 assert.equal((await request('/api/account/search-history?limit=1.8','other')).response.status,200);
});
test('phone and desktop merges preserve both histories and never expose another account',async()=>{
 const now=Date.now(),put=items=>request('/api/account/search-history','admin',{expectedUserId:2,items});
 await Promise.all([put([{query:'PC',createdAt:new Date(now-1000).toISOString()}]),put([{query:'PHONE',createdAt:new Date(now).toISOString()}])]);
 const desktop=await request('/api/account/search-history?expectedUserId=2','admin');
 const phone=await request('/api/account/search-history?expectedUserId=2','admin');
 assert.deepEqual(desktop.data.history,phone.data.history);
 assert.deepEqual(phone.data.history.map(item=>item.query),['PHONE','PC']);
 assert.deepEqual((await request('/api/account/search-history','manager')).data.history,[]);
 const repeat=await put([{query:'phone',createdAt:new Date(now-2000).toISOString()}]);assert.equal(repeat.data.history.length,2);
});
test('staff searches enter personal history without entering analytics',async()=>{
 const before=Number((await pool.query('SELECT count(*) AS count FROM search_events')).rows[0].count);
 for(const role of ['admin','manager']){
  const result=await request('/api/search/text?q=staff-'+role+'&locale=uk',role);assert.equal(result.response.status,200);
  const history=await request('/api/account/search-history',role);assert.equal(history.data.history[0].query,'staff-'+role);assert.equal(history.data.history[0].found,false);
 }
 assert.equal(Number((await pool.query('SELECT count(*) AS count FROM search_events')).rows[0].count),before);
});
test('simultaneous batches are bounded to 50 entries per account',async()=>{
 const now=Date.now()-5000;
 const items=Array.from({length:60},(_,i)=>({query:'LIMIT-'+i,createdAt:new Date(now+i).toISOString()}));
 await Promise.all([ClientSearchHistoryRepository.merge({userId:4,items:items.slice(0,30)}),ClientSearchHistoryRepository.merge({userId:4,items:items.slice(30)})]);
 const history=await ClientSearchHistoryRepository.list({userId:4,limit:50});assert.equal(history.length,50);assert.equal(history[0].query,'LIMIT-59');assert.equal(history.at(-1).query,'LIMIT-10');
});
test('input discards expired/malformed timestamps and cannot import forged search results',()=>{
 const now=new Date();
 const items=normalizeSearchHistoryItems([{query:'A1',createdAt:now.toISOString(),found:true,productId:1},{query:'old',createdAt:new Date(now-31*86400000).toISOString()},{query:'bad',createdAt:{toString:null}}],now);
 assert.equal(items.length,1);assert.equal(items[0].found,null);assert.equal(items[0].productId,null);
 assert.throws(()=>normalizeSearchHistoryItems(new Array(51).fill({})),{statusCode:400});
});
test('application database role can read and write personal history; expired entries stay hidden',async()=>{
 const db=await pool.connect();try{
  await db.query('SET ROLE autohub_app');
  await db.query("INSERT INTO account_search_history(user_id,raw_query,normalized_query,created_at) VALUES(3,'OLD','old',NOW()-INTERVAL '31 days')");
  const history=await ClientSearchHistoryRepository.list({userId:3},db);assert.ok(!history.some(item=>item.query==='OLD'));
 }finally{await db.query('RESET ROLE');db.release();}
});
