import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import pg from "pg";

// Opt-in only: this test never uses DB_HOST, DB_NAME or production credentials.
describe("committed product arrivals", { skip: process.env.MAKA_ARRIVALS_TEST_PORT !== "55449" }, () => {
  const db = new pg.Pool({ host:"127.0.0.1", port:55449, database:"maka_arrivals_test",
    user:process.env.MAKA_ARRIVALS_TEST_USER || userInfo().username,
    password:process.env.MAKA_ARRIVALS_TEST_PASSWORD });
  const state = async id => (await db.query("SELECT * FROM product_arrival_state WHERE product_id=$1", [id])).rows[0];
  const change = async (product, quantity, source = "IMPORT", warehouse = 1) => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      if (source && source!=="LEGACY_IMPORT") await client.query("SELECT set_config('maka.arrivals_source',$1,true)", [source]);
      await client.query("UPDATE product_offers SET quantity=$2::numeric,is_available=$2::numeric>0,last_import_at=CASE WHEN $4::boolean THEN clock_timestamp() ELSE last_import_at END WHERE product_id=$1 AND warehouse_id=$3", [product,quantity,warehouse,["IMPORT","LEGACY_IMPORT"].includes(source)]);
      await client.query("COMMIT");
    } catch(error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  before(async () => {
    assert.equal((await db.query("SELECT current_database() AS name")).rows[0].name,"maka_arrivals_test");
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await db.query(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autohub_app') THEN CREATE ROLE autohub_app; END IF; END $$;
      CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
      CREATE TABLE products(id INTEGER PRIMARY KEY,article TEXT,name TEXT,is_active BOOLEAN DEFAULT TRUE,created_at TIMESTAMPTZ DEFAULT '2020-01-01');
      CREATE TABLE suppliers(id INTEGER PRIMARY KEY,type TEXT,is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE warehouses(id INTEGER PRIMARY KEY,type TEXT,supplier_id INTEGER,is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE product_offers(id SERIAL PRIMARY KEY,product_id INTEGER REFERENCES products,warehouse_id INTEGER,supplier_id INTEGER,
        source_type TEXT DEFAULT 'OWN_STOCK',quantity NUMERIC,is_available BOOLEAN,is_hidden BOOLEAN DEFAULT FALSE,last_import_at TIMESTAMPTZ);
      CREATE TABLE product_images(id SERIAL PRIMARY KEY,product_id INTEGER REFERENCES products,url TEXT);
      CREATE TABLE product_translations(product_id INTEGER,language_code TEXT,name TEXT);
      CREATE TABLE stock_reservations(product_offer_id INTEGER,quantity NUMERIC,status TEXT);
      INSERT INTO products(id,article,name) SELECT id,'A'||lpad(id::text,10,'0'),'Тест '||id FROM generate_series(1,15) id;
      INSERT INTO suppliers VALUES(1,'PARTNER',TRUE),(2,'OWN',TRUE);
      INSERT INTO warehouses VALUES(1,'OWN',NULL,TRUE),(2,'OWN',NULL,TRUE),(3,'SUPPLIER',1,TRUE),(4,'SUPPLIER',2,TRUE);
      INSERT INTO product_offers(product_id,warehouse_id,quantity,is_available) SELECT id,1,0,FALSE FROM products;
      UPDATE product_offers SET quantity=2,is_available=TRUE WHERE product_id=1;
      INSERT INTO product_offers(product_id,warehouse_id,quantity,is_available) VALUES(3,3,6,TRUE),(4,2,0,FALSE);
      INSERT INTO product_images(product_id,url) VALUES(1,'https://example.invalid/existing.jpg');
      GRANT SELECT,UPDATE,INSERT,DELETE ON products,product_offers,product_images,warehouses,suppliers TO autohub_app;
      GRANT USAGE ON SCHEMA public TO autohub_app;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO autohub_app;`);
    await db.query(await readFile(new URL("../migrations/136_product_arrivals.sql", import.meta.url), "utf8"));
  });
  after(() => db.end());

  test("migration records existing stock as baseline without publishing the whole catalogue", async () => {
    assert.equal((await state(1)).in_stock,true);
    assert.equal((await state(3)).in_stock,false);
    assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_state WHERE received_at IS NOT NULL")).rows[0].count),0);
  });
  test("restock is visible only after successful commit and waits for a real photo", async () => {
    const client=await db.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
      await client.query("UPDATE product_offers SET quantity=3,is_available=TRUE WHERE product_id=2");
      assert.equal((await client.query("SELECT received_at FROM product_arrival_state WHERE product_id=2")).rows[0].received_at,null);
      await client.query("COMMIT");
    } finally {client.release();}
    const row=await state(2);assert.equal(row.in_stock,true);assert.ok(row.received_at);assert.equal(row.published_at,null);
    assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_changes")).rows[0].count),0);
  });
  test("repeated price lists and a second warehouse do not restart the arrival", async () => {
    const before=await state(2);await change(2,3);assert.equal(+(await state(2)).received_at,+before.received_at);
    await change(4,2);const first=await state(4);await change(4,3,"IMPORT",2);
    assert.equal(+(await state(4)).received_at,+first.received_at);
  });
  test("already-running import workers are detected through their existing import timestamp", async () => {
    await change(10,2,"LEGACY_IMPORT");assert.ok((await state(10)).received_at);
  });
  test("a late photo starts fourteen days at publication, not at delivery or product creation", async () => {
    await db.query("UPDATE product_arrival_state SET received_at=CURRENT_TIMESTAMP-INTERVAL '20 days' WHERE product_id=2");
    await db.query("INSERT INTO product_images(product_id,url) VALUES(2,'https://example.invalid/new.jpg')");
    const row=await state(2);assert.ok(+row.published_at-+row.received_at>19*86400000);assert.ok(Date.now()-+row.published_at<10000);
    const published=+row.published_at;await db.query("UPDATE product_images SET url='https://example.invalid/reprocessed.jpg' WHERE product_id=2");
    assert.equal(+(await state(2)).published_at,published);
  });
  test("reservation release and order-return quantity do not count as new deliveries", async () => {
    const initial=await state(2);
    await db.query("INSERT INTO stock_reservations VALUES(1,1,'ACTIVE');UPDATE stock_reservations SET status='RELEASED'");
    assert.equal(+(await state(2)).published_at,+initial.published_at);
    await change(5,2,null);assert.equal((await state(5)).received_at,null);
  });
  test("temporary zero during a successful multi-warehouse import does not create a delivery", async () => {
    const initial=await state(4),client=await db.connect();
    try {
      await client.query("BEGIN");await client.query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
      await client.query("UPDATE product_offers SET quantity=0,is_available=FALSE WHERE product_id=4");
      await client.query("UPDATE product_offers SET quantity=7,is_available=TRUE WHERE product_id=4 AND warehouse_id=2");
      await client.query("COMMIT");
    } finally {client.release();}
    assert.equal(+(await state(4)).received_at,+initial.received_at);
  });
  test("failed imports roll back both stock and pending events", async () => {
    const client=await db.connect();
    try {
      await client.query("BEGIN");await client.query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
      await client.query("UPDATE product_offers SET quantity=7,is_available=TRUE WHERE product_id=6");
      await client.query("ROLLBACK");
    } finally {client.release();}
    assert.equal((await state(6)).received_at,null);assert.equal((await state(6)).in_stock,false);
    assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_changes")).rows[0].count),0);
  });
  test("supplier-only stock and placeholder URLs never enter the public arrivals", async () => {
    await change(3,8,"IMPORT",3);assert.equal((await state(3)).received_at,null);
    await change(7,2);await db.query("INSERT INTO product_images(product_id,url) VALUES(7,'https://maka.com.ua/api/products/A7/placeholder')");
    assert.equal((await state(7)).published_at,null);
  });
  test("a photo added after selling out cannot publish until the next real restock", async () => {
    await change(8,1);await change(8,0,null);
    await db.query("INSERT INTO product_images(product_id,url) VALUES(8,'https://example.invalid/photo.jpg')");
    assert.equal((await state(8)).published_at,null);
    await change(8,2);assert.ok((await state(8)).published_at);
  });
  test("existing photos publish a restock automatically and expiration does not renew on price imports", async () => {
    await change(1,0,null);await change(1,3);assert.ok((await state(1)).published_at);
    await db.query("UPDATE product_arrival_state SET published_at=CURRENT_TIMESTAMP-INTERVAL '15 days' WHERE product_id=1");
    const initial=await state(1);await change(1,3);assert.equal(+(await state(1)).published_at,+initial.published_at);
    const publicIds=(await db.query("SELECT product_id FROM product_arrival_state WHERE in_stock AND published_at>CURRENT_TIMESTAMP-INTERVAL '14 days' AND maka_arrival_has_photo(product_id)")).rows.map(row=>row.product_id);
    assert.ok(!publicIds.includes(1));assert.ok(publicIds.includes(2));
  });
  test("application permissions allow normal imports while internal queue stays private", async () => {
    const client=await db.connect();
    try {
      await client.query("SET ROLE autohub_app");await client.query("BEGIN");await client.query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
      await client.query("UPDATE product_offers SET quantity=1,is_available=TRUE WHERE product_id=9");await client.query("COMMIT");
      assert.ok((await client.query("SELECT received_at FROM product_arrival_state WHERE product_id=9")).rows[0].received_at);
      await assert.rejects(client.query("SELECT * FROM product_arrival_changes"), {code:"42501"});
    } finally {await client.query("ROLLBACK");await client.query("RESET ROLE");client.release();}
  });
  test("admin queue contains only stocked unpublished arrivals without photos", async () => {
    const { ProductArrivalService }=await import("../src/services/ProductArrivalService.js");
    const result=await ProductArrivalService.awaitingPhotos({},db);
    assert.ok(result.products.some(product=>product.id===4));
    assert.ok(result.products.some(product=>product.id===7));
    assert.ok(!result.products.some(product=>[1,2,3,5,6,8].includes(product.id)));
    assert.equal(result.products.find(product=>product.id===4).quantity,7);
    await assert.rejects(ProductArrivalService.awaitingPhotos({page:0},db),{statusCode:400});
  });
  test("parallel restocks of the same product create one arrival without deadlock", async () => {
    await db.query("INSERT INTO product_offers(product_id,warehouse_id,quantity,is_available) VALUES(15,2,0,FALSE)");
    const clients=await Promise.all([db.connect(),db.connect()]);
    try {
      for(let index=0;index<clients.length;index++) {
        await clients[index].query("BEGIN");await clients[index].query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
        await clients[index].query("UPDATE product_offers SET quantity=2,is_available=TRUE WHERE product_id=15 AND warehouse_id=$1",[index+1]);
      }
      await Promise.all(clients.map(client=>client.query("COMMIT")));
      assert.ok((await state(15)).received_at);
      assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_changes")).rows[0].count),0);
    } finally {for(const client of clients){await client.query("ROLLBACK");client.release();}}
  });
  test("overlapping warehouse imports lock arrivals in a consistent order despite opposite file order", async () => {
    await db.query("INSERT INTO products(id,article,name) VALUES(16,'A0000000016','Тест 16'),(17,'A0000000017','Тест 17')");
    await db.query("INSERT INTO product_offers(product_id,warehouse_id,quantity,is_available) SELECT p.id,w.id,0,FALSE FROM products p CROSS JOIN warehouses w WHERE p.id IN(16,17) AND w.id IN(1,2)");
    const clients=await Promise.all([db.connect(),db.connect()]);
    try {
      for(let index=0;index<clients.length;index++) {
        await clients[index].query("BEGIN");
        for(const product of index===0?[16,17]:[17,16]) await clients[index].query(
          "UPDATE product_offers SET quantity=2,is_available=TRUE,last_import_at=clock_timestamp() WHERE product_id=$1 AND warehouse_id=$2",[product,index+1]);
      }
      await Promise.all(clients.map(client=>client.query("COMMIT")));
      for(const product of [16,17]) {
        assert.ok((await state(product)).received_at);
        assert.equal(Number((await db.query("SELECT maka_arrival_stock_quantity($1) AS quantity",[product])).rows[0].quantity),4);
      }
      assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_changes")).rows[0].count),0);
    } finally {for(const client of clients){await client.query("ROLLBACK");client.release();}}
  });
  test("one hundred photo-ready arrivals remain in the full fourteen-day list", async () => {
    const client=await db.connect();
    try {
      await client.query("BEGIN");await client.query("SELECT set_config('maka.arrivals_source','IMPORT',true)");
      await client.query("INSERT INTO products(id,article,name) SELECT id,'A'||lpad(id::text,10,'0'),'Тест '||id FROM generate_series(100,199) id");
      await client.query("INSERT INTO product_offers(product_id,warehouse_id,quantity,is_available) SELECT id,1,2,TRUE FROM products WHERE id BETWEEN 100 AND 199");
      await client.query("INSERT INTO product_images(product_id,url) SELECT id,'https://example.invalid/'||id||'.jpg' FROM products WHERE id BETWEEN 100 AND 199");
      await client.query("COMMIT");
    } finally {client.release();}
    assert.equal(Number((await db.query("SELECT count(*) FROM product_arrival_state WHERE product_id BETWEEN 100 AND 199 AND published_at>CURRENT_TIMESTAMP-INTERVAL '14 days'")).rows[0].count),100);
    const initial=await state(2);
    await db.query(await readFile(new URL("../migrations/136_product_arrivals.sql",import.meta.url),"utf8"));
    assert.equal(+(await state(2)).published_at,+initial.published_at);
  });
});
