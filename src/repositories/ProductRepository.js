import { pool } from "../config/db.js";
import { normalizeProductName } from "../services/ProductNameService.js";
import { calculatePriceChangePercent } from "../services/ImportPolicyService.js";
import { ReturnPolicyService } from "../services/ReturnPolicyService.js";

export const ProductRepository = {
  async findByNormalizedArticle(articleNormalized) {
    const sql = `
      SELECT
          p.id,
          p.article,
          p.article_normalized,
          p.name,

          vb.name AS vehicle_brand,
          COALESCE(
            b.name,
            pm.name
          ) AS manufacturer,
          pt.name AS product_type

      FROM products p

      LEFT JOIN brands b
             ON b.id = p.brand_id

      LEFT JOIN vehicle_brands vb
             ON vb.id = p.vehicle_brand_id

      LEFT JOIN part_manufacturers pm
             ON pm.id = p.manufacturer_id

      LEFT JOIN product_types pt
             ON pt.id = p.product_type_id

      WHERE p.article_normalized = $1

      LIMIT 1;
    `;

    const result = await pool.query(sql, [articleNormalized]);

    return result.rows[0] ?? null;
  },
  
  async findOffersByProductIds(productIds, availabilityContext = null, db = pool) {
    const normalizedProductIds = [
      ...new Set(
        (productIds || [])
          .map((productId) => Number(productId))
          .filter((productId) => Number.isInteger(productId) && productId > 0)
      ),
    ];

    if (normalizedProductIds.length === 0) {
      return [];
    }

    const availabilityUserId = Number.isInteger(Number(availabilityContext?.userId))
      && Number(availabilityContext.userId) > 0
      ? Number(availabilityContext.userId)
      : null;
    const availabilityCartId = Number.isInteger(Number(availabilityContext?.cartId))
      && Number(availabilityContext.cartId) > 0
      ? Number(availabilityContext.cartId)
      : null;

    const sql = `
      SELECT
        po.id,
        po.product_id,
        po.warehouse_id,
        po.supplier_id,

        COALESCE(
          po.supplier_id,
          w.supplier_id
        ) AS effective_supplier_id,

        GREATEST(
          po.quantity - COALESCE(reservations.reserved_quantity, 0),
          0
        ) AS quantity,
        po.quantity AS stock_quantity,
        COALESCE(reservations.reserved_quantity, 0)
          AS reserved_quantity,
        COALESCE(reservations.own_reserved_quantity, 0)
          AS own_reserved_quantity,
        reservations.own_reserved_until,
        po.purchase_price,

        po.retail_price
          AS automatic_retail_price,

        po.manual_retail_price,
        po.minimum_sale_price,
        po.price_mode,

        CASE
          WHEN
            po.price_mode = 'MANUAL'
            AND po.manual_retail_price
              IS NOT NULL
          THEN po.manual_retail_price

          ELSE po.retail_price
        END AS retail_price,

        po.delivery_days,
        po.source_type,
        po.is_available,
        po.is_hidden,
        po.return_policy_override AS offer_return_policy_override,
        p.return_policy_override AS product_return_policy_override,
        w.return_policy_override AS warehouse_return_policy_override,

        w.name AS warehouse_name,
        w.city AS warehouse_city,
        w.type AS warehouse_type,
        w.priority AS warehouse_priority,
        w.is_active AS warehouse_active,

        s.name AS supplier_name,
        s.type AS supplier_type,
        s.warehouse_priority_enabled

      FROM product_offers po

      JOIN products p
        ON p.id = po.product_id

      LEFT JOIN warehouses w
        ON w.id = po.warehouse_id

      LEFT JOIN suppliers s
        ON s.id = COALESCE(
          po.supplier_id,
          w.supplier_id
        )

      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(sr.quantity) FILTER (
            WHERE sr.status = 'ORDER_PENDING'
              OR (
                sr.status = 'ACTIVE'
                AND (
                  sr.order_id IS NOT NULL
                  OR sr.reserved_until IS NULL
                  OR sr.reserved_until > CURRENT_TIMESTAMP
                )
              )
          ), 0) AS reserved_quantity,
          COALESCE(SUM(sr.quantity) FILTER (
            WHERE sr.status = 'ACTIVE'
              AND sr.order_id IS NULL
              AND sr.reserved_until > CURRENT_TIMESTAMP
              AND cs.status = 'ACTIVE'
              AND cs.expires_at > CURRENT_TIMESTAMP
              AND (
                ($2::integer IS NOT NULL AND cs.user_id = $2)
                OR ($3::integer IS NOT NULL AND sr.cart_id = $3)
              )
          ), 0) AS own_reserved_quantity,
          MAX(sr.reserved_until) FILTER (
            WHERE sr.status = 'ACTIVE'
              AND sr.order_id IS NULL
              AND sr.reserved_until > CURRENT_TIMESTAMP
              AND cs.status = 'ACTIVE'
              AND cs.expires_at > CURRENT_TIMESTAMP
              AND (
                ($2::integer IS NOT NULL AND cs.user_id = $2)
                OR ($3::integer IS NOT NULL AND sr.cart_id = $3)
              )
          ) AS own_reserved_until
        FROM stock_reservations sr
        LEFT JOIN checkout_sessions cs
          ON cs.id = sr.checkout_session_id
        WHERE sr.product_offer_id = po.id
      ) reservations ON TRUE

      WHERE po.product_id = ANY($1::integer[])
        AND po.is_available = TRUE
        AND po.is_hidden = FALSE
        AND po.quantity > 0

        AND (
          w.id IS NULL
          OR w.is_active = TRUE
        )

        AND (
          s.id IS NULL
          OR s.is_active = TRUE
        )

      ORDER BY
        po.product_id,

        CASE
          WHEN s.type = 'OWN'
            OR (
              s.id IS NULL
              AND po.source_type =
                'OWN_STOCK'
            )
          THEN 1
          ELSE 2
        END,

        s.name NULLS FIRST,
        w.priority ASC NULLS LAST,

        CASE
          WHEN
            po.price_mode = 'MANUAL'
            AND po.manual_retail_price
              IS NOT NULL
          THEN po.manual_retail_price

          ELSE po.retail_price
        END ASC NULLS LAST,

        po.id;
    `;

    const result =
      await db.query(
        sql,
        [normalizedProductIds, availabilityUserId, availabilityCartId]
      );

    return result.rows;
  },

  async findOffersByProductId(productId, availabilityContext = null) {
    return ProductRepository.findOffersByProductIds([
      productId,
    ], availabilityContext);
  },

async findMercedesFamilyByBase(articleBase) {
  const sql = `
    SELECT
      p.id,
      p.article,
      p.article_normalized,
      p.article_base,
      p.article_suffix,
      p.article_suffix_length,
      p.variant_type,
      p.name,

      COALESCE(
        b.name,
        pm.name
      ) AS manufacturer,
      pt.name AS product_type

    FROM products p

    LEFT JOIN brands b
      ON b.id = p.brand_id

    LEFT JOIN part_manufacturers pm
      ON pm.id = p.manufacturer_id

    LEFT JOIN product_types pt
      ON pt.id = p.product_type_id

    WHERE p.article_base = $1
      AND p.is_active = TRUE

    ORDER BY
      CASE p.variant_type
        WHEN 'BASE' THEN 1
        WHEN 'SAME' THEN 2
        WHEN 'VARIANT' THEN 3
        ELSE 4
      END,
      p.article;
  `;

  const result = await pool.query(sql, [articleBase]);

  return result.rows;
},
async findRelatedProducts(productId, relationType) {
  const sql = `
    SELECT
      p.id,
      p.article,
      p.article_normalized,
      p.name,
      COALESCE(
        b.name,
        pm.name
      ) AS manufacturer,
      pt.name AS product_type,
      pr.relation_type

    FROM product_relations pr

    JOIN products p
      ON p.id = pr.related_product_id

    LEFT JOIN brands b
      ON b.id = p.brand_id

    LEFT JOIN part_manufacturers pm
      ON pm.id = p.manufacturer_id

    LEFT JOIN product_types pt
      ON pt.id = p.product_type_id

    WHERE pr.product_id = $1
      AND pr.relation_type = $2
      AND p.is_active = TRUE

    ORDER BY
      COALESCE(
        b.name,
        pm.name
      ),
      p.article;
  `;

  const result = await pool.query(sql, [productId, relationType]);

  return result.rows;
},
async findArticleNumberRelatedProducts(
  brandId,
  articleNormalized,
  linkType
) {
  if (!brandId || !articleNormalized) return [];

  const sql = `
    WITH related_numbers AS (
      SELECT target_brand_id AS brand_id,
             target_article_normalized AS article_normalized
      FROM article_number_links
      WHERE is_active = TRUE
        AND link_type = $3
        AND source_brand_id = $1
        AND source_article_normalized = $2

      UNION

      SELECT source_brand_id AS brand_id,
             source_article_normalized AS article_normalized
      FROM article_number_links
      WHERE is_active = TRUE
        AND link_type = 'ANALOG'
        AND $3 = 'ANALOG'
        AND target_brand_id = $1
        AND target_article_normalized = $2
    )
    SELECT p.id, p.brand_id, p.article, p.article_normalized, p.name,
      COALESCE(b.name, pm.name) AS manufacturer,
      pt.name AS product_type,
      $3::varchar AS relation_type
    FROM related_numbers rn
    JOIN products p ON p.brand_id = rn.brand_id
      AND p.article_normalized = rn.article_normalized
      AND p.is_active = TRUE
    LEFT JOIN brands b ON b.id = p.brand_id
    LEFT JOIN part_manufacturers pm ON pm.id = p.manufacturer_id
    LEFT JOIN product_types pt ON pt.id = p.product_type_id
    ORDER BY p.article;
  `;

  const result = await pool.query(sql, [brandId, articleNormalized, linkType]);
  return result.rows;
},
async findOfferById(
  id,
  db = pool
) {
  const sql = `
    SELECT
      po.id,
      po.product_id,
      po.warehouse_id,
      po.supplier_id,
      po.quantity,
      po.purchase_price,

      CASE
        WHEN po.price_mode = 'MANUAL'
          AND po.manual_retail_price IS NOT NULL
        THEN po.manual_retail_price
        ELSE po.retail_price
      END AS retail_price,

      po.minimum_sale_price,

      po.source_type,
      po.is_available,
      po.is_hidden,
      po.return_policy_override AS offer_return_policy_override,
      p.return_policy_override AS product_return_policy_override,
      w.return_policy_override AS warehouse_return_policy_override

    FROM product_offers po
    JOIN products p ON p.id = po.product_id
    LEFT JOIN warehouses w ON w.id = po.warehouse_id

    WHERE po.id = $1

    LIMIT 1;
  `;

  const result =
    await db.query(
      sql,
      [id]
    );

  if (!result.rows.length) {
    return null;
  }

  const offer = result.rows[0];
  const returnPolicy = ReturnPolicyService.resolveRow(offer);

  return {
    id:
      Number(offer.id),

    productId:
      Number(offer.product_id),

    warehouseId:
      offer.warehouse_id === null
        ? null
        : Number(offer.warehouse_id),

    supplierId:
      offer.supplier_id === null
        ? null
        : Number(offer.supplier_id),

    quantity:
      Number(offer.quantity),

    retailPrice:
      offer.retail_price === null
        ? null
        : Number(offer.retail_price),

    purchasePrice:
      offer.purchase_price === null
        ? null
        : Number(offer.purchase_price),
    minimumSalePrice: offer.minimum_sale_price === null ? null : Number(offer.minimum_sale_price),

    sourceType:
      offer.source_type,

    isAvailable:
      offer.is_available === true &&
      offer.is_hidden !== true &&
      Number(offer.quantity) > 0,

    returnPolicy,
    isReturnable: ReturnPolicyService.isReturnable(returnPolicy),
  };
},

async findOfferByIdForUpdate(
  id,
  db = pool
) {
  const sql = `
    SELECT
      po.id,
      po.product_id,
      po.warehouse_id,
      po.supplier_id,
      po.quantity,
      po.purchase_price,

      CASE
        WHEN po.price_mode = 'MANUAL'
          AND po.manual_retail_price IS NOT NULL
        THEN po.manual_retail_price
        ELSE po.retail_price
      END AS retail_price,

      po.minimum_sale_price,

      po.source_type,
      po.is_available,
      po.is_hidden,
      po.return_policy_override AS offer_return_policy_override,
      p.return_policy_override AS product_return_policy_override,
      w.return_policy_override AS warehouse_return_policy_override

    FROM product_offers po
    JOIN products p ON p.id = po.product_id
    LEFT JOIN warehouses w ON w.id = po.warehouse_id

    WHERE po.id = $1

    FOR UPDATE OF po;
  `;

  const result =
    await db.query(
      sql,
      [id]
    );

  if (!result.rows.length) {
    return null;
  }

  const offer = result.rows[0];
  const returnPolicy = ReturnPolicyService.resolveRow(offer);

  return {
    id:
      Number(offer.id),

    productId:
      Number(offer.product_id),

    warehouseId:
      offer.warehouse_id === null
        ? null
        : Number(offer.warehouse_id),

    supplierId:
      offer.supplier_id === null
        ? null
        : Number(offer.supplier_id),

    quantity:
      Number(offer.quantity),

    retailPrice:
      offer.retail_price === null
        ? null
        : Number(offer.retail_price),

    purchasePrice:
      offer.purchase_price === null
        ? null
        : Number(offer.purchase_price),

    minimumSalePrice:
      offer.minimum_sale_price === null
        ? null
        : Number(offer.minimum_sale_price),

    sourceType:
      offer.source_type,

    isAvailable:
      offer.is_available === true &&
      offer.is_hidden !== true &&
      Number(offer.quantity) > 0,

    returnPolicy,
    isReturnable: ReturnPolicyService.isReturnable(returnPolicy),
  };
},

async decreaseQuantityForSale(
  productOfferId,
  quantity,
  db = pool
) {
  const sql = `
    WITH locked_offer AS (
      SELECT
        id,
        quantity AS old_quantity
      FROM product_offers
      WHERE id = $1
      FOR UPDATE
    ),

    updated_offer AS (
      UPDATE product_offers po
      SET
  quantity = po.quantity - $2,
  is_available = (po.quantity - $2) > 0,
  updated_at = CURRENT_TIMESTAMP
      FROM locked_offer lo
      WHERE po.id = lo.id
        AND lo.old_quantity >= $2
      RETURNING
        po.*,
        lo.old_quantity
    )

    SELECT
      *,
      quantity AS new_quantity
    FROM updated_offer;
  `;

  const result = await db.query(sql, [
    productOfferId,
    quantity,
  ]);

  return result.rows[0] ?? null;
},
async findOfferForCheckoutForUpdate(productOfferId, db = pool) {
  const result = await db.query(`
    SELECT
      po.*,
      CASE WHEN po.price_mode = 'MANUAL' AND po.manual_retail_price IS NOT NULL
        THEN po.manual_retail_price ELSE po.retail_price END AS effective_retail_price,
      p.article,
      p.name,
      p.return_policy_override AS product_return_policy_override,
      w.type AS warehouse_type,
      w.is_active AS warehouse_active,
      w.return_policy_override AS warehouse_return_policy_override,
      s.type AS supplier_type,
      s.is_active AS supplier_active
    FROM product_offers po
    JOIN products p ON p.id = po.product_id
    LEFT JOIN warehouses w ON w.id = po.warehouse_id
    LEFT JOIN suppliers s ON s.id = COALESCE(po.supplier_id, w.supplier_id)
    WHERE po.id = $1
    FOR UPDATE OF po;
  `, [productOfferId]);
  return result.rows[0] ?? null;
},
async increaseQuantityForReturn(productOfferId, quantity, db = pool) {
  const result = await db.query(`WITH locked AS (
      SELECT id,quantity AS old_quantity FROM product_offers WHERE id=$1 FOR UPDATE
    ), updated AS (
      UPDATE product_offers po SET quantity=po.quantity+$2,is_available=TRUE,updated_at=CURRENT_TIMESTAMP
      FROM locked l WHERE po.id=l.id RETURNING po.*,l.old_quantity
    ) SELECT *,quantity AS new_quantity FROM updated`, [productOfferId,quantity]);
  return result.rows[0] || null;
},
async findByBrandAndArticle(
  brandId,
  articleNormalized,
  db = pool
) {

  const sql = `
    SELECT *
    FROM products
    WHERE brand_id = $1
      AND article_normalized = $2
    LIMIT 1;
  `;


  const result = await db.query(
    sql,
    [
      brandId,
      articleNormalized
    ]
  );


  return result.rows[0] ?? null;
},
async createProduct(
  {
    brandId,
    article,
    articleNormalized,
    name,
  },
  db = pool
) {

  const sql = `
    INSERT INTO products
    (
      brand_id,
      article,
      article_normalized,
      name
    )

    VALUES
    (
      $1,
      $2,
      $3,
      $4
    )

    RETURNING *;
  `;


  const result = await db.query(
    sql,
    [
      brandId,
      article,
      articleNormalized,
      normalizeProductName(name)
    ]
  );


  return result.rows[0];
},

async createOffer(
  {
    productId,
    warehouseId,
    supplierId = null,
    quantity,
    purchasePrice,
    retailPrice = null,
    minimumSalePrice = null,
    sourceType = "OWN_STOCK",
    lastImportQuantity = null,
  },
  db = pool
) {

  const sql = `
    INSERT INTO product_offers
    (
      product_id,
      warehouse_id,
      supplier_id,
      quantity,
      purchase_price,
      retail_price,
      minimum_sale_price,
      source_type,
      is_available,
      last_import_quantity,
      last_import_at,
      updated_at
    )

    VALUES
    (
      $1,
      $2,
      $3,
      $4::numeric,
      $5::numeric,
      $6::numeric,
      $7::numeric,
      $8,
      ($4::numeric > 0),
      $9::numeric,
      CASE WHEN $9::numeric IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
      CURRENT_TIMESTAMP
    )

    RETURNING *;
  `;


  const result = await db.query(
    sql,
    [
      productId,
      warehouseId,
      supplierId,
      quantity,
      purchasePrice,
      retailPrice,
      minimumSalePrice,
      sourceType,
      lastImportQuantity,
    ]
  );


  return result.rows[0];
},
async updateOfferStock(
  offerId,
  {
    quantity,
    purchasePrice,
    retailPrice = null,
    minimumSalePrice = null,
  },
  db = pool
) {

  // 1. Получаем старую цену
  const oldResult = await db.query(
    `
    SELECT
      id,
      product_id,
      purchase_price
    FROM product_offers
    WHERE id = $1
    FOR UPDATE;
    `,
    [
      offerId
    ]
  );


  if (!oldResult.rows.length) {
    return null;
  }


  const oldOffer = oldResult.rows[0];

  const oldPrice =
    oldOffer.purchase_price === null
      ? null
      : Number(oldOffer.purchase_price);



  // 2. Обновляем предложение
  const updateResult = await db.query(
    `
    UPDATE product_offers
    SET
      quantity = $2::numeric,
      purchase_price = $3::numeric,
      retail_price = $4::numeric,
      minimum_sale_price = $5::numeric,
      is_available = ($2::numeric > 0),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $1
    RETURNING *;
    `,
    [
      offerId,
      quantity,
      purchasePrice
      ,retailPrice
      ,minimumSalePrice
    ]
  );


  const updatedOffer =
    updateResult.rows[0];


  if (!updatedOffer) {
    return null;
  }



  // 3. Записываем изменение цены
  if (
    oldPrice !== null &&
    Number(oldPrice) !== Number(purchasePrice)
  ) {

    // Match the import report: a zero baseline has no percentage, and a
    // very small baseline must not overflow price_history.change_percent.
    const changePercent = calculatePriceChangePercent(oldPrice, purchasePrice);


    await db.query(
      `
      INSERT INTO price_history
      (
        product_id,
        product_offer_id,
        old_price,
        new_price,
        change_percent
      )

      VALUES
      (
        $1,
        $2,
        $3,
        $4,
        $5
      );
      `,
      [
        oldOffer.product_id,
        offerId,
        oldPrice,
        purchasePrice,
        changePercent
      ]
    );

  }


  return updatedOffer;
},
async updateOfferStockFromImport(
  offerId,
  {
    importedQuantity,
    purchasePrice,
    retailPrice = null,
    minimumSalePrice = null,
    preserveCommittedSales = false,
    sourceType = null,
  },
  db = pool
) {
  const result = await db.query(`
    WITH locked AS (
      SELECT id, product_id, quantity, last_import_quantity, purchase_price
      FROM product_offers
      WHERE id = $1
      FOR UPDATE
    ), calculated AS (
      SELECT
        locked.*,
        CASE
            WHEN $6::boolean THEN GREATEST(
              0,
              locked.quantity + (
                $2::numeric - COALESCE(locked.last_import_quantity, locked.quantity)
              )
            )
            ELSE $2::numeric
        END AS new_quantity
      FROM locked
    ), updated AS (
    UPDATE product_offers po
    SET quantity = c.new_quantity,
        purchase_price = $3::numeric,
        retail_price = $4::numeric,
        minimum_sale_price = $5::numeric,
        source_type = COALESCE($7, po.source_type),
        last_import_quantity = $2::numeric,
        last_import_at = CURRENT_TIMESTAMP,
        is_available = (c.new_quantity > 0),
        updated_at = CURRENT_TIMESTAMP
    FROM calculated c
    WHERE po.id = c.id
    RETURNING po.*, c.purchase_price AS old_purchase_price
    ), released_fulfilled_supplier_sales AS (
      UPDATE stock_reservations sr
      SET status = 'RELEASED', reserved_until = CURRENT_TIMESTAMP
      FROM orders o, updated u
      WHERE sr.order_id = o.id
        AND sr.product_offer_id = u.id
        AND sr.status = 'ORDER_PENDING'
        AND o.inventory_model = 'COMMIT_ON_SUBMIT'
        AND o.fulfillment_type = 'SUPPLIER_ORDER'
        AND o.status = 'COMPLETED'
        AND $6::boolean = FALSE
        AND $7::varchar = 'SUPPLIER'
      RETURNING sr.id
    )
    SELECT u.* FROM updated u
    CROSS JOIN (SELECT count(*) FROM released_fulfilled_supplier_sales) release_barrier;
  `, [
    offerId,
    importedQuantity,
    purchasePrice,
    retailPrice,
    minimumSalePrice,
    preserveCommittedSales,
    sourceType,
  ]);
  const updated = result.rows[0] ?? null;
  if (
    updated &&
    updated.old_purchase_price !== null &&
    Number(updated.old_purchase_price) !== Number(purchasePrice)
  ) {
    await db.query(`
      INSERT INTO price_history (
        product_id, product_offer_id, old_price, new_price, change_percent
      ) VALUES ($1,$2,$3,$4,$5);
    `, [
      updated.product_id,
      offerId,
      updated.old_purchase_price,
      purchasePrice,
      calculatePriceChangePercent(updated.old_purchase_price, purchasePrice),
    ]);
  }
  return updated;
},

async findOfferByProductAndWarehouse(
  productId,
  warehouseId,
  db = pool
) {


  const sql = `
    SELECT *
    FROM product_offers
    WHERE product_id = $1
      AND warehouse_id = $2;
  `;


  const result = await db.query(
    sql,
    [
      productId,
      warehouseId
    ]
  );


  return result.rows[0] ?? null;
},

  async disableMissingSupplierOffers(
    {
      warehouseId,
      activeOfferIds = [],
    },
    db = pool
  ) {
    const safeOfferIds =
      Array.from(
        new Set(
          activeOfferIds
            .map(
              (value) =>
                Number(value)
            )
            .filter(
              (value) =>
                Number.isInteger(value) &&
                value > 0
            )
        )
      );


    const result =
      await db.query(
        `
          UPDATE product_offers

          SET
            quantity = 0,
            is_available = FALSE,
            last_import_quantity = 0,
            last_import_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP

          WHERE warehouse_id = $1

            AND (
              COALESCE(quantity, 0) <> 0
              OR
              is_available IS DISTINCT FROM FALSE
              -- A sold-out offer can still remember a positive imported stock.
              -- Clear that baseline on absence so a later receipt is counted.
              OR COALESCE(last_import_quantity, 0) <> 0
            )

            AND NOT (
              id = ANY(
                $2::integer[]
              )
            )

          RETURNING id;
        `,
        [
          warehouseId,
          safeOfferIds,
        ]
      );


    return result.rows;
  },

};
