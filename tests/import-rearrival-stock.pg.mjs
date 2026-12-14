import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/config/db.js';
import { ProductRepository as repo } from '../src/repositories/ProductRepository.js';

test('stock import regressions in a disposable PostgreSQL cluster', async t => {
  assert.equal(process.env.DB_NAME, 'maka_rearrival_test');
  assert.equal(process.env.DOTENV_CONFIG_PATH, '/dev/null');
  const db = await pool.connect();
  try {
    const { rows: [connection] } = await db.query("SELECT current_database() AS name, current_setting('data_directory') AS directory");
    assert.equal(connection.name, 'maka_rearrival_test');
    assert.equal(connection.directory, process.env.MAKA_TEST_PGDATA);
    await db.query(`
      CREATE TABLE product_offers(id integer PRIMARY KEY, product_id integer, warehouse_id integer,
        quantity numeric, last_import_quantity numeric, purchase_price numeric DEFAULT 80,
        retail_price numeric DEFAULT 120, minimum_sale_price numeric DEFAULT 100,
        source_type text DEFAULT 'OWN_STOCK', is_available boolean, is_hidden boolean DEFAULT false,
        last_import_at timestamp, updated_at timestamp, manual_retail_price numeric);
      CREATE TABLE orders(id integer PRIMARY KEY, inventory_model text, fulfillment_type text, status text);
      CREATE TABLE stock_reservations(id integer PRIMARY KEY, order_id integer, product_offer_id integer,
        status text, quantity numeric, reserved_until timestamp);
      CREATE TABLE price_history(product_id integer,product_offer_id integer,old_price numeric,new_price numeric,change_percent numeric);
    `);
    const row = async id => (await db.query('SELECT * FROM product_offers WHERE id=$1', [id])).rows[0];
    const seed = async (id, quantity, imported = quantity, warehouse = 1) => db.query(
      `INSERT INTO product_offers(id,product_id,warehouse_id,quantity,last_import_quantity,is_available)
       VALUES($1,$1,$2,$3::numeric,$4::numeric,$3::numeric>0)`, [id, warehouse, quantity, imported]);
    const incoming = (id, quantity, own = true) => repo.updateOfferStockFromImport(id, {
      importedQuantity: quantity, purchasePrice: 80, retailPrice: 120, minimumSalePrice: 100,
      preserveCommittedSales: own, sourceType: own ? 'OWN_STOCK' : 'SUPPLIER',
    }, db);
    const absent = activeOfferIds => repo.disableMissingSupplierOffers({warehouseId: 1, activeOfferIds}, db);
    const scenario = async (name, fn) => t.test(name, async () => {
      await db.query('BEGIN');
      try { await fn(); } finally { await db.query('ROLLBACK'); }
    });
    await scenario('sold-out, absent from price, then received again', async () => {
      await seed(1, 1); await repo.decreaseQuantityForSale(1, 1, db);
      await absent([]);
      assert.equal(Number((await row(1)).last_import_quantity), 0);
      assert.equal(Number((await incoming(1, 1)).quantity), 1);
    });
    await scenario('already zero with stale price baseline returns with one unit', async () => {
      await seed(1, 0, 1); await absent([]);
      assert.equal(Number((await incoming(1, 1)).quantity), 1);
      assert.equal((await row(1)).is_available, true);
    });
    await scenario('same price does not resurrect a sale', async () => {
      await seed(1, 1); await repo.decreaseQuantityForSale(1, 1, db);
      await incoming(1, 1); await absent([1]);
      assert.equal(Number((await incoming(1, 1)).quantity), 0);
      assert.equal(Number((await row(1)).last_import_quantity), 1);
    });
    await scenario('partial sale and genuine price increase preserve sold quantity', async () => {
      await seed(1, 5); await repo.decreaseQuantityForSale(1, 2, db);
      assert.equal(Number((await incoming(1, 5)).quantity), 3);
      assert.equal(Number((await incoming(1, 7)).quantity), 5);
    });
    await scenario('another warehouse, active offer, prices and visibility stay unchanged', async () => {
      await seed(1, 0, 1); await seed(2, 0, 2, 2); await seed(3, 0, 3);
      await db.query('UPDATE product_offers SET is_hidden=true,manual_retail_price=175 WHERE id=1');
      const other = await row(2), active = await row(3);
      await absent([3]);
      assert.deepEqual(await row(2), other); assert.deepEqual(await row(3), active);
      const target = await row(1);
      assert.equal(target.is_hidden, true); assert.equal(Number(target.manual_retail_price), 175);
      assert.equal(Number(target.purchase_price), 80);
    });
    await scenario('repeat absence is idempotent', async () => {
      await seed(1, 0, 1); assert.equal((await absent([])).length, 1);
      const first = await row(1); assert.equal((await absent([])).length, 0);
      assert.deepEqual(await row(1), first);
    });
    await scenario('explicit zero followed by receipt', async () => {
      await seed(1, 1); await incoming(1, 0);
      assert.equal(Number((await incoming(1, 1)).quantity), 1);
    });
    await scenario('fractional receipt after absence', async () => {
      await seed(1, 0, 0.5); await absent([]);
      assert.equal(Number((await incoming(1, 0.5)).quantity), 0.5);
    });
    await scenario('supplier absolute stock still follows price', async () => {
      await seed(1, 0, 3); assert.equal(Number((await incoming(1, 3, false)).quantity), 3);
    });
    await scenario('reservations and orders are not modified by missing-stock reset', async () => {
      await seed(1, 0, 1);
      await db.query("INSERT INTO orders VALUES(1,'COMMIT_ON_SUBMIT','STOCK','NEW'); INSERT INTO stock_reservations VALUES(1,1,1,'ORDER_PENDING',1,'2030-01-01')");
      const before = (await db.query('SELECT * FROM stock_reservations')).rows;
      await absent([]); await incoming(1, 1);
      assert.deepEqual((await db.query('SELECT * FROM stock_reservations')).rows, before);
      assert.equal((await db.query('SELECT status FROM orders')).rows[0].status, 'NEW');
    });
    await scenario('remaining stock missing from price is still removed', async () => {
      await seed(1, 4); await absent([]);
      assert.equal(Number((await row(1)).quantity), 0);
      assert.equal(Number((await incoming(1, 2)).quantity), 2);
    });
  } finally { db.release(); await pool.end(); }
});
