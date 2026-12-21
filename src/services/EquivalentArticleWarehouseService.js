import { isMercedesBrandName } from "./ArticleNumberService.js";
import { normalizeArticle } from "./articleEngine/normalize.js";
import { applyWarehousePriorities, eligiblePublicOffers } from "./OfferService.js";

function equivalentMercedesBase(product) {
  if (!isMercedesBrandName(product?.brand_name ?? product?.manufacturer)) return null;
  const article = normalizeArticle(product.article_normalized ?? product.article);
  return /^(A\d{10})(?:28|64)?$/.exec(article)?.[1] ?? null;
}

// Full suffix queries can miss the base in the prefix results, especially
// for products imported before article_base was populated.
export function missingEquivalentArticles(product, family) {
  const base = equivalentMercedesBase(product);
  if (!base || !product.brand_id || normalizeArticle(product.article_normalized ?? product.article) === base) {
    return [];
  }
  const known = new Set([product, ...family]
    .filter(item => equivalentMercedesBase(item) === base)
    .map(item => normalizeArticle(item.article_normalized ?? item.article)));
  return [base, base + "28", base + "64"].filter(article => !known.has(article));
}

export function applyEquivalentArticleWarehousePriorities({
  productCard, family, replacementSourceCard, previousNumberCards,
}) {
  const groups = new Map();
  const visibleCards = [
    productCard, ...previousNumberCards, ...family, replacementSourceCard,
    ...(productCard?.replacements || []), ...(productCard?.analogs || []),
  ];

  for (const card of visibleCards) {
    const base = equivalentMercedesBase(card?.product);
    if (!base) continue;
    const offers = eligiblePublicOffers(card.offers);
    if (!offers.length) continue;
    const group = groups.get(base) ?? new Map();
    for (const offer of offers) group.set(offer.id, offer);
    groups.set(base, group);
  }

  const suppressed = new Set();
  for (const group of groups.values()) {
    const offers = [...group.values()];
    if (new Set(offers.map(offer => offer.productId)).size < 2) continue;
    const selected = new Set(applyWarehousePriorities(offers).map(offer => offer.id));
    for (const offer of offers) {
      if (!selected.has(offer.id)) suppressed.add(offer.id);
    }
  }

  if (!suppressed.size) return { productCard, family, replacementSourceCard, previousNumberCards };

  const filterOffers = card => ({
    ...card, offers: (card.offers || []).filter(offer => !suppressed.has(offer.id)),
  });
  return {
    productCard: productCard ? {
      ...filterOffers(productCard),
      analogs: (productCard.analogs || []).map(filterOffers),
      replacements: (productCard.replacements || []).map(filterOffers),
    } : null,
    family: family.map(filterOffers),
    replacementSourceCard: replacementSourceCard ? filterOffers(replacementSourceCard) : null,
    previousNumberCards: previousNumberCards.map(filterOffers),
  };
}
