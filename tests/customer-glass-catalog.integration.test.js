import {describe,test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {userInfo} from 'node:os';
import pg from 'pg';
import {CustomerTaxonomyRepository as repository} from '../src/repositories/CustomerTaxonomyRepository.js';
import {CustomerTaxonomyImportService} from '../src/services/CustomerTaxonomyImportService.js';
import {CustomerTaxonomyAssignmentService} from '../src/services/CustomerTaxonomyAssignmentService.js';
import {runGlassBackfill} from '../src/services/CustomerTaxonomyGlassBackfillService.js';
import {pool} from '../src/config/db.js';

describe('glass migration and automatic import (isolated PostgreSQL only)',{skip:process.env.MAKA_ARRIVALS_TEST_PORT!=='55449'},()=>{
 const db=new pg.Pool({host:'127.0.0.1',port:55449,database:'maka_arrivals_test',
  user:process.env.MAKA_ARRIVALS_TEST_USER||userInfo().username,password:process.env.MAKA_ARRIVALS_TEST_PASSWORD,
  options:'-c search_path=maka_glass_test,pg_catalog'});
 let migration;
 const category=async slug=>Number((await db.query('SELECT id FROM customer_categories WHERE slug=$1',[slug])).rows[0].id);
 const product=async(article,name)=>Number((await db.query('INSERT INTO products(article,article_normalized,name,is_active) VALUES($1,$1,$2,TRUE) RETURNING id',[article,name])).rows[0].id);
 const memberships=async()=>JSON.stringify((await db.query('SELECT * FROM product_customer_categories ORDER BY product_id,customer_category_id')).rows);
 before(async()=>{
  assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'maka_arrivals_test');
  await db.query(`DROP SCHEMA IF EXISTS maka_glass_test CASCADE;CREATE SCHEMA maka_glass_test;
   DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autohub_app') THEN CREATE ROLE autohub_app; END IF; END $$;
   CREATE TABLE schema_migrations(version text PRIMARY KEY);
   CREATE TABLE site_languages(code varchar(5) PRIMARY KEY);INSERT INTO site_languages VALUES('uk'),('ru'),('en');
   CREATE TABLE users(id integer PRIMARY KEY);CREATE TABLE brands(id integer PRIMARY KEY,name text);
   CREATE TABLE products(id serial PRIMARY KEY,article text,article_normalized text,name text,is_active boolean,brand_id integer);
   CREATE TABLE product_translations(product_id integer,language_code text,name text);
   CREATE TABLE categories(id serial PRIMARY KEY,slug text,name text);
   CREATE TABLE product_categories(product_id integer,category_id integer,assignment_source text);
   CREATE TABLE product_customer_taxonomy_decisions(product_id integer PRIMARY KEY,decision text,reason text,updated_at timestamptz);
  `);
  await db.query(await readFile(new URL('../migrations/087_create_customer_taxonomy.sql',import.meta.url),'utf8'));
  for(const file of ['092_allow_safe_top_level_taxonomy_fallback.sql','103_allow_safe_customer_taxonomy_import.sql'])
    await db.query(await readFile(new URL('../migrations/'+file,import.meta.url),'utf8'));
  await db.query(`INSERT INTO customer_categories(slug,parent_id,status,is_active) SELECT x.slug,parent.id,'ACTIVE',TRUE FROM (VALUES('body-windshields'),('body-side-windows')) x(slug) CROSS JOIN customer_categories parent WHERE parent.slug='body-glass';
   INSERT INTO customer_classification_rules(code,version,detector_version,source_kind,assignment_role,number_family,epc_group,match_type,match_value,target_category_id,priority,confidence,auto_approval_allowed,is_active)
   SELECT 'GLASS_WINDSHIELD_A_EPC67_V1',1,10,'RULE','PRIMARY','A','67','TYPE_CODE','GLASS_WINDSHIELD',id,100,'HIGH',TRUE,TRUE FROM customer_categories WHERE slug='body-windshields';`);
  migration=await readFile(new URL('../migrations/137_customer_glass_catalog.sql',import.meta.url),'utf8');
  await db.query(migration);
  for(const [article,name] of [['A2226700280','Заднє скло'],['A2536707100','Скло бокове'],['A220670028064','Скло заднє'],['A447670010064','Скло'],['A9996709901','Скло лобове']])await product(article,name);
  await db.query(`INSERT INTO product_customer_categories(product_id,customer_category_id,is_primary,assignment_source,assignment_origin,confidence,approval_status,approved_at)
   SELECT p.id,c.id,TRUE,CASE WHEN p.id=3 THEN 'MANUAL' ELSE 'EPC_FALLBACK' END,CASE WHEN p.id=3 THEN 'ADMIN' ELSE 'IMPORT' END,
   CASE WHEN p.id=3 THEN 'HIGH' ELSE 'MEDIUM' END,CASE WHEN p.id=3 THEN 'MANUAL_APPROVED' ELSE 'AUTO_APPROVED' END,NOW()
   FROM products p CROSS JOIN customer_categories c WHERE c.slug='body-glass' AND p.id<=4;`);
 });
 after(async()=>{await db.query('DROP SCHEMA maka_glass_test CASCADE');await db.end();await pool.end();});
 test('migration is idempotent and preserves existing rules and memberships',async()=>{
  const before=await memberships(),rules=JSON.stringify((await db.query("SELECT * FROM customer_classification_rules WHERE code='GLASS_WINDSHIELD_A_EPC67_V1'")).rows);
  await db.query(migration);assert.equal(await memberships(),before);
  assert.equal(JSON.stringify((await db.query("SELECT * FROM customer_classification_rules WHERE code='GLASS_WINDSHIELD_A_EPC67_V1'")).rows),rules);
  assert.equal(Number((await db.query("SELECT count(*) FROM customer_classification_rules WHERE code LIKE 'GLASS_CATALOG_%' AND is_active")).rows[0].count),7);
 });
 test('newly imported front, side, rear and roof glass are automatically assigned to the proper leaves',async()=>{
  for(const [article,name,slug] of [['A9986709901','Вітрове скло','body-windshields'],['A9987259910','Glass Pane','body-side-windows'],['A9986709980','Заднє скло','body-rear-windows'],['A9987809921','Скло панорамного даху','body-roof-glass']]){
   const id=await product(article,name),client=await db.connect();try{await client.query('BEGIN');
    const context=await CustomerTaxonomyImportService.createContext({db:client});
    const result=await CustomerTaxonomyImportService.classifyProduct({productId:id,context},{db:client});
    assert.equal(result.finalCategory,slug);assert.equal(result.decision,'ASSIGNED_NEW_HIGH');await client.query('COMMIT');
   }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
 });
 test('dry run is read only and preserves manual and ambiguous entries',async()=>{
  const before=await memberships(),report=await runGlassBackfill({dbPool:db});assert.equal(await memberships(),before);
  assert.deepEqual(report.outstanding.map(p=>p.productId),[1,2,5]);assert.equal(report.preserved[0].productId,3);
  assert.ok(!report.outstanding.some(p=>p.productId===4));
 });
 test('wrong expected count rolls back without partial changes',async()=>{
  const before=await memberships();await assert.rejects(runGlassBackfill({dbPool:db,mode:'APPLY',confirmation:'CUSTOMER_TAXONOMY_GLASS',expectedCount:4}),/Expected 4 changes, found 3/);assert.equal(await memberships(),before);
 });
 test('controlled backfill upgrades only safe roots and can be repeated without new changes',async()=>{
  const report=await runGlassBackfill({dbPool:db,mode:'APPLY',confirmation:'CUSTOMER_TAXONOMY_GLASS',expectedCount:3});assert.equal(report.applied,3);
  const primary=await db.query('SELECT product_id,customer_category_id FROM product_customer_categories WHERE is_primary ORDER BY product_id');
  assert.equal(primary.rows.find(p=>p.product_id===1).customer_category_id,await category('body-rear-windows'));
  assert.equal(primary.rows.find(p=>p.product_id===2).customer_category_id,await category('body-side-windows'));
  assert.equal(primary.rows.find(p=>p.product_id===3).customer_category_id,await category('body-glass'));
  assert.equal((await runGlassBackfill({dbPool:db,mode:'APPLY',confirmation:'CUSTOMER_TAXONOMY_GLASS',expectedCount:0})).applied,0);
 });
 test('an error after the first assignment rolls the entire transaction back',async()=>{
  const id1=await product('A9976709980','Rear window'),id2=await product('A9977259910','Side window');
  const scoped={...repository,listProductsForPreview:async client=>(await repository.listProductsForPreview(client)).filter(p=>[id1,id2].includes(p.id))};
  const before=await memberships();let writes=0;
  const assignment={applyResolutionInTransaction:async(...args)=>{const result=await CustomerTaxonomyAssignmentService.applyResolutionInTransaction(...args);if(++writes===1)throw Error('injected transaction failure');return result;}};
  await assert.rejects(runGlassBackfill({dbPool:db,repository:scoped,assignmentService:assignment,mode:'APPLY',confirmation:'CUSTOMER_TAXONOMY_GLASS',expectedCount:2}),/injected/);
  assert.equal(await memberships(),before);
 });
});
