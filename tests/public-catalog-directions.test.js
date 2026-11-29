import test from "node:test";
import assert from "node:assert/strict";

import { CATALOG_DIRECTIONS } from "../src/services/CatalogDirections.js";
import { PublicCatalogService } from "../src/services/PublicCatalogService.js";
import { OfferService } from "../src/services/OfferService.js";

const previousFlag = process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED;
process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = "true";

const categoryRows = CATALOG_DIRECTIONS.flatMap((direction, directionIndex) =>
  direction.roots.map((slug, rootIndex) => ({
    id: directionIndex * 10 + rootIndex + 1,
    parent_id: null,
    slug,
    name: slug,
    direct_product_count: 2,
    product_count: 2,
    unresolved_product_count: 0,
  })),
);
categoryRows.push({
  id: 999, parent_id: categoryRows.find((row) => row.slug === "engine").id,
  slug: "engine-test-subgroup", name: "Engine test subgroup",
  direct_product_count: 1, product_count: 1, unresolved_product_count: 0,
});
const glassSlugs=CATALOG_DIRECTIONS.find(d=>d.slug==='glass').roots;
const bodyRoot=categoryRows.find(row=>row.slug==='body-glass');
for(const row of categoryRows.filter(row=>glassSlugs.includes(row.slug))){row.parent_id=bodyRoot.id;bodyRoot.product_count+=row.product_count;}

function mockDb(productRows = [], treeRows = categoryRows) {
  const calls = [];
  return {
    calls,
    async query(sql, parameters = []) {
      calls.push({ sql, parameters });
      if (sql.includes("unresolved_product_count")) return { rows: treeRows };
      if (sql.includes("COUNT(*) OVER()")) return { rows: productRows };
      if (sql.includes("SELECT COUNT(*)::integer AS count")) return { rows: [{ count: 0 }] };
      if (sql.includes("FROM customer_categories category") && sql.includes("WHERE category.slug")) {
        return { rows: [{ id: 11, parent_id: null, slug: parameters[0], name: "Legacy category" }] };
      }
      if (sql.includes("WITH RECURSIVE direct_children")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    },
  };
}

test("ten directions keep the sixteen taxonomy roots intact and separate glass subtrees", async () => {
  assert.equal(CATALOG_DIRECTIONS.length, 10);
  const rootSlugs = CATALOG_DIRECTIONS.flatMap((direction) => direction.roots);
  assert.equal(rootSlugs.filter(slug=>!glassSlugs.includes(slug)).length, 16);
  assert.equal(new Set(rootSlugs).size, 20);
  const directions = await PublicCatalogService.getDirections("uk", mockDb());
  assert.equal(directions.length, 10);
  assert.deepEqual(directions.find((direction) => direction.slug === "engine-systems").rootSlugs,
    ["engine", "cooling", "fuel-system", "exhaust"]);
  assert.equal(directions.find((direction) => direction.slug === "engine-systems").productCount, 8);
});

test('glass counts and body counts are disjoint while original category nodes remain intact',async()=>{
 const directions=await PublicCatalogService.getDirections('uk',mockDb());
 const glass=directions.find(d=>d.slug==='glass'),body=directions.find(d=>d.slug==='body-interior-climate');
 assert.equal(glass.productCount,8);assert.equal(body.productCount,6);
 assert.deepEqual(glass.rootSlugs,glassSlugs);assert.equal(glass.forceDirectionRoute,true);
 assert.deepEqual(body.scopedSubgroupSlugs,['body-glass']);
 assert.ok(body.subgroups.every(s=>!glassSlugs.includes(s.slug)));
 assert.equal(body.subgroups.find(s=>s.slug==='body-glass').name,'Кузов');
 assert.equal(bodyRoot.product_count,10);
 const db=mockDb();await PublicCatalogService.getCategoryProducts({directionSlug:body.slug,slug:body.slug},db);
 const sql=db.calls.find(c=>c.sql.includes('COUNT(*) OVER()')).sql;
 for(const slug of glassSlugs)assert.ok(sql.includes("'"+slug+"'"));
 assert.match(sql,/child\.slug NOT IN/);
});

test('glass navigation works before new empty rear and roof leaves are installed',async()=>{
 const rows=categoryRows.filter(row=>!['body-rear-windows','body-roof-glass'].includes(row.slug));
 const directions=await PublicCatalogService.getDirections('uk',mockDb([],rows));
 const glass=directions.find(d=>d.slug==='glass');assert.deepEqual(glass.rootSlugs,['body-windshields','body-side-windows']);
 assert.equal(glass.productCount,4);assert.equal(glass.forceDirectionRoute,true);
});

test("multi-root direction is deduplicated in SQL before global sorting and pagination", async () => {
  const db = mockDb([{ id: 201, article: "A201", name: "Part", filtered_count: 30 }]);
  const originalOffers = OfferService.getOffersByProductIds;
  OfferService.getOffersByProductIds = async () => new Map();
  try {
    const page = await PublicCatalogService.getCategoryProducts({
      slug: "engine-systems", directionSlug: "engine-systems", locale: "uk",
      page: 2, sort: "price_asc", pricingContext: { discountPercent: 12 },
    }, db);
    const listing = db.calls.find((call) => call.sql.includes("COUNT(*) OVER()"));
    assert.deepEqual(listing.parameters[0], [11, 12, 13, 14]);
    assert.equal(listing.parameters[7], 12);
    assert.deepEqual(listing.parameters.slice(-2), [24, 24]);
    assert.match(listing.sql, /SELECT DISTINCT membership\.product_id/);
    assert.match(listing.sql, /ORDER BY filtered\.minimum_available_price ASC NULLS LAST/);
    assert.equal(page.pagination.total, 30);
    assert.equal(page.pagination.pages, 2);
    assert.equal(page.category.isDirection, true);
    assert.ok(page.category.children.some((child) => child.slug === "engine-test-subgroup"));
  } finally {
    OfferService.getOffersByProductIds = originalOffers;
  }
});

test("subgroup belongs to selected direction and restricts the shared scope", async () => {
  const db = mockDb();
  const page = await PublicCatalogService.getCategoryProducts({
    slug: "engine-systems", directionSlug: "engine-systems",
    subgroupSlug: "engine-test-subgroup",
  }, db);
  assert.equal(page.category.selectedSubgroup, "engine-test-subgroup");
  assert.deepEqual(db.calls.find((call) => call.sql.includes("COUNT(*) OVER()")).parameters[0], [999]);

  const rejected = await PublicCatalogService.getCategoryProducts({
    slug: "engine-systems", directionSlug: "engine-systems", subgroupSlug: "brakes",
  }, mockDb());
  assert.equal(rejected, null);
});

test("existing category endpoint retains single-category SQL and parameters", async () => {
  const db = mockDb();
  const page = await PublicCatalogService.getCategoryProducts({ slug: "brakes" }, db);
  const listing = db.calls.find((call) => call.sql.includes("COUNT(*) OVER()"));
  assert.equal(page.category.isDirection, undefined);
  assert.equal(listing.parameters[0], 11);
  assert.match(listing.sql, /WHERE id = \$1\s+AND status = 'ACTIVE'/);
});

test.after(() => {
  if (previousFlag === undefined) delete process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED;
  else process.env.CUSTOMER_TAXONOMY_PUBLIC_ENABLED = previousFlag;
});
