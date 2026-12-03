import test, { after } from "node:test";
import assert from "node:assert/strict";

import { pool } from "../src/config/db.js";
import { PublicCatalogService } from "../src/services/PublicCatalogService.js";
import { OfferService, presentPublicOffers } from "../src/services/OfferService.js";
import { CustomerPricingService } from "../src/services/CustomerPricingService.js";
import { PublicAvailabilityContextService } from "../src/services/PublicAvailabilityContextService.js";
import { getCatalogProducts, getCatalogNewArrivals } from "../src/controllers/catalog.controller.js";
import { catalogRouter } from "../src/routes/catalog.routes.js";
import { optionalAuthSilent } from "../src/middleware/auth.middleware.js";

after(() => pool.end());

function database(rows = [], count = 0) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("COUNT(*) OVER()")) return { rows };
      if (sql.includes("SELECT COUNT(*)::integer AS count")) return { rows: [{ count }] };
      throw new Error("Global listings must not require a category or enumerate direction pages");
    },
  };
}

function product(extra = {}) {
  return { id: 71, article: "A1673340300", name: "Маточина", filtered_count: 49,
    image_url: "https://images.example.test/existing-hub.webp",
    image_urls: ["https://images.example.test/existing-hub.webp"], ...extra };
}

function stockOffer(extra = {}) {
  return { id: 701, product_id: 71, quantity: 3, stock_quantity: 3,
    source_type: "OWN_STOCK", supplier_type: "OWN", warehouse_type: "OWN",
    retail_price: 1000, minimum_sale_price: 500, purchase_price: 100,
    is_available: true, is_hidden: false, warehouse_active: true, supplier_active: true,
    warehouse_id: 4, warehouse_name: "Private warehouse", warehouse_city: "Харків",
    effective_supplier_id: 5, supplier_name: "Private supplier", ...extra };
}

test("global page uses one database scope, real customer-priced offer IDs and unchanged image URLs", async t => {
  const pricingContext = { discountPercent: 15, isVip: false };
  const availabilityContext = { userId: 18, cartId: 9 };
  t.mock.method(OfferService, "getOffersByProductIds", async (ids, pricing, locale, availability) => {
    assert.deepEqual(ids, [71]);
    assert.equal(pricing, pricingContext);
    assert.equal(availability, availabilityContext);
    assert.equal(locale, "uk");
    return new Map([[71, presentPublicOffers([stockOffer()], pricing, locale)]]);
  });
  const db = database([product()]);
  const result = await PublicCatalogService.getProducts({
    page: 2, locale: "uk", query: "  A 167 ", availability: "available",
    minPrice: 900, maxPrice: 700, sort: "price_desc", pricingContext, availabilityContext,
  }, db);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(db.calls[0].values, [null, "uk", "A 167", "A167", "available", 700, 900, 15, false, 24, 24]);
  assert.match(db.calls[0].sql, /SELECT product\.id AS product_id\s+FROM products product/);
  assert.match(db.calls[0].sql, /AND NOT EXISTS \(\s+SELECT 1 FROM accessory_product_ids accessory\s+WHERE accessory\.product_id=product\.id/);
  assert.match(db.calls[0].sql, /ORDER BY filtered\.minimum_available_price DESC NULLS LAST, filtered\.display_name, p\.article, p\.id/);
  assert.deepEqual(result.pagination, { page: 2, pageSize: 24, total: 49, pages: 3 });
  assert.equal(result.category.slug, "all");
  assert.deepEqual(result.category.children, []);
  const item = result.products[0];
  assert.equal(item.image_url, "https://images.example.test/existing-hub.webp");
  assert.equal(item.hasRealImage, true);
  assert.equal(item.offers[0].id, 701);
  assert.equal(item.offers[0].retailPrice, 850);
  assert.equal(item.offers[0].warehouseCity, "Харків");
  for (const key of ["warehouse", "supplier", "purchase_price", "purchasePrice", "minimumSalePrice"]) {
    assert.equal(key in item.offers[0], false);
  }
});

test("new arrivals force publication order, fourteen days, real photos and available own stock", async t => {
  t.mock.method(OfferService, "getOffersByProductIds", async () => new Map([[71, [
    { id: 701, sourceType: "OWN_STOCK", retailPrice: 1000, quantity: 3, isAvailable: true },
    { id: 702, sourceType: "SUPPLIER", retailPrice: 800, quantity: 2, isAvailable: true },
    { id: 703, sourceType: "OWN_STOCK", retailPrice: 900, quantity: 0, isAvailable: false, availabilityStatus: "RESERVED" },
  ]]]));
  const db = database([product({ arrival_received_at: new Date("2026-11-27T08:30:00.000Z"), arrival_published_at: new Date("2026-11-28T08:30:00.000Z") })]);
  const result = await PublicCatalogService.getNewArrivals({
    availability: "unavailable", sort: "price_asc", locale: "en",
  }, db);
  assert.match(db.calls[0].sql, /ORDER BY arrival\.published_at DESC, p\.id DESC/);
  assert.match(db.calls[0].sql, /arrival\.published_at>CURRENT_TIMESTAMP-INTERVAL '14 days'/);
  assert.match(db.calls[0].sql, /maka_arrival_has_photo\(product.id\)/);
  assert.match(db.calls[0].sql, /WHEN UPPER\(BTRIM\(COALESCE\(s\.type, ''\)\)\) = 'PARTNER' THEN FALSE/);
  assert.match(db.calls[0].sql, /stock_reservations/);
  assert.doesNotMatch(db.calls[0].sql, /updated_at|special_order/);
  assert.doesNotMatch(db.calls[0].sql, /accessory_scope|accessory_product_ids/);
  assert.equal(db.calls[0].values[4], "available");
  assert.equal(result.filters.availability, "available");
  assert.equal(result.filters.sort, "default");
  assert.equal(result.category.name, "New arrivals");
  assert.equal(result.products[0].publishedAt, "2026-11-28T08:30:00.000Z");
  assert.equal(result.products[0].arrivedAt, "2026-11-27T08:30:00.000Z");
  assert.equal("arrival_published_at" in result.products[0], false);
  assert.deepEqual(result.products[0].offers.map(offer => offer.id), [701]);
});

for (const customerTaxonomy of [true, false]) test(`parts exclude the active accessory tree before pagination (${customerTaxonomy ? "customer" : "legacy"} taxonomy)`, async t => {
  const previous = process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED;
  process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = String(customerTaxonomy);
  t.after(() => { if (previous === undefined) delete process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED; else process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = previous; });
  t.mock.method(OfferService, "getOffersByProductIds", async () => new Map());
  const db = database([], 25);
  await PublicCatalogService.getProducts({ page: 3 }, db);
  assert.equal(db.calls.length, 2);
  for (const { sql } of db.calls) {
    assert.match(sql, /JOIN accessory_scope parent ON child\.parent_id=parent\.id/);
    assert.match(sql, /WHERE accessory\.product_id=product\.id/);
    assert.ok(sql.indexOf("accessory_product_ids AS MATERIALIZED") < sql.indexOf("product_metrics AS"));
    assert.doesNotMatch(sql, /article\s+(LIKE|ILIKE)|B6%/);
    if (customerTaxonomy) {
      assert.match(sql, /slug='accessories' AND status='ACTIVE' AND is_active=TRUE/);
      assert.match(sql, /membership\.is_primary=TRUE/);
      assert.match(sql, /membership\.approval_status IN \('AUTO_APPROVED','MANUAL_APPROVED'\)/);
      assert.doesNotMatch(sql, /JOIN product_categories assignment/);
    } else {
      assert.match(sql, /slug='mb-accessories-b' AND is_active=TRUE/);
      for (const source of ['MANUAL', 'AUTO_RULE', 'ACCESSORY_RULE']) assert.ok(sql.includes(`assignment_source='${source}'`));
      assert.match(sql, /NOT category_is_within_tree\(manual_assignment.category_id,'mb-accessories-b'\)/);
    }
  }
});

test("global listings work independently of taxonomy feature flags and normalize invalid filters", async t => {
  const previous = process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED;
  process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED;
    else process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = previous;
  });
  t.mock.method(OfferService, "getOffersByProductIds", async () => new Map());
  const db = database();
  const result = await PublicCatalogService.getProducts({
    locale: "invalid", sort: "p.created_at DESC; DROP TABLE products", availability: "invalid",
    minPrice: "NaN", maxPrice: -5,
  }, db);
  assert.equal(result.category.name, "Усі запчастини");
  assert.deepEqual(result.filters, { query: "", availability: "all", minPrice: null, maxPrice: null, sort: "default" });
  assert.deepEqual(result.pagination, { page: 1, pageSize: 24, total: 0, pages: 1 });
  assert.equal(db.calls.length, 1);
  assert.doesNotMatch(db.calls[0].sql, /DROP TABLE/);
});

test("invalid and out-of-range pages cannot return a fabricated total", async t => {
  t.mock.method(OfferService, "getOffersByProductIds", async () => new Map());
  for (const page of [0, -1, 1.5, "2x", "", "9007199254740992"]) {
    const db = database();
    assert.equal(await PublicCatalogService.getProducts({ page }, db), null);
    assert.equal(db.calls.length, 0);
  }
  const db = database([], 25);
  assert.equal(await PublicCatalogService.getProducts({ page: 3 }, db), null);
  assert.equal(db.calls.length, 2);
  assert.deepEqual(db.calls[1].values, db.calls[0].values.slice(0, 9));
});

test("missing arrivals migration fails instead of inventing stock history", async () => {
  const missingColumn = Object.assign(new Error("relation product_arrival_state does not exist"), { code: "42P01" });
  let calls = 0;
  await assert.rejects(PublicCatalogService.getNewArrivals({}, {
    async query() { calls++; throw missingColumn; },
  }), error => error === missingColumn);
  assert.equal(calls, 1);
});

function response() {
  return {
    statusCode: 200, headers: {}, body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

test("both public routes attach optional auth and controllers preserve pricing/reservation contexts", async t => {
  const pricing = { discountPercent: 12, isVip: false };
  const availability = { userId: 77, cartId: 19 };
  t.mock.method(CustomerPricingService, "getContext", async userId => { assert.equal(userId, 77); return pricing; });
  t.mock.method(PublicAvailabilityContextService, "fromRequest", async req => { assert.equal(req.auth.userId, 77); return availability; });
  for (const [path, handler, method] of [["/products", getCatalogProducts, "getProducts"], ["/new-arrivals", getCatalogNewArrivals, "getNewArrivals"]]) {
    const route = catalogRouter.stack.find(layer => layer.route?.path === path).route;
    assert.equal(route.methods.get, true);
    assert.equal(route.stack[0].handle, optionalAuthSilent);
    assert.equal(route.stack[1].handle, handler);
    t.mock.method(PublicCatalogService, method, async options => {
      assert.equal(options.pricingContext, pricing);
      assert.equal(options.availabilityContext, availability);
      assert.equal(options.query, "Маточина");
      assert.equal(options.page, "2");
      return { products: [], pagination: { page: 2, pageSize: 24, total: 25, pages: 2 } };
    });
    const res = response();
    await handler({ auth: { userId: 77 }, query: { locale: "uk", q: "Маточина", page: "2" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "private, no-store");
    assert.equal(res.body.success, true);
  }
});

test("controllers expose a missing page as 404 and a missing arrivals date as temporary failure", async t => {
  t.mock.method(CustomerPricingService, "getContext", async () => null);
  t.mock.method(PublicAvailabilityContextService, "fromRequest", async () => null);
  t.mock.method(PublicCatalogService, "getProducts", async () => null);
  let res = response();
  await getCatalogProducts({ query: {} }, res);
  assert.equal(res.statusCode, 404);
  t.mock.method(console, "error", () => {});
  t.mock.method(PublicCatalogService, "getNewArrivals", async () => { throw Object.assign(new Error("missing created_at"), { code: "42703" }); });
  res = response();
  await getCatalogNewArrivals({ query: {} }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.success, false);
  assert.doesNotMatch(JSON.stringify(res.body), /created_at|updated_at/);
});
