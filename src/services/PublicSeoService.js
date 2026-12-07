import { pool } from "../config/db.js";
import { isCustomerTaxonomyPublicEnabled } from "../config/featureFlags.js";
import { normalizeArticle } from "./articleEngine/normalize.js";
import { CustomerPricingService } from "./CustomerPricingService.js";
import {
  eligiblePublicOffers,
  OfferService,
  selectPrimaryPublicOffer,
} from "./OfferService.js";
import { ProductCardService } from "./ProductCardService.js";
import { PublicSearchPresenterService } from "./PublicSearchPresenterService.js";
import { ProductPlaceholderService } from "./ProductPlaceholderService.js";
import { EffectiveProductCategoryService } from "./EffectiveProductCategoryService.js";
import { publicProductName } from "./ProductNameService.js";
import { parsePublicPage } from "../utils/publicPagination.js";
import { PublicCatalogService } from "./PublicCatalogService.js";
import { PublicProductImageService } from "./PublicProductImageService.js";
import { primarySeoImageUrls } from './ProductPrimaryImageUrl.js';

const PUBLIC_LOCALES = new Set(["uk", "en", "ru"]);

function publicLocale(value) {
  const locale = String(value || "").trim().toLowerCase();
  return PUBLIC_LOCALES.has(locale) ? locale : "uk";
}

function brandSlugPart(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90) || "brand";
}

export function publicBrandSlug(name, id) {
  return `${brandSlugPart(name)}-${Number(id)}`;
}

function brandIdFromSlug(value) {
  const match = String(value || "").match(/-(\d+)$/);
  return match ? Number(match[1]) : null;
}

function localizedTranslation(translations, locale) {
  return translations.find((item) => item.languageCode === locale)
    || translations.find((item) => item.languageCode === "uk")
    || translations[0]
    || null;
}

function localizedCategoryName(row, locale, prefix = "") {
  if (!row) return null;
  if (locale === "en") return row[`${prefix}name_en`] || row[`${prefix}name`];
  if (locale === "ru") return row[`${prefix}name_ru`] || row[`${prefix}name`];
  return row[`${prefix}name_uk`] || row[`${prefix}name`];
}

export function mapPublicOffer(offer) {
  return {
    id: Number(offer.id),
    price: Number(offer.retailPrice),
    quantity: Number(offer.quantity),
    displayQuantity: offer.displayQuantity || String(offer.quantity),
    sourceLabel: offer.sourceLabel || null,
    sourceType: offer.sourceType || null,
    warehouseCity: offer.sourceType === "OWN_STOCK" ? offer.warehouseCity || null : null,
    deliveryDays: Number(offer.deliveryDays) || 0,
    availabilityText: offer.availabilityText,
    isAvailable: offer.isAvailable === true,
    availabilityStatus: offer.availabilityStatus || null,
    reservationExpiresAt: offer.reservationExpiresAt || null,
    isReturnable: offer.isReturnable !== false,
    returnPolicy: offer.returnPolicy,
  };
}

function mapRelatedProduct(item) {
  return {
    article: item.product.article,
    name: item.product.name || null,
    manufacturer: item.product.manufacturer || null,
  };
}

function mergeRelatedProducts(items, links) {
  const related = new Map();
  for (const item of items || []) {
    const mapped = mapRelatedProduct(item);
    related.set(normalizeArticle(mapped.article), mapped);
  }
  for (const link of links || []) {
    const key = normalizeArticle(link.article);
    if (!key || related.has(key)) continue;
    related.set(key, {
      article: link.article,
      name: null,
      manufacturer: link.manufacturer || null,
    });
  }
  return [...related.values()];
}

function publishedCategorySlugs(categories, customerTaxonomyEnabled) {
  return categories.flatMap((category) => (
    customerTaxonomyEnabled
      && (category.isVirtual || Number(category.productCount) <= 0)
  ) ? [] : [
    { slug: category.slug },
    ...publishedCategorySlugs(category.children || [], customerTaxonomyEnabled),
  ]);
}

export const PublicSeoService = {
  async getProduct({ article, locale: requestedLocale }, db = pool) {
    const normalized = normalizeArticle(article);
    if (!normalized) return null;

    const productResult = await db.query(`
      SELECT
        p.id,
        p.brand_id,
        b.id AS catalog_brand_id,
        b.name AS catalog_brand_name,
        b.is_active AS catalog_brand_is_active,
        p.article,
        p.article_normalized,
        p.article_no_prefix,
        p.primary_image_alias,
        p.name,
        p.updated_at,
        vb.name AS vehicle_brand,
        COALESCE(b.name, pm.name) AS manufacturer,
        pt.name AS product_type
      FROM products p
      LEFT JOIN brands b ON b.id = p.brand_id
      LEFT JOIN vehicle_brands vb ON vb.id = p.vehicle_brand_id
      LEFT JOIN part_manufacturers pm ON pm.id = p.manufacturer_id
      LEFT JOIN product_types pt ON pt.id = p.product_type_id
      WHERE p.is_active = TRUE
        AND (
          p.article_normalized = $1
          OR UPPER(REGEXP_REPLACE(p.article, '[^A-Za-z0-9]', '', 'g')) = $1
        )
      ORDER BY
        CASE WHEN p.article_normalized = $1 THEN 0 ELSE 1 END,
        p.id
      LIMIT 1
    `, [normalized]);

    const product = productResult.rows[0];
    if (!product) return null;

    const locale = publicLocale(requestedLocale);
    const [pricingContext, translationsResult, categoryResult, articleLinksResult, seoImagesResult] = await Promise.all([
      CustomerPricingService.getContext(null, db),
      db.query(`
        SELECT language_code, name, description, provider
        FROM product_translations
        WHERE product_id = $1
          AND language_code = ANY($2::varchar[])
        ORDER BY language_code
      `, [product.id, [...PUBLIC_LOCALES]]),
      EffectiveProductCategoryService.getPublicByProductId(product.id, db),
      db.query(`
        SELECT
          links.link_type,
          CASE
            WHEN links.source_brand_id = $1
              AND links.source_article_normalized = $2
            THEN links.target_article
            ELSE links.source_article
          END AS article,
          CASE
            WHEN links.source_brand_id = $1
              AND links.source_article_normalized = $2
            THEN target_brand.name
            ELSE source_brand.name
          END AS manufacturer
        FROM article_number_links links
        JOIN brands source_brand ON source_brand.id = links.source_brand_id
        JOIN brands target_brand ON target_brand.id = links.target_brand_id
        WHERE links.is_active = TRUE
          AND (
            (links.source_brand_id = $1 AND links.source_article_normalized = $2)
            OR (links.target_brand_id = $1 AND links.target_article_normalized = $2)
          )
        ORDER BY links.link_type, links.id
      `, [product.brand_id, product.article_normalized]),
      db.query(`
        SELECT COALESCE(
          NULLIF(BTRIM(pi.merchant_url_1500), ''),
          NULLIF(BTRIM(pi.original_url), '')
        ) AS image_url
        FROM product_images pi
        WHERE pi.product_id = $1
          AND COALESCE(
            NULLIF(BTRIM(pi.merchant_url_1500), ''),
            NULLIF(BTRIM(pi.original_url), '')
          ) IS NOT NULL
        ORDER BY pi.priority, pi.id
      `, [product.id]),
    ]);

    const card = await ProductCardService.build(product, pricingContext);
    const presented = await PublicSearchPresenterService.present({
      requestedLocale: locale,
      family: [],
      productCard: card,
    });
    const publicCard = presented.productCard;
    if (!publicCard) return null;

    const translations = translationsResult.rows.map((row) => ({
      languageCode: row.language_code,
      name: publicProductName(row.name, row.provider),
      description: row.description || null,
    }));
    const selectedTranslation = localizedTranslation(translations, locale);
    const availableOffers = eligiblePublicOffers(publicCard.offers);
    const primaryOffer = selectPrimaryPublicOffer(availableOffers);
    const linkedByType = (type) => articleLinksResult.rows.filter((item) => item.link_type === type);
    const analogs = mergeRelatedProducts(publicCard.analogs, linkedByType("ANALOG"));
    const replacements = mergeRelatedProducts(publicCard.replacements, linkedByType("REPLACEMENT"));
    const category = categoryResult;
    const alternativeArticles = [
      product.article_no_prefix,
      ...linkedByType("ALIAS").map((item) => item.article),
    ].filter((value, index, values) => {
      const normalizedValue = normalizeArticle(value);
      return normalizedValue
        && normalizedValue !== normalizeArticle(publicCard.product.article)
        && values.findIndex((candidate) => normalizeArticle(candidate) === normalizedValue) === index;
    });
    const seoImages = primarySeoImageUrls(product, seoImagesResult.rows.map((row) => row.image_url));

    return {
      locale,
      product: {
        id: Number(publicCard.product.id),
        article: publicCard.product.article,
        normalizedArticle: publicCard.product.article_normalized,
        name: publicCard.product.name,
        description: selectedTranslation?.description || null,
        manufacturer: publicCard.product.manufacturer || null,
        brandPageSlug: product.catalog_brand_id && product.catalog_brand_is_active === true
          ? publicBrandSlug(product.catalog_brand_name, product.catalog_brand_id)
          : null,
        vehicleBrand: publicCard.product.vehicle_brand || null,
        productType: publicCard.product.product_type || null,
        category: category ? {
          id: Number(category.id),
          slug: category.slug,
          name: localizedCategoryName(category, locale),
          parent: category.parent_id ? {
            id: Number(category.parent_id),
            slug: category.parent_slug,
            name: localizedCategoryName(category, locale, "parent_"),
          } : null,
        } : null,
        images: publicCard.product.imageUrls || [],
        imageVariants: publicCard.product.imageVariants || [],
        seoImages,
        placeholderImageUrl: ProductPlaceholderService.productPlaceholderUrl(publicCard.product),
        hasRealImage: publicCard.product.hasRealImage === true,
        alternateNames: [...new Set(
          translations
            .map((item) => item.name)
            .filter((name) => name && name !== publicCard.product.name)
        )],
        translations,
        updatedAt: product.updated_at || null,
      },
      alternativeArticles,
      analogs,
      replacements,
      analogArticles: analogs.map((item) => item.article),
      replacementArticles: replacements.map((item) => item.article),
      relatedArticles: [...new Set(
        [...analogs, ...replacements].map((item) => item.article).filter(Boolean)
      )],
      offers: publicCard.offers.map(mapPublicOffer),
      offer: primaryOffer ? mapPublicOffer(primaryOffer) : null,
    };
  },

  async getSitemap(db = pool) {
    const [productsResult, categoryTree, brandsResult, languagesResult] = await Promise.all([
      db.query(`
        SELECT
          p.article,
          p.article_normalized,
          p.primary_image_alias,
          GREATEST(
            COALESCE(p.updated_at, p.created_at)
              AT TIME ZONE current_setting('TimeZone'),
            COALESCE(offer_updates.updated_at
              AT TIME ZONE current_setting('TimeZone'), '-infinity'::timestamptz),
            COALESCE(image_updates.updated_at
              AT TIME ZONE current_setting('TimeZone'), '-infinity'::timestamptz),
            COALESCE(translation_updates.updated_at, '-infinity'::timestamptz)
          ) AS updated_at,
          COALESCE(image_updates.image_urls, ARRAY[]::text[]) AS image_urls,
          EXISTS (
            SELECT 1
            FROM product_offers po
            LEFT JOIN warehouses w ON w.id = po.warehouse_id
            LEFT JOIN suppliers s ON s.id = COALESCE(po.supplier_id, w.supplier_id)
            LEFT JOIN LATERAL (
              SELECT COALESCE(SUM(sr.quantity), 0) AS reserved_quantity
              FROM stock_reservations sr
              WHERE sr.product_offer_id = po.id
                AND (sr.status = 'ORDER_PENDING' OR (sr.status = 'ACTIVE'
                  AND (sr.order_id IS NOT NULL OR sr.reserved_until IS NULL
                    OR sr.reserved_until > CURRENT_TIMESTAMP)))
            ) reservations ON TRUE
            CROSS JOIN LATERAL (
              SELECT CASE WHEN po.price_mode = 'MANUAL' AND po.manual_retail_price IS NOT NULL
                THEN po.manual_retail_price ELSE po.retail_price END AS retail_price
            ) effective_price
            WHERE po.product_id = p.id
              AND po.is_available = TRUE
              AND COALESCE(po.is_hidden, FALSE) = FALSE
              AND po.quantity - reservations.reserved_quantity > 0
              AND effective_price.retail_price > 0
              AND effective_price.retail_price::text NOT IN ('NaN', 'Infinity', '-Infinity')
              AND (po.minimum_sale_price IS NULL OR (
                po.minimum_sale_price >= 0
                AND po.minimum_sale_price::text NOT IN ('NaN', 'Infinity', '-Infinity')
              ))
              AND (w.id IS NULL OR w.is_active = TRUE)
              AND (s.id IS NULL OR s.is_active = TRUE)
          ) AS is_available
        FROM products p
        LEFT JOIN (
          SELECT
            po.product_id,
            MAX(COALESCE(po.updated_at, po.created_at)) AS updated_at
          FROM product_offers po
          GROUP BY po.product_id
        ) offer_updates ON offer_updates.product_id = p.id
        LEFT JOIN (
          SELECT
            pi.product_id,
            MAX(pi.created_at) AS updated_at,
            ARRAY_AGG(
              COALESCE(
                NULLIF(BTRIM(pi.merchant_url_1500), ''),
                NULLIF(BTRIM(pi.original_url), '')
              )
              ORDER BY pi.priority, pi.id
            ) FILTER (
              WHERE COALESCE(
                NULLIF(BTRIM(pi.merchant_url_1500), ''),
                NULLIF(BTRIM(pi.original_url), '')
              ) IS NOT NULL
            ) AS image_urls
          FROM product_images pi
          GROUP BY pi.product_id
        ) image_updates ON image_updates.product_id = p.id
        LEFT JOIN (
          SELECT
            pt.product_id,
            MAX(pt.updated_at) AS updated_at
          FROM product_translations pt
          WHERE pt.language_code = ANY(ARRAY['uk', 'ru', 'en']::varchar[])
          GROUP BY pt.product_id
        ) translation_updates ON translation_updates.product_id = p.id
        WHERE p.is_active = TRUE
        ORDER BY p.id
      `),
      PublicCatalogService.getTree("uk", db),
      db.query(`
        SELECT b.id, b.name, b.updated_at
        FROM brands b
        WHERE b.is_active = TRUE
          AND EXISTS (
            SELECT 1 FROM products p
            WHERE p.brand_id = b.id AND p.is_active = TRUE
          )
        ORDER BY b.id
      `),
      db.query(`
        SELECT code
        FROM site_languages
        WHERE is_public_enabled = TRUE
          AND code = ANY($1::varchar[])
        ORDER BY sort_order, code
      `, [[...PUBLIC_LOCALES]]),
    ]);

    return {
      languages: languagesResult.rows.map((row) => row.code),
      products: productsResult.rows.map((row) => {
        const imageUrls = primarySeoImageUrls(row, Array.isArray(row.image_urls) ? row.image_urls : []);
        return {
          article: row.article,
          updatedAt: row.updated_at || null,
          imageUrl: imageUrls[0] || null,
          imageUrls,
          hasRealImage: imageUrls.length > 0,
          isAvailable: row.is_available === true,
        };
      }),
      categories: publishedCategorySlugs(
        categoryTree,
        isCustomerTaxonomyPublicEnabled()
      ),
      brands: brandsResult.rows.map((row) => ({
        id: Number(row.id),
        name: row.name,
        slug: publicBrandSlug(row.name, row.id),
        updatedAt: row.updated_at || null,
      })),
    };
  },

  async getBrand({ slug, locale: requestedLocale, page: requestedPage }, db = pool) {
    const brandId = brandIdFromSlug(slug);
    if (!brandId) return null;
    const page = parsePublicPage(requestedPage);
    if (page === null) return null;

    const brandResult = await db.query(`
      SELECT b.id, b.name, b.updated_at
      FROM brands b
      WHERE b.id = $1 AND b.is_active = TRUE
      LIMIT 1
    `, [brandId]);
    const brand = brandResult.rows[0];
    if (!brand || publicBrandSlug(brand.name, brand.id) !== slug) return null;

    const locale = publicLocale(requestedLocale);
    const pageSize = 24;
    const [countResult, productsResult, pricingContext] = await Promise.all([
      db.query(`
        SELECT COUNT(*)::integer AS count
        FROM products p
        WHERE p.brand_id = $1 AND p.is_active = TRUE
      `, [brandId]),
      db.query(`
        SELECT
          p.id,
          p.article,
          p.article_normalized,
          p.primary_image_alias,
          COALESCE(requested_translation.name, default_translation.name, p.name) AS name,
          CASE
            WHEN requested_translation.name IS NOT NULL THEN requested_translation.provider
            WHEN default_translation.name IS NOT NULL THEN default_translation.provider
            WHEN EXISTS (
              SELECT 1 FROM product_translations manual_name
              WHERE manual_name.product_id = p.id
                AND manual_name.provider = 'MANUAL'
                AND manual_name.name = p.name
            ) THEN 'MANUAL'
            ELSE NULL
          END AS name_provider,
          image.image_data AS image_variant
        FROM products p
        LEFT JOIN product_translations requested_translation
          ON requested_translation.product_id = p.id
          AND requested_translation.language_code = $2
        LEFT JOIN LATERAL (
          SELECT sl.code
          FROM site_languages sl
          WHERE sl.is_public_enabled = TRUE AND sl.is_default = TRUE
          ORDER BY sl.sort_order, sl.code
          LIMIT 1
        ) default_language ON TRUE
        LEFT JOIN product_translations default_translation
          ON default_translation.product_id = p.id
          AND default_translation.language_code = default_language.code
        LEFT JOIN LATERAL (
          SELECT ${PublicProductImageService.sql("pi")} AS image_data
          FROM product_images pi
          WHERE pi.product_id = p.id
          ORDER BY pi.priority, pi.id
          LIMIT 1
        ) image ON TRUE
        WHERE p.brand_id = $1 AND p.is_active = TRUE
        ORDER BY CASE WHEN image.image_data IS NULL THEN 1 ELSE 0 END, p.article, p.id
        LIMIT $3 OFFSET $4
      `, [brandId, locale, pageSize, (page - 1) * pageSize]),
      CustomerPricingService.getContext(null, db),
    ]);

    const total = Number(countResult.rows[0]?.count || 0);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (page > pages) return null;

    const offersByProductId = await OfferService.getOffersByProductIds(
      productsResult.rows.map((product) => product.id),
      pricingContext,
      locale,
    );
    const products = productsResult.rows.map((product) => {
      const name = publicProductName(product.name, product.name_provider);
      const offers = offersByProductId.get(Number(product.id)) || [];
      const offer = selectPrimaryPublicOffer(offers);
      const image = ProductPlaceholderService.getProductImage({
        ...product,
        name,
        imageUrl: product.image_variant?.url || product.image_url,
        imageVariants: product.image_variant ? [product.image_variant] : [],
      });
      return {
        id: Number(product.id),
        article: product.article,
        name,
        imageUrl: image.imageUrl,
        imageVariant: image.imageVariant,
        hasRealImage: image.hasRealImage,
        isPlaceholder: image.isPlaceholder,
        offer: offer ? mapPublicOffer(offer) : null,
      };
    });
    return {
      locale,
      brand: {
        id: Number(brand.id),
        name: brand.name,
        slug,
        updatedAt: brand.updated_at || null,
      },
      products,
      pagination: {
        page,
        pageSize,
        total,
        pages,
      },
    };
  },
};
