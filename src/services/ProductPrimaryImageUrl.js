// The choice is persisted before the first photo. Products which already have
// photos at rollout keep every existing storefront and Google image URL.
export function usesPinnedPrimaryImage(product) {
  return product?.primary_image_alias === true;
}

export function primaryImageAliasUrl(product, view = 'site') {
  const article = String(product?.article_normalized || product?.normalizedArticle || product?.article || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!article) return null;
  const path = `/api/products/${encodeURIComponent(article)}/placeholder`;
  return view === 'merchant' ? `${path}?view=merchant` : path;
}

export function primarySeoImageUrls(product, imageUrls) {
  const images = [...new Set((imageUrls || []).filter(Boolean))];
  if (!images.length || !usesPinnedPrimaryImage(product)) return images;
  return [primaryImageAliasUrl(product, 'merchant'), ...images.slice(1)];
}
