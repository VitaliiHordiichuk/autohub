import { pool } from "../config/db.js";
import { isCustomerTaxonomyPublicEnabled } from "../config/featureFlags.js";
import { eligiblePublicOffers, OfferService } from "./OfferService.js";
import { ProductPlaceholderService } from "./ProductPlaceholderService.js";
import { PublicProductImageService } from "./PublicProductImageService.js";
import { publicProductName } from "./ProductNameService.js";
import { parsePublicPage } from "../utils/publicPagination.js";
import { CATALOG_DIRECTIONS, catalogDirection, buildCatalogNavigationGroups } from "./CatalogDirections.js";

function localizedName(row, locale) {
  if (locale === "en") return row.name_en || row.name;
  if (locale === "ru") return row.name_ru || row.name;
  return row.name_uk || row.name;
}

function publicLocale(value) {
  const locale = String(value || "").toLowerCase();
  return ["uk", "en", "ru"].includes(locale) ? locale : "uk";
}

function catalogQuery(value) {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, 100);
}

function catalogAvailability(value) {
  const normalized = String(value || "all").toLowerCase();
  return ["all", "available", "unavailable"].includes(normalized) ? normalized : "all";
}

function catalogPrice(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function catalogSort(value) {
  const normalized = String(value || "default").toLowerCase();
  return ["default", "price_asc", "price_desc", "name_asc"].includes(normalized)
    ? normalized
    : "default";
}

const OTHER_CATEGORY = {
  slug: "other",
  labels: {
    uk: "Інше",
    ru: "Остальное",
    en: "Other",
  },
};

function otherCategoryName(locale) {
  return OTHER_CATEGORY.labels[publicLocale(locale)];
}

export function publicCatalogOffer(offer) {
  const publicOffer = { ...offer };
  delete publicOffer.supplier;
  delete publicOffer.warehouse;
  return publicOffer;
}

async function getLegacyTree(locale, db) {
  const result = await db.query(`
    WITH RECURSIVE visible_assignments AS (
      SELECT assignment.product_id, assignment.category_id
      FROM product_categories assignment
      WHERE assignment.assignment_source = 'MANUAL'
        OR (
          assignment.assignment_source = 'AUTO_RULE'
          AND NOT EXISTS (
            SELECT 1
            FROM product_categories manual_assignment
            WHERE manual_assignment.product_id = assignment.product_id
              AND manual_assignment.assignment_source = 'MANUAL'
              AND NOT category_is_within_tree(
                manual_assignment.category_id,
                'mb-accessories-b'
              )
          )
        )
        OR (
          assignment.assignment_source = 'ACCESSORY_RULE'
          AND NOT EXISTS (
            SELECT 1
            FROM product_categories manual_assignment
            WHERE manual_assignment.product_id = assignment.product_id
              AND manual_assignment.assignment_source = 'MANUAL'
              AND category_is_within_tree(
                manual_assignment.category_id,
                'mb-accessories-b'
              )
          )
        )
    ),
    category_descendants(ancestor_id, descendant_id) AS (
      SELECT id, id FROM categories WHERE is_active = TRUE
      UNION ALL
      SELECT tree.ancestor_id, child.id
      FROM category_descendants tree
      JOIN categories child
        ON child.parent_id = tree.descendant_id
        AND child.is_active = TRUE
    ),
    direct_counts AS (
      SELECT assignment.category_id, COUNT(DISTINCT assignment.product_id)::integer AS product_count
      FROM visible_assignments assignment
      JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
      GROUP BY assignment.category_id
    ),
    descendant_counts AS (
      SELECT tree.ancestor_id AS category_id,
             COUNT(DISTINCT assignment.product_id)::integer AS product_count
      FROM category_descendants tree
      JOIN visible_assignments assignment ON assignment.category_id = tree.descendant_id
      JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
      GROUP BY tree.ancestor_id
    )
    SELECT category.id, category.parent_id, category.slug, category.name,
           category.name_uk, category.name_ru, category.name_en, category.sort_order,
           COALESCE(direct_counts.product_count, 0)::integer AS direct_product_count,
           COALESCE(descendant_counts.product_count, 0)::integer AS product_count
    FROM categories category
    LEFT JOIN direct_counts ON direct_counts.category_id = category.id
    LEFT JOIN descendant_counts ON descendant_counts.category_id = category.id
    WHERE category.is_active = TRUE
    ORDER BY category.sort_order, category.id`);
  const rows = result.rows.map((row) => ({
    id: Number(row.id), parentId: row.parent_id === null ? null : Number(row.parent_id),
    slug: row.slug, name: localizedName(row, locale),
    directProductCount: Number(row.direct_product_count),
    productCount: Number(row.product_count),
    children: [],
  }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const roots = [];
  for (const row of rows) {
    if (row.parentId && byId.has(row.parentId)) byId.get(row.parentId).children.push(row);
    else roots.push(row);
  }
  const removeEmptyChildren = (category) => {
    category.children = category.children
      .map(removeEmptyChildren)
      .filter((child) => child.productCount > 0);
    return category;
  };
  roots.forEach(removeEmptyChildren);
  return roots.filter((root) => (
    root.slug === "other"
    || root.productCount > 0
  ));
}

export const PublicCatalogService = {
  async getDirections(locale = "uk", db = pool) {
    if (!isCustomerTaxonomyPublicEnabled()) return [];
    locale = publicLocale(locale);
    const tree = await this.getTree(locale, db);
    const rootsBySlug = new Map();
    const index = category => { rootsBySlug.set(category.slug, category); category.children.forEach(index); };
    tree.forEach(index);
    return CATALOG_DIRECTIONS.map((direction) => {
      const sourceRoots = direction.roots.map((slug) => rootsBySlug.get(slug));
      if (!direction.optionalRoots && sourceRoots.some((root) => !root || root.isVirtual)) {
        throw new Error(`Customer catalog direction has an unavailable root: ${direction.slug}`);
      }
      const excluded = new Set(direction.excludeSubtrees || []);
      const scopedSubgroupSlugs = [];
      const prune = category => {
        if (excluded.has(category.slug)) return null;
        const children = category.children.map(prune).filter(Boolean);
        const removed = category.children.reduce((sum, child) => sum + child.productCount, 0)
          - children.reduce((sum, child) => sum + child.productCount, 0);
        if (removed > 0) scopedSubgroupSlugs.push(category.slug);
        return { ...category, children, productCount: category.productCount - removed,
          name: excluded.size && category.slug === "body-glass"
            ? ({ uk: "Кузов", ru: "Кузов", en: "Body" })[locale] : category.name };
      };
      const roots = sourceRoots.filter(root => root && !root.isVirtual).map(prune).filter(Boolean);
      const subgroups = [];
      const addSubgroups = (category, depth, rootSlug) => {
        subgroups.push({
          id: category.id,
          slug: category.slug,
          name: category.name,
          productCount: category.productCount,
          depth,
          rootSlug,
        });
        category.children.forEach((child) => addSubgroups(child, depth + 1, rootSlug));
      };
      roots.forEach((root) => addSubgroups(root, 0, root.slug));
      return {
        slug: direction.slug,
        name: direction.names[locale],
        rootSlugs: roots.map(root => root.slug),
        rootIds: roots.map((root) => root.id),
        // A product has at most one approved primary membership (DB unique index).
        productCount: roots.reduce((count, root) => count + root.productCount, 0),
        subgroups,
        ...(direction.forceDirectionRoute ? { forceDirectionRoute: true } : {}),
        ...(excluded.size ? { excludedSubtreeSlugs: [...excluded], scopedSubgroupSlugs } : {}),
        ...(direction.navigationGroups ? {
          navigationGroups: buildCatalogNavigationGroups(direction, roots, locale),
        } : {}),
      };
    });
  },

  async getTree(locale = "uk", db = pool) {
    locale = publicLocale(locale);
    if (!isCustomerTaxonomyPublicEnabled()) {
      return getLegacyTree(locale, db);
    }
    const result = await db.query(`
      WITH RECURSIVE approved_primary AS (
        SELECT membership.product_id, membership.customer_category_id AS category_id
        FROM product_customer_categories membership
        WHERE membership.is_primary = TRUE
          AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
      ),
      category_descendants(ancestor_id, descendant_id) AS (
        SELECT id, id
        FROM customer_categories
        WHERE status = 'ACTIVE' AND is_active = TRUE
        UNION ALL
        SELECT tree.ancestor_id, child.id
        FROM category_descendants tree
        JOIN customer_categories child
          ON child.parent_id = tree.descendant_id
          AND child.status = 'ACTIVE'
          AND child.is_active = TRUE
      ),
      direct_counts AS (
        SELECT assignment.category_id, COUNT(DISTINCT assignment.product_id)::integer AS product_count
        FROM approved_primary assignment
        JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
        GROUP BY assignment.category_id
      ),
      descendant_counts AS (
        SELECT tree.ancestor_id AS category_id,
               COUNT(DISTINCT assignment.product_id)::integer AS product_count
        FROM category_descendants tree
        JOIN approved_primary assignment ON assignment.category_id = tree.descendant_id
        JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
        GROUP BY tree.ancestor_id
      )
      SELECT category.id, category.parent_id, category.slug, category.sort_order,
             COALESCE(translation.name, category.slug) AS name,
             COALESCE(direct_counts.product_count, 0)::integer AS direct_product_count,
             COALESCE(descendant_counts.product_count, 0)::integer AS product_count,
             (
               SELECT COUNT(*)::integer
               FROM products product
               WHERE product.is_active = TRUE
                 AND NOT EXISTS (
                   SELECT 1
                   FROM product_customer_categories membership
                   WHERE membership.product_id = product.id
                     AND membership.is_primary = TRUE
                     AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
                 )
             ) AS unresolved_product_count
      FROM customer_categories category
      LEFT JOIN customer_category_translations translation
        ON translation.category_id = category.id
       AND translation.language_code = $1
      LEFT JOIN direct_counts ON direct_counts.category_id = category.id
      LEFT JOIN descendant_counts ON descendant_counts.category_id = category.id
      WHERE category.status = 'ACTIVE'
        AND category.is_active = TRUE
      ORDER BY category.sort_order, category.id`, [locale]);
    const rows = result.rows.map((row) => ({
      id: Number(row.id), parentId: row.parent_id === null ? null : Number(row.parent_id),
      slug: row.slug, name: row.name,
      directProductCount: Number(row.direct_product_count),
      productCount: Number(row.product_count),
      isVirtual: false,
      children: [],
    }));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const roots = [];
    for (const row of rows) {
      if (row.parentId && byId.has(row.parentId)) byId.get(row.parentId).children.push(row);
      else roots.push(row);
    }
    const removeEmptyChildren = (category) => {
      category.children = category.children
        .map(removeEmptyChildren)
        .filter((child) => child.productCount > 0);
      return category;
    };
    roots.forEach(removeEmptyChildren);
    const unresolvedProductCount = Number(result.rows[0]?.unresolved_product_count || 0);
    return [
      ...roots,
      {
        id: 0,
        parentId: null,
        slug: OTHER_CATEGORY.slug,
        name: otherCategoryName(locale),
        directProductCount: unresolvedProductCount,
        productCount: unresolvedProductCount,
        isVirtual: true,
        children: [],
      },
    ];
  },

  async getCategoryProducts({
    slug, locale = "uk", page = 1, query = "", availability = "all",
    minPrice = null, maxPrice = null, sort = "default", pricingContext = null,
    availabilityContext = null, directionSlug = null, subgroupSlug = null,
    listing = null,
  }, db = pool) {
    locale = publicLocale(locale);
    const normalizedPage = parsePublicPage(page);
    if (normalizedPage === null) return null;
    const isGlobalListing = listing === "all" || listing === "new-arrivals";
    const isNewArrivals = listing === "new-arrivals";
    const isPartsListing = listing === "all";
    const useCustomerTaxonomy = isCustomerTaxonomyPublicEnabled();
    const isDirection = !isGlobalListing && directionSlug !== null;
    if (isDirection && (!useCustomerTaxonomy || !catalogDirection(directionSlug))) return null;
    const direction = isDirection
      ? (await this.getDirections(locale, db)).find((item) => item.slug === directionSlug)
      : null;
    const navigationGroup = subgroupSlug
      ? direction?.navigationGroups?.find((item) => item.slug === subgroupSlug)
      : null;
    const subgroup = subgroupSlug
      ? direction?.subgroups.find((item) => item.slug === subgroupSlug)
      : null;
    if (isDirection && (!direction || (subgroupSlug && !subgroup && !navigationGroup))) return null;
    const directionScopeIds = isDirection
      ? (navigationGroup ? navigationGroup.categoryIds : subgroup ? [subgroup.id] : direction.rootIds)
      : null;
    // Slugs come only from the server's direction configuration, never a query.
    const excludedDirectionSlugs = catalogDirection(directionSlug)?.excludeSubtrees || [];
    const excludeFromDirection = alias => excludedDirectionSlugs.length
      ? `AND ${alias ? `${alias}.` : ""}slug NOT IN (${excludedDirectionSlugs.map(slug => `'${slug.replaceAll("'", "''")}'`).join(",")})`
      : "";
    const isVirtualOther = useCustomerTaxonomy && slug === OTHER_CATEGORY.slug;
    const categoryResult = isGlobalListing
      ? { rows: [{
        id: null, parent_id: null, slug: isNewArrivals ? "new-arrivals" : "all",
        name: (isNewArrivals
          ? { uk: "Нові надходження", ru: "Новые поступления", en: "New arrivals" }
          : { uk: "Усі запчастини", ru: "Все запчасти", en: "All parts" })[locale],
      }] }
      : isDirection
      ? { rows: [{ id: null, parent_id: null, slug: direction.slug, name: !subgroup && navigationGroup ? navigationGroup.name : direction.name }] }
      : useCustomerTaxonomy
      ? (isVirtualOther
        ? { rows: [{
          id: null,
          parent_id: null,
          slug: OTHER_CATEGORY.slug,
          name: otherCategoryName(locale),
        }] }
        : await db.query(`
        SELECT
          category.id,
          category.parent_id,
          category.slug,
          COALESCE(translation.name, category.slug) AS name,
          parent.slug AS parent_slug,
          COALESCE(parent_translation.name, parent.slug) AS parent_name
        FROM customer_categories category
        LEFT JOIN customer_category_translations translation
          ON translation.category_id = category.id
         AND translation.language_code = $2
        LEFT JOIN customer_categories parent
          ON parent.id = category.parent_id
         AND parent.status = 'ACTIVE'
         AND parent.is_active = TRUE
        LEFT JOIN customer_category_translations parent_translation
          ON parent_translation.category_id = parent.id
         AND parent_translation.language_code = $2
        WHERE category.slug = $1
          AND category.status = 'ACTIVE'
          AND category.is_active = TRUE
        LIMIT 1`, [slug, locale]))
      : await db.query(`
        SELECT c.*, p.slug AS parent_slug, p.name AS parent_name, p.name_uk AS parent_name_uk,
               p.name_ru AS parent_name_ru, p.name_en AS parent_name_en
        FROM categories c LEFT JOIN categories p ON p.id = c.parent_id
        WHERE c.slug = $1 AND c.is_active = TRUE LIMIT 1`, [slug]);
    const row = categoryResult.rows[0];
    if (!row) return null;
    const categoryName = isGlobalListing || useCustomerTaxonomy
      ? row.name
      : localizedName(row, locale);
    const parentName = useCustomerTaxonomy
      ? row.parent_name
      : localizedName({
        name: row.parent_name,
        name_uk: row.parent_name_uk,
        name_ru: row.parent_name_ru,
        name_en: row.parent_name_en,
      }, locale);
    const limit = 24;
    const normalizedQuery = catalogQuery(query);
    const normalizedArticleQuery = normalizedQuery.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const normalizedAvailability = isNewArrivals ? "available" : catalogAvailability(availability);
    let normalizedMinPrice = catalogPrice(minPrice);
    let normalizedMaxPrice = catalogPrice(maxPrice);
    if (normalizedMinPrice !== null && normalizedMaxPrice !== null && normalizedMinPrice > normalizedMaxPrice) {
      [normalizedMinPrice, normalizedMaxPrice] = [normalizedMaxPrice, normalizedMinPrice];
    }
    const normalizedSort = isNewArrivals ? "default" : catalogSort(sort);
    const discountPercent = Number(pricingContext?.discountPercent) || 0;
    const isVip = pricingContext?.isVip === true;
    const orderSql = isNewArrivals ? "arrival.published_at DESC, p.id DESC" : ({
      default: `CASE WHEN filtered.has_available_offer THEN 0 ELSE 1 END,
        CASE WHEN EXISTS (SELECT 1 FROM product_images pi_order WHERE pi_order.product_id=p.id) THEN 0 ELSE 1 END,
        filtered.display_name, p.article`,
      price_asc: "filtered.minimum_available_price ASC NULLS LAST, filtered.display_name, p.article",
      price_desc: "filtered.minimum_available_price DESC NULLS LAST, filtered.display_name, p.article",
      name_asc: "filtered.display_name, p.article",
    }[normalizedSort] + (isGlobalListing ? ", p.id" : ""));
    // Exclude the same accessory tree used by public navigation before counting
    // and pagination. Never infer merchandise from an article prefix.
    const accessoryScopeSql = !isPartsListing ? "" : useCustomerTaxonomy
      ? `accessory_scope AS (
          SELECT id FROM customer_categories
          WHERE slug='accessories' AND status='ACTIVE' AND is_active=TRUE
          UNION ALL
          SELECT child.id FROM customer_categories child
          JOIN accessory_scope parent ON child.parent_id=parent.id
          WHERE child.status='ACTIVE' AND child.is_active=TRUE
        ),
        accessory_product_ids AS MATERIALIZED (
          SELECT DISTINCT membership.product_id
          FROM accessory_scope scope
          JOIN product_customer_categories membership ON membership.customer_category_id=scope.id
          WHERE membership.is_primary=TRUE
            AND membership.approval_status IN ('AUTO_APPROVED','MANUAL_APPROVED')
        ),`
      : `accessory_scope AS (
          SELECT id FROM categories WHERE slug='mb-accessories-b' AND is_active=TRUE
          UNION ALL
          SELECT child.id FROM categories child
          JOIN accessory_scope parent ON child.parent_id=parent.id
          WHERE child.is_active=TRUE
        ),
        accessory_product_ids AS MATERIALIZED (
          SELECT DISTINCT assignment.product_id
          FROM accessory_scope scope
          JOIN product_categories assignment ON assignment.category_id=scope.id
          WHERE assignment.assignment_source='MANUAL'
            OR (assignment.assignment_source='AUTO_RULE' AND NOT EXISTS (
              SELECT 1 FROM product_categories manual_assignment
              WHERE manual_assignment.product_id=assignment.product_id
                AND manual_assignment.assignment_source='MANUAL'
                AND NOT category_is_within_tree(manual_assignment.category_id,'mb-accessories-b')
            ))
            OR (assignment.assignment_source='ACCESSORY_RULE' AND NOT EXISTS (
              SELECT 1 FROM product_categories manual_assignment
              WHERE manual_assignment.product_id=assignment.product_id
                AND manual_assignment.assignment_source='MANUAL'
                AND category_is_within_tree(manual_assignment.category_id,'mb-accessories-b')
            ))
        ),`;
    const categoryProductScopeSql = isGlobalListing
      ? `${accessoryScopeSql}category_product_ids AS MATERIALIZED (
          SELECT product.id AS product_id
          FROM products product
          WHERE product.is_active = TRUE AND $1::integer IS NULL
            ${isPartsListing ? `AND NOT EXISTS (
              SELECT 1 FROM accessory_product_ids accessory
              WHERE accessory.product_id=product.id
            )` : ""}
            ${isNewArrivals ? `AND EXISTS (
              SELECT 1 FROM product_arrival_state arrival
              WHERE arrival.product_id=product.id AND arrival.in_stock=TRUE
                AND arrival.published_at>CURRENT_TIMESTAMP-INTERVAL '14 days'
                AND arrival.published_at<=CURRENT_TIMESTAMP
            ) AND maka_arrival_has_photo(product.id)` : ""}
        )`
      : isDirection
      ? `category_scope AS (
          SELECT id FROM customer_categories
          WHERE id = ANY($1::integer[]) AND status = 'ACTIVE' AND is_active = TRUE
            ${excludeFromDirection("")}
          UNION ALL
          SELECT child.id FROM customer_categories child
          JOIN category_scope parent ON child.parent_id = parent.id
          WHERE child.status = 'ACTIVE' AND child.is_active = TRUE
            ${excludeFromDirection("child")}
        ),
        category_product_ids AS MATERIALIZED (
          SELECT DISTINCT membership.product_id
          FROM category_scope scope
          JOIN product_customer_categories membership
            ON membership.customer_category_id = scope.id
          WHERE membership.is_primary = TRUE
            AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
        )`
      : isVirtualOther
      ? `category_product_ids AS MATERIALIZED (
          SELECT product.id AS product_id
          FROM products product
          WHERE product.is_active = TRUE
            AND $1::integer IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM product_customer_categories membership
              WHERE membership.product_id = product.id
                AND membership.is_primary = TRUE
                AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
            )
        )`
      : useCustomerTaxonomy
        ? `category_scope AS (
          SELECT id
          FROM customer_categories
          WHERE id = $1
            AND status = 'ACTIVE'
            AND is_active = TRUE
          UNION ALL
          SELECT child.id
          FROM customer_categories child
          JOIN category_scope parent ON child.parent_id = parent.id
          WHERE child.status = 'ACTIVE'
            AND child.is_active = TRUE
        ),
        category_product_ids AS MATERIALIZED (
          SELECT DISTINCT membership.product_id
          FROM category_scope scope
          JOIN product_customer_categories membership
            ON membership.customer_category_id = scope.id
          WHERE membership.is_primary = TRUE
            AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
        )`
        : `category_scope AS (
          SELECT id
          FROM categories
          WHERE id = $1 AND is_active = TRUE
          UNION ALL
          SELECT child.id
          FROM categories child
          JOIN category_scope parent ON child.parent_id = parent.id
          WHERE child.is_active = TRUE
        ),
        category_product_ids AS MATERIALIZED (
          SELECT DISTINCT assignment.product_id
          FROM category_scope scope
          JOIN product_categories assignment
            ON assignment.category_id = scope.id
          WHERE assignment.assignment_source = 'MANUAL'
            OR (
              assignment.assignment_source = 'AUTO_RULE'
              AND NOT EXISTS (
                SELECT 1
                FROM product_categories manual_assignment
                WHERE manual_assignment.product_id = assignment.product_id
                  AND manual_assignment.assignment_source = 'MANUAL'
                  AND NOT category_is_within_tree(
                    manual_assignment.category_id,
                    'mb-accessories-b'
                  )
              )
            )
            OR (
              assignment.assignment_source = 'ACCESSORY_RULE'
              AND NOT EXISTS (
                SELECT 1
                FROM product_categories manual_assignment
                WHERE manual_assignment.product_id = assignment.product_id
                  AND manual_assignment.assignment_source = 'MANUAL'
                  AND category_is_within_tree(
                    manual_assignment.category_id,
                    'mb-accessories-b'
                  )
              )
            )
        )`;
    const filteredProductsSql = `
      WITH RECURSIVE ${categoryProductScopeSql},
      product_metrics AS (
        SELECT p.id,
          COALESCE(requested_translation.name, default_translation.name, p.name) AS display_name,
          CASE
            WHEN requested_translation.name IS NOT NULL THEN requested_translation.provider
            WHEN default_translation.name IS NOT NULL THEN default_translation.provider
            WHEN EXISTS (
              SELECT 1 FROM product_translations manual_name
              WHERE manual_name.product_id=p.id AND manual_name.provider='MANUAL'
                AND manual_name.name=p.name
            ) THEN 'MANUAL'
            ELSE NULL
          END AS name_provider,
          COALESCE(offer_metrics.has_available_offer,FALSE) AS has_available_offer,
          offer_metrics.minimum_available_price
        FROM category_product_ids category_product
        JOIN products p
          ON p.id = category_product.product_id
        LEFT JOIN product_translations requested_translation
          ON requested_translation.product_id=p.id AND requested_translation.language_code=$2
        LEFT JOIN LATERAL (
          SELECT sl.code FROM site_languages sl
          WHERE sl.is_public_enabled=TRUE AND sl.is_default=TRUE
          ORDER BY sl.sort_order,sl.code LIMIT 1
        ) default_language ON TRUE
        LEFT JOIN product_translations default_translation
          ON default_translation.product_id=p.id
          AND default_translation.language_code=default_language.code
        LEFT JOIN LATERAL (
          SELECT TRUE AS has_available_offer,
            MIN(ranked.customer_price) FILTER (
              WHERE ranked.is_commercial
                AND (NOT ranked.priority_applies OR ranked.priority_rank=1)
            ) AS minimum_available_price
          FROM (
            SELECT priced.*,
              (BOOL_OR(priced.warehouse_priority_enabled) OVER source_group
                AND BOOL_AND(priced.warehouse_priority IS NOT NULL) OVER source_group
                AND COUNT(*) OVER source_group > 1) AS priority_applies,
              ROW_NUMBER() OVER (
                PARTITION BY priced.source_key
                ORDER BY CASE WHEN priced.is_commercial THEN 0 ELSE 1 END,
                  priced.warehouse_priority ASC NULLS LAST,
                  priced.customer_price ASC NULLS LAST,
                  priced.id
              ) AS priority_rank
            FROM (
              SELECT candidates.*,
                (candidates.remaining_quantity>0 AND candidates.customer_price>0)
                  AS is_commercial
              FROM (
                SELECT po.id,
                  COALESCE('supplier:'||COALESCE(po.supplier_id,w.supplier_id)::text,
                    'warehouse:'||w.id::text, 'offer:'||po.id::text) AS source_key,
                  COALESCE(s.warehouse_priority_enabled,FALSE) AS warehouse_priority_enabled,
                  CASE WHEN w.priority>0 THEN w.priority END AS warehouse_priority,
                  GREATEST(po.quantity-COALESCE(reservations.reserved_quantity,0),0)
                    AS remaining_quantity,
                  CASE WHEN effective_price.retail_price>0
                    AND (po.minimum_sale_price IS NULL OR po.minimum_sale_price>=0)
                    THEN CASE WHEN $9::boolean
                      THEN ROUND(COALESCE(po.minimum_sale_price,effective_price.retail_price)::numeric,2)
                      ELSE GREATEST(
                        ROUND((ROUND(effective_price.retail_price::numeric,2)*(1-$8::numeric/100))::numeric,2),
                        ROUND(COALESCE(po.minimum_sale_price,effective_price.retail_price)::numeric,2)
                      ) END
                  END AS customer_price
            FROM product_offers po
            LEFT JOIN warehouses w ON w.id=po.warehouse_id
            LEFT JOIN suppliers s ON s.id=COALESCE(po.supplier_id,w.supplier_id)
            CROSS JOIN LATERAL (
              SELECT CASE WHEN po.price_mode='MANUAL' AND po.manual_retail_price IS NOT NULL
                THEN po.manual_retail_price ELSE po.retail_price END AS retail_price
            ) effective_price
            LEFT JOIN LATERAL (
              SELECT COALESCE(SUM(sr.quantity),0) AS reserved_quantity
              FROM stock_reservations sr
              WHERE sr.product_offer_id=po.id
                AND (sr.status='ORDER_PENDING' OR (sr.status='ACTIVE'
                  AND (sr.order_id IS NOT NULL OR sr.reserved_until IS NULL
                    OR sr.reserved_until>CURRENT_TIMESTAMP)))
            ) reservations ON TRUE
            WHERE po.product_id=p.id AND po.is_available=TRUE AND po.is_hidden=FALSE
              AND po.quantity>0
              AND (w.id IS NULL OR w.is_active=TRUE)
              AND (s.id IS NULL OR s.is_active=TRUE)
              ${isNewArrivals ? `AND CASE
                WHEN UPPER(BTRIM(COALESCE(s.type, ''))) = 'OWN' THEN TRUE
                WHEN UPPER(BTRIM(COALESCE(s.type, ''))) = 'PARTNER' THEN FALSE
                WHEN UPPER(BTRIM(COALESCE(w.type, ''))) = 'OWN' THEN TRUE
                WHEN UPPER(BTRIM(COALESCE(w.type, ''))) = 'SUPPLIER' THEN FALSE
                ELSE UPPER(BTRIM(COALESCE(po.source_type, ''))) NOT IN ('SUPPLIER', 'SUPPLIER_ORDER')
              END` : ""}
              ) candidates
            ) priced
            WINDOW source_group AS (PARTITION BY priced.source_key)
          ) ranked
          HAVING COUNT(*) FILTER (
            WHERE ranked.is_commercial
              AND (NOT ranked.priority_applies OR ranked.priority_rank=1)
          )>0
        ) offer_metrics ON TRUE
        WHERE p.is_active=TRUE
          AND (
            NULLIF($3::text,'') IS NULL
            OR POSITION(LOWER($3) IN LOWER(COALESCE(requested_translation.name,default_translation.name,p.name)))>0
            OR POSITION(LOWER($3) IN LOWER(p.article))>0
            OR (NULLIF($4::text,'') IS NOT NULL AND POSITION($4 IN p.article_normalized)>0)
          )
      ),
      filtered_products AS (
        SELECT * FROM product_metrics
        WHERE ($5::text='all'
          OR ($5::text='available' AND has_available_offer)
          OR ($5::text='unavailable' AND NOT has_available_offer))
          AND ($6::numeric IS NULL OR minimum_available_price >= $6::numeric)
          AND ($7::numeric IS NULL OR minimum_available_price <= $7::numeric)
      )
    `;
    const filterParameters = [isGlobalListing ? null : isDirection ? directionScopeIds : isVirtualOther ? null : row.id, locale, normalizedQuery, normalizedArticleQuery,
      normalizedAvailability, normalizedMinPrice, normalizedMaxPrice, discountPercent, isVip];
    const [productResult, childrenResult] = await Promise.all([
      db.query(`${filteredProductsSql}
      SELECT p.id, p.article, p.article_normalized, p.primary_image_alias,
             ${isNewArrivals ? "arrival.received_at AS arrival_received_at, arrival.published_at AS arrival_published_at," : ""}
             filtered.display_name AS name,
             filtered.name_provider,
             COUNT(*) OVER()::integer AS filtered_count,
             b.name AS brand_name,
             pm.name AS manufacturer,
             (SELECT pi.url FROM product_images pi WHERE pi.product_id=p.id
               ORDER BY pi.priority,pi.id LIMIT 1) AS image_url,
             ARRAY(
               SELECT pi.url
               FROM product_images pi
               WHERE pi.product_id = p.id
               ORDER BY pi.priority, pi.id
             ) AS image_urls,
             ARRAY(
               SELECT ${PublicProductImageService.sql("pi")}
               FROM product_images pi
               WHERE pi.product_id = p.id
               ORDER BY pi.priority, pi.id
             ) AS image_variants
      FROM filtered_products filtered
      JOIN products p ON p.id=filtered.id
      ${isNewArrivals ? "JOIN product_arrival_state arrival ON arrival.product_id=p.id" : ""}
      LEFT JOIN brands b ON b.id = p.brand_id
      LEFT JOIN part_manufacturers pm ON pm.id = p.manufacturer_id
      ORDER BY ${orderSql}
      LIMIT $10 OFFSET $11`, [...filterParameters, limit, (normalizedPage - 1) * limit]),
      isGlobalListing
        ? Promise.resolve({ rows: [] })
        : isDirection
        ? Promise.resolve({ rows: direction.subgroups.map((item) => ({
          ...item, product_count: item.productCount,
        })) })
        : isVirtualOther
        ? Promise.resolve({ rows: [] })
        : useCustomerTaxonomy
          ? db.query(`
        WITH RECURSIVE direct_children AS (
          SELECT id
          FROM customer_categories
          WHERE parent_id = $1
            AND status = 'ACTIVE'
            AND is_active = TRUE
        ),
        child_scope(root_child_id, category_id) AS (
          SELECT id, id FROM direct_children
          UNION ALL
          SELECT scope.root_child_id, child.id
          FROM child_scope scope
          JOIN customer_categories child
            ON child.parent_id = scope.category_id
            AND child.status = 'ACTIVE'
            AND child.is_active = TRUE
        ),
        scoped_assignments AS MATERIALIZED (
          SELECT scope.root_child_id,
                 membership.product_id
          FROM child_scope scope
          JOIN product_customer_categories membership
            ON membership.customer_category_id = scope.category_id
          WHERE membership.is_primary = TRUE
            AND membership.approval_status IN ('AUTO_APPROVED', 'MANUAL_APPROVED')
        ),
        child_counts AS (
          SELECT assignment.root_child_id,
                 COUNT(DISTINCT assignment.product_id)::integer AS product_count
          FROM scoped_assignments assignment
          JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
          GROUP BY assignment.root_child_id
        )
        SELECT
          child.id,
          child.slug,
          COALESCE(translation.name, child.slug) AS name,
          COALESCE(child_counts.product_count, 0)::integer AS product_count
        FROM customer_categories child
        LEFT JOIN customer_category_translations translation
          ON translation.category_id = child.id
         AND translation.language_code = $2
        LEFT JOIN child_counts ON child_counts.root_child_id = child.id
        WHERE child.parent_id = $1
          AND child.status = 'ACTIVE'
          AND child.is_active = TRUE
        ORDER BY child.sort_order, child.id
      `, [row.id, locale])
          : db.query(`
        WITH RECURSIVE direct_children AS (
          SELECT id
          FROM categories
          WHERE parent_id = $1 AND is_active = TRUE
        ),
        child_scope(root_child_id, category_id) AS (
          SELECT id, id FROM direct_children
          UNION ALL
          SELECT scope.root_child_id, child.id
          FROM child_scope scope
          JOIN categories child
            ON child.parent_id = scope.category_id
            AND child.is_active = TRUE
        ),
        scoped_assignments AS MATERIALIZED (
          SELECT scope.root_child_id,
                 assignment.product_id
          FROM child_scope scope
          JOIN product_categories assignment
            ON assignment.category_id = scope.category_id
          WHERE assignment.assignment_source = 'MANUAL'
            OR (
              assignment.assignment_source = 'AUTO_RULE'
              AND NOT EXISTS (
                SELECT 1
                FROM product_categories manual_assignment
                WHERE manual_assignment.product_id = assignment.product_id
                  AND manual_assignment.assignment_source = 'MANUAL'
                  AND NOT category_is_within_tree(
                    manual_assignment.category_id,
                    'mb-accessories-b'
                  )
              )
            )
            OR (
              assignment.assignment_source = 'ACCESSORY_RULE'
              AND NOT EXISTS (
                SELECT 1
                FROM product_categories manual_assignment
                WHERE manual_assignment.product_id = assignment.product_id
                  AND manual_assignment.assignment_source = 'MANUAL'
                  AND category_is_within_tree(
                    manual_assignment.category_id,
                    'mb-accessories-b'
                  )
              )
            )
        ),
        child_counts AS (
          SELECT assignment.root_child_id,
                 COUNT(DISTINCT assignment.product_id)::integer AS product_count
          FROM scoped_assignments assignment
          JOIN products product ON product.id = assignment.product_id AND product.is_active = TRUE
          GROUP BY assignment.root_child_id
        )
        SELECT
          child.id,
          child.slug,
          child.name,
          child.name_uk,
          child.name_ru,
          child.name_en,
          COALESCE(child_counts.product_count, 0)::integer AS product_count
        FROM categories child
        LEFT JOIN child_counts ON child_counts.root_child_id = child.id
        WHERE child.parent_id = $1
          AND child.is_active = TRUE
        ORDER BY child.sort_order, child.id
      `, [row.id]),
    ]);

    let total =
      Number(
        productResult.rows[0]
          ?.filtered_count || 0
      );

    if (
      productResult.rows.length === 0 &&
      normalizedPage > 1
    ) {
      const countResult =
        await db.query(
          `${filteredProductsSql}
          SELECT COUNT(*)::integer AS count
          FROM filtered_products`,
          filterParameters
        );

      total =
        Number(
          countResult.rows[0]
            ?.count || 0
        );
    }

    const pages = Math.max(1, Math.ceil(total / limit));
    if (normalizedPage > pages) return null;

    const productRows =
      productResult.rows.map((row) => {
        const product = { ...row };
        delete product.filtered_count;
        return product;
      });

    const offersByProductId =
      await OfferService.getOffersByProductIds(
        productRows.map(
          (product) => Number(product.id)
        ),
        pricingContext,
        locale,
        availabilityContext
      );

    const products = productRows.map((product) => {
      const name = publicProductName(product.name, product.name_provider);
      const image = ProductPlaceholderService.getProductImage({
        ...product,
        name,
        category: categoryName,
        imageUrl: product.image_url,
        imageUrls: product.image_urls,
        imageVariants: product.image_variants,
      });
      const offers = offersByProductId.get(Number(product.id)) || [];
      const publicOffers = isNewArrivals
        ? eligiblePublicOffers(offers).filter((offer) => offer.sourceType === "OWN_STOCK")
        : offers;
      const { arrival_received_at: receivedAt, arrival_published_at: publishedAt, ...publicProduct } = product;
      return {
        ...publicProduct,
        ...(isNewArrivals ? { arrivedAt: new Date(receivedAt).toISOString(), publishedAt: new Date(publishedAt).toISOString() } : {}),
        name,
        image_url: image.imageUrl,
        image_urls: image.imageUrls,
        image_variant: image.imageVariant,
        image_variants: image.imageVariants,
        hasRealImage: image.hasRealImage,
        isPlaceholder: image.isPlaceholder,
        offers: publicOffers.map(publicCatalogOffer),
      };
    });
    return {
      category: {
        ...(row.id === null ? {} : { id: Number(row.id) }),
        slug: row.slug,
        name: categoryName,
        ...(isGlobalListing ? { isVirtual: true } : useCustomerTaxonomy ? { isVirtual: isVirtualOther } : {}),
        ...(isDirection ? { isDirection: true, rootSlugs: direction.rootSlugs,
          selectedSubgroup: navigationGroup?.slug || subgroup?.slug || null } : {}),
        parent: row.parent_id ? {
          slug: row.parent_slug,
          name: parentName,
        } : null,
        children: childrenResult.rows
          .filter((child) => Number(child.product_count) > 0)
          .map((child) => ({
            id: Number(child.id),
            slug: child.slug,
            name: useCustomerTaxonomy
              ? child.name
              : localizedName(child, locale),
            productCount: Number(child.product_count),
            ...(isDirection ? { depth: child.depth, rootSlug: child.rootSlug } : {}),
          })),
      },
      products,
      pagination: { page: normalizedPage, pageSize: limit, total, pages },
      filters: {
        query: normalizedQuery,
        availability: normalizedAvailability,
        minPrice: normalizedMinPrice,
        maxPrice: normalizedMaxPrice,
        sort: normalizedSort,
      },
    };
  },

  getProducts(options = {}, db = pool) {
    return this.getCategoryProducts({ ...options, listing: "all", directionSlug: null, subgroupSlug: null }, db);
  },

  getNewArrivals(options = {}, db = pool) {
    // A committed restock starts an arrival; photo publication starts its 14 days.
    return this.getCategoryProducts({ ...options, listing: "new-arrivals", directionSlug: null,
      subgroupSlug: null, availability: "available", sort: "default" }, db);
  },
};
