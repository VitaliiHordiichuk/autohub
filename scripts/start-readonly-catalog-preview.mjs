// Local catalogue preview only. No application bootstrap, workers, migrations or writes.
// Remote credentials are read into memory, never printed or written to a file.
import { execFileSync, spawn } from "node:child_process";
import { connect } from "node:net";
import { createHash } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";

const target = process.env.MAKA_PREVIEW_SSH_TARGET;
const identity = process.env.MAKA_PREVIEW_SSH_IDENTITY;
const processName = process.env.MAKA_PREVIEW_API_PROCESS || "makahub-txt-prod-backend-4012";
const tunnelPort = Number(process.env.MAKA_PREVIEW_DB_PORT || 55438);
const apiPort = Number(process.env.MAKA_PREVIEW_API_PORT || 4088);
const validPort = value => Number.isInteger(value) && value > 1024 && value < 65536;
if (!target || !/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.:-]+$/.test(target) || !validPort(tunnelPort) || !validPort(apiPort)) {
  console.error("Set MAKA_PREVIEW_SSH_TARGET and optional MAKA_PREVIEW_SSH_IDENTITY for the local read-only preview.");
  process.exit(1);
}
const sshArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "IdentitiesOnly=yes", ...(identity ? ["-i", identity] : [])];
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const allowedKeys = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD", "AUTH_JWT_SECRET", "CUSTOMER_TAXONOMY_PUBLIC_ENABLED", "PRODUCT_IMAGE_DISPLAY_FRAMING_ENABLED"];
let tunnel, pool, server;
let stopping = false;
async function stop(code = 0) {
  if (stopping) return; stopping = true;
  server?.close(); tunnel?.kill("SIGTERM");
  await pool?.end().catch(() => {});
  process.exit(code);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

try {
  const remoteCode = `const cp=require("child_process");const app=JSON.parse(cp.execFileSync("pm2",["jlist"],{encoding:"utf8"})).find(p=>p.name===${JSON.stringify(processName)});if(!app)process.exit(2);const result={};for(const key of ${JSON.stringify(allowedKeys)})if(app.pm2_env[key]!==undefined)result[key]=app.pm2_env[key];process.stdout.write(JSON.stringify(result));`;
  const remote = JSON.parse(execFileSync("ssh", [...sshArgs, target, `node -e ${shellQuote(remoteCode)}`], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] }));
  if (!/^[a-zA-Z0-9_.:-]+$/.test(remote.DB_HOST || "") || !Number.isInteger(Number(remote.DB_PORT)) || !remote.DB_PASSWORD || !remote.DB_NAME || !remote.DB_USER) throw new Error("Incomplete database configuration");
  tunnel = spawn("ssh", [...sshArgs, "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", "-N", "-L", `127.0.0.1:${tunnelPort}:${remote.DB_HOST}:${remote.DB_PORT}`, target], { stdio: "ignore" });
  let tunnelFailed = false;
  tunnel.on("error", () => { tunnelFailed = true; });
  tunnel.on("exit", () => { tunnelFailed = true; if (server && !stopping) { console.error("Read-only preview connection closed."); void stop(1); } });
  const deadline = Date.now() + 15000;
  while (true) {
    if (tunnelFailed || Date.now() > deadline) throw new Error("SSH tunnel unavailable");
    const ready = await new Promise(resolve => { const socket = connect(tunnelPort, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve(true); }); socket.once("error", () => { socket.destroy(); resolve(false); }); });
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  for (const key of allowedKeys) if (remote[key] !== undefined) process.env[key] = String(remote[key]);
  process.env.DB_HOST = "127.0.0.1"; process.env.DB_PORT = String(tunnelPort);
  process.env.PGOPTIONS = "-c default_transaction_read_only=on -c statement_timeout=15000";
  ({ pool } = await import("../src/config/db.js"));
  pool.options.max = 2;
  pool.options.connectionTimeoutMillis = 5000;
  pool.options.options = process.env.PGOPTIONS;
  const state = await pool.query("SELECT current_setting('default_transaction_read_only') AS readonly");
  if (state.rows[0]?.readonly !== "on") throw new Error("Read-only mode required");
  const arrivalSchema = await pool.query("SELECT to_regclass('public.product_arrival_state') IS NOT NULL AS ready");
  const { catalogRouter } = await import("../src/routes/catalog.routes.js");
  const { publicRecentlyViewedRouter } = await import("../src/routes/recently-viewed.routes.js");
  const { optionalAuthSilent } = await import("../src/middleware/auth.middleware.js");
  const { readWebsiteArticleSearch } = await import("../src/services/WebsiteArticleSearchService.js");
  const { PublicSearchSuggestionRepository } = await import("../src/repositories/PublicSearchSuggestionRepository.js");
  const { cleanPublicSearchQuery } = await import("../src/services/PublicSearchQuery.js");
  const { CustomerPricingService } = await import("../src/services/CustomerPricingService.js");
  const { OfferService } = await import("../src/services/OfferService.js");
  const { publicCatalogOffer } = await import("../src/services/PublicCatalogService.js");
  const { PublicProductImageService } = await import("../src/services/PublicProductImageService.js");
  const { ProductPlaceholderService } = await import("../src/services/ProductPlaceholderService.js");
  const { publicProductName } = await import("../src/services/ProductNameService.js");
  const { homepageDateInKyiv } = await import("../src/services/HomepageContentService.js");
  const { rotateHomepageFeatures } = await import("../src/services/HomepageFeatureRotation.js");
  const localeOf = value => ["uk", "ru", "en"].includes(value) ? value : "uk";
  // The normal guest-cart access check refreshes cart activity. Preview only
  // verifies the same active guest token with a SELECT, without that UPDATE.
  async function readOnlyAvailability(req) {
    const userId = Number(req.auth?.userId);
    if (Number.isInteger(userId) && userId > 0) return { userId, cartId: null };
    const cartId = Number(req.get("X-Cart-Id"));
    const token = req.get("X-Cart-Token");
    if (!Number.isInteger(cartId) || cartId <= 0 || !token) return { userId: null, cartId: null };
    const result = await pool.query(`SELECT id FROM carts
      WHERE id=$1 AND user_id IS NULL AND status='ACTIVE' AND guest_token_hash=$2 LIMIT 1`,
    [cartId, createHash("sha256").update(token).digest("hex")]);
    return { userId: null, cartId: result.rows[0] ? Number(result.rows[0].id) : null };
  }
  const readOnlyRoute = handler => async (req, res) => {
    try { await handler(req, res); }
    catch { res.status(503).json({ success: false, error: "Локальний перегляд тимчасово недоступний" }); }
  };
  const articleSearch = readOnlyRoute(async (req, res) => {
    const article = req.query.article;
    if (typeof article !== "string" || !article.trim() || /^(null|undefined)$/i.test(article.trim()) || article.length > 255) {
      return res.status(400).json({ success: false, error: "Параметр article є обов’язковим" });
    }
    const result = await readWebsiteArticleSearch({ article, requestedLocale: localeOf(req.query.locale),
      userId: req.auth?.userId ?? null, includeSourceDetails: ["ADMIN", "MANAGER"].includes(req.auth?.role),
      availabilityContext: await readOnlyAvailability(req) });
    // Unlike the production search controller, do not record a search event.
    res.status(result.found ? 200 : 404).json(result.response);
  });
  const textSearch = readOnlyRoute(async (req, res) => {
    const query = cleanPublicSearchQuery(req.query.q);
    if (!query) return res.status(400).json({ success: false, error: "Введіть запит від 2 до 255 символів" });
    const locale = localeOf(req.query.locale);
    const [matches, pricing, availability] = await Promise.all([
      PublicSearchSuggestionRepository.search({ query, locale, page: req.query.page }),
      CustomerPricingService.getContext(req.auth?.userId ?? null), readOnlyAvailability(req),
    ]);
    const offers = await OfferService.getOffersByProductIds(matches.products.map(product => product.id), pricing, locale, availability);
    res.json({ success: true, query, pagination: matches.pagination,
      products: matches.products.map(product => ({ ...product,
        offers: (offers.get(Number(product.id)) || []).map(publicCatalogOffer) })) });
  });
  const homepage = readOnlyRoute(async (req, res) => {
    const locale = localeOf(req.query.locale), date = homepageDateInKyiv();
    const [selection, featured, pricing, availability] = await Promise.all([
      pool.query(`SELECT banner.* FROM homepage_banner_daily_selections selection
        JOIN homepage_banners banner ON banner.id=selection.banner_id
        WHERE selection.display_date=$1::date AND banner.is_active=TRUE LIMIT 1`, [date]),
      pool.query(`SELECT f.*, p.article, p.article_normalized, p.name,
          COALESCE(b.name, pm.name) AS brand,
          COALESCE(NULLIF(pt.name,''), NULLIF(uk.name,''), p.name) AS localized_name,
          CASE WHEN NULLIF(pt.name,'') IS NOT NULL THEN pt.provider
            WHEN NULLIF(uk.name,'') IS NOT NULL THEN uk.provider
            WHEN EXISTS (SELECT 1 FROM product_translations manual_name
              WHERE manual_name.product_id=p.id AND manual_name.provider='MANUAL' AND manual_name.name=p.name)
            THEN 'MANUAL' ELSE NULL END AS name_provider,
          (SELECT ${PublicProductImageService.sql("pi")} FROM product_images pi
            WHERE pi.product_id=p.id ORDER BY pi.priority,pi.id LIMIT 1) AS image_variant
        FROM homepage_product_features f JOIN products p ON p.id=f.product_id
        LEFT JOIN brands b ON b.id=p.brand_id LEFT JOIN part_manufacturers pm ON pm.id=p.manufacturer_id
        LEFT JOIN product_translations pt ON pt.product_id=p.id AND pt.language_code=$2
        LEFT JOIN product_translations uk ON uk.product_id=p.id AND uk.language_code='uk'
        WHERE f.is_active=TRUE AND p.is_active=TRUE
          AND (f.starts_on IS NULL OR f.starts_on <= $1::date)
          AND (f.ends_on IS NULL OR f.ends_on >= $1::date)
        ORDER BY f.sort_order,f.id`, [date, locale]),
      CustomerPricingService.getContext(req.auth?.userId ?? null), readOnlyAvailability(req),
    ]);
    const offers = await OfferService.getOffersByProductIds(featured.rows.map(row => row.product_id), pricing, locale, availability);
    const banner = selection.rows[0];
    // Use the saved real daily banner only. Do not create/advance a selection
    // when no daily cache exists; feature rows and images are still real data.
    res.json({ success: true, date, locale, banner: banner ? {
      id: Number(banner.id), showDailyFactLabel: banner.show_daily_fact_label !== false,
      title: locale === "en" ? banner.title_en : locale === "ru" ? banner.title_ru || banner.title_uk : banner.title_uk,
      description: locale === "en" ? banner.description_en : locale === "ru" ? banner.description_ru || banner.description_uk : banner.description_uk,
      images: { desktop: banner.desktop_image_url, tablet: banner.tablet_image_url, mobile: banner.mobile_image_url },
    } : null, features: rotateHomepageFeatures(featured.rows, date).map(row => {
      const choices = offers.get(Number(row.product_id)) || [];
      const available = choices.filter(offer => offer.isAvailable && offer.retailPrice !== null);
      const reserved = choices.filter(offer => ["RESERVED", "RESERVED_FOR_YOU"].includes(offer.availabilityStatus) && offer.retailPrice !== null);
      const offer = (available.length ? available : reserved).sort((a,b) => Number(a.retailPrice)-Number(b.retailPrice))[0] || null;
      const name = publicProductName(row.localized_name, row.name_provider);
      const image = ProductPlaceholderService.getProductImage({ ...row, name,
        imageUrl: row.image_variant?.url, imageVariants: row.image_variant ? [row.image_variant] : [] });
      return { id: Number(row.id), featureType: row.feature_type,
        discountPercent: row.discount_percent === null ? null : Number(row.discount_percent),
        product: { id: Number(row.product_id), article: row.article, name, imageUrl: image.imageUrl,
          imageVariant: image.imageVariant, hasRealImage: image.hasRealImage, isPlaceholder: image.isPlaceholder },
        offer: offer ? { id: offer.id, price: offer.retailPrice, isAvailable: offer.isAvailable,
          availabilityStatus: offer.availabilityStatus, reservationExpiresAt: offer.reservationExpiresAt } : null };
    }) });
  });
  const app = express(); app.disable("x-powered-by"); app.use(cookieParser());
  app.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const readOnlyPost = req.method === "POST" && req.path.replace(/\/$/, "") === "/api/products/recently-viewed";
    if (!["GET", "HEAD"].includes(req.method) && !readOnlyPost) return res.status(405).set("Allow", "GET, HEAD").json({ success: false });
    next();
  });
  app.use(express.json({ limit: "16kb" }));
  app.get("/health", (_req, res) => res.json({ success: true, readOnly: true }));
  app.get(["/api/search", "/api/search/product"], optionalAuthSilent, articleSearch);
  app.get("/api/search/text", optionalAuthSilent, textSearch);
  app.get("/api/homepage", optionalAuthSilent, homepage);
  // Before migration 136 exists on production, preview must not fabricate
  // arrival history or apply it there. The truthful baseline is an empty list.
  if (!arrivalSchema.rows[0]?.ready) app.get(["/api/catalog/new-arrivals", "/api/catalog/categories/new-arrivals/products"], (req, res) => {
    if (req.query.page && String(req.query.page) !== "1") return res.status(404).json({success:false});
    const locale = localeOf(req.query.locale);
    return res.json({ success:true, trackingReady:false,
      category:{id:null,slug:"new-arrivals",name:({uk:"Нові надходження",ru:"Новые поступления",en:"New arrivals"})[locale],parent:null,children:[]},
      products:[],pagination:{page:1,pageSize:24,total:0,pages:1},
      filters:{query:"",availability:"available",minPrice:null,maxPrice:null,sort:"default"} });
  });
  app.use("/api/products/recently-viewed", publicRecentlyViewedRouter);
  app.use("/api/catalog", catalogRouter);
  server = app.listen(apiPort, "127.0.0.1", () => console.log(`Read-only catalogue preview: http://127.0.0.1:${apiPort}`));
  server.on("error", () => { console.error("Local preview port is unavailable."); void stop(1); });
} catch {
  console.error("Unable to start the read-only catalogue preview. Check SSH access and database configuration.");
  await stop(1);
}
