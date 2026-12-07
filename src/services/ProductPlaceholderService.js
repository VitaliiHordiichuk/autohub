import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import sharp from "sharp";

import { PublicProductImageService } from "./PublicProductImageService.js";
import { primaryImageAliasUrl, usesPinnedPrimaryImage } from './ProductPrimaryImageUrl.js';

const PLACEHOLDER_VERSION = "maka-product-placeholder-box-v2";
const PLACEHOLDER_SIZE = 800;
const MAX_CACHE_ENTRIES = 250;
const boxUrl = new URL("../assets/placeholders/maka-box-blank.png", import.meta.url);
const renderedCache = new Map();
let boxPromise;
function templateFor() { return "box"; }

function cleanText(value, fallback = "") {
  return String(value ?? fallback)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeXml(value) {
  return cleanText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function articleKey(product) {
  return cleanText(
    product?.article_normalized
      || product?.normalizedArticle
      || product?.article,
  ).toUpperCase();
}

function realImageUrls(product) {
  const imageUrls = Array.isArray(product?.imageUrls) ? product.imageUrls : [];
  const candidates = [
    ...imageUrls,
    product?.image_url,
    product?.imageUrl,
  ];
  return [...new Set(candidates
    .map((value) => cleanText(value))
    .filter((value) => value && (!isProductPlaceholderUrl(value)
      || (usesPinnedPrimaryImage(product) && product.hasRealImage === true
        && value === primaryImageAliasUrl(product)))))];
}

function productPlaceholderUrl(product) {
  return primaryImageAliasUrl(product);
}

function isProductPlaceholderUrl(value) {
  return /\/api\/products\/[^/?#]+\/placeholder(?:[?#]|$)/i.test(String(value || ""));
}

function getProductImage(product) {
  const images = realImageUrls(product);
  const responsiveImages = PublicProductImageService.normalizeMany(product?.imageVariants);
  if (images.length) {
    const variantsByUrl = new Map(responsiveImages.map((image) => [image.url, image]));
    const imageVariants = images.map((url) => variantsByUrl.get(url) || { url, variants: [] });
    if (usesPinnedPrimaryImage(product)) {
      const alias = primaryImageAliasUrl(product);
      images[0] = alias;
      imageVariants[0] = { ...imageVariants[0], url: alias };
    }
    return {
      imageUrl: images[0],
      imageUrls: images,
      imageVariant: imageVariants[0],
      imageVariants,
      hasRealImage: true,
      isPlaceholder: false,
    };
  }
  const placeholderUrl = productPlaceholderUrl(product);
  return {
    imageUrl: placeholderUrl,
    imageUrls: [],
    imageVariant: placeholderUrl ? { url: placeholderUrl, variants: [] } : null,
    imageVariants: [],
    hasRealImage: false,
    isPlaceholder: true,
  };
}

function productIdentity(product) {
  return {
    article: cleanText(product?.article, articleKey(product) || "MAKA"),
    brand: cleanText(
      product?.brand
        || product?.brand_name
        || product?.manufacturer,
      "MAKA Selection",
    ),
    name: cleanText(product?.name, "Автозапчастина"),
    template: templateFor(product),
  };
}

function placeholderEtag(product) {
  const identity = productIdentity(product);
  const digest = createHash("sha256")
    .update(JSON.stringify({ version: PLACEHOLDER_VERSION, ...identity }))
    .digest("base64url")
    .slice(0, 24);
  return `"${digest}"`;
}

async function boxImage() {
  if (!boxPromise) boxPromise = readFile(boxUrl).then(bytes => sharp(bytes).resize(800,800).png().toBuffer());
  return boxPromise;
}

async function articleLabel(article) {
  const fontSize = Math.max(12, Math.min(122, Math.floor(1400 / Math.max(1,Array.from(article).length))));
  const text = await sharp({text:{text:escapeXml(article),font:`DejaVu Sans Condensed Bold ${fontSize}`,rgba:true,dpi:72}}).png().toBuffer();
  const {data,info} = await sharp(text).resize({width:510,height:132,fit:"inside",withoutEnlargement:true}).png().toBuffer({resolveWithObject:true});
  return {input:data,left:Math.round(365-info.width/2),top:Math.round(497-info.height/2)};
}

function rememberRendered(key, value) {
  if (renderedCache.has(key)) renderedCache.delete(key);
  renderedCache.set(key, value);
  while (renderedCache.size > MAX_CACHE_ENTRIES) {
    renderedCache.delete(renderedCache.keys().next().value);
  }
}

async function generatePlaceholder(product) {
  const etag = placeholderEtag(product);
  if (renderedCache.has(etag)) {
    const cached = renderedCache.get(etag);
    renderedCache.delete(etag);
    renderedCache.set(etag, cached);
    return cached;
  }

  const identity = productIdentity(product);
  const [box,label] = await Promise.all([boxImage(),articleLabel(identity.article)]);
  const buffer = await sharp(box).composite([label])
    .webp({quality:86,effort:5,smartSubsample:true}).toBuffer();
  const rendered = { buffer, etag, template: identity.template };
  rememberRendered(etag, rendered);
  return rendered;
}

export const ProductPlaceholderService = {
  generatePlaceholder,
  getProductImage,
  isProductPlaceholderUrl,
  placeholderEtag,
  productPlaceholderUrl,
  templateFor,
};
