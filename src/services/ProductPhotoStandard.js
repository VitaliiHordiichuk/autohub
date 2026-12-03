import { IMAGE_BRANDING_MODE, IMAGE_PROCESSING_MODE, processProductImage } from './ProductImageProcessor.js';

// A pure processing profile: it cannot publish, change URLs or insert photos.
// The same profile is used for the reviewed example and future uploads.
export const PRODUCT_PHOTO_STANDARD = Object.freeze({
  version: 1,
  size: 1500,
  format: 'webp',
  automaticContentFill: .88,
  reviewedFrameFill: .96,
  merchantBranding: 'CLEAN',
  uncertainBackground: 'REVIEW',
  preservePublicUrls: true,
  reusePhotoRecord: true,
});

export function isProductPhotoStandardEnabled(environment = process.env) {
  return String(environment.PRODUCT_PHOTO_STANDARD_ENABLED || '').trim().toLowerCase() === 'true';
}

export async function processStandardProductPhoto(source, { crop, cropApproved = false, cropPaddingRatio } = {}) {
  if (crop && !cropApproved) throw new Error('Подтвердите границы кадра перед обработкой');
  const result = await processProductImage(source, {
    processingMode: crop ? IMAGE_PROCESSING_MODE.PRODUCT_FOCUS : IMAGE_PROCESSING_MODE.PRODUCT_MAX,
    brandingMode: IMAGE_BRANDING_MODE.CLEAN,
    ...(crop ? { crop } : {}),
    ...(cropPaddingRatio !== undefined ? { cropPaddingRatio } : {}),
  });
  const uncertainBackground = !crop && result.metadata.detectionMethod === 'SAFE_FULL_FRAME'
    && result.metadata.detectionConfidence !== 'HIGH';
  const metadata = uncertainBackground ? { ...result.metadata,
    reviewStatus: 'NEEDS_REVIEW', reviewReason: 'STANDARD_BACKGROUND_REVIEW',
  } : result.metadata;
  return { ...result, standard: PRODUCT_PHOTO_STANDARD,
    metadata,
    readyForReview: true,
    automaticPublicationAllowed: metadata.reviewStatus === 'APPROVED',
  };
}

export const previewStandardProductPhoto = processStandardProductPhoto;
