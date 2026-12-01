import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { previewStandardProductPhoto } from '../src/services/ProductPhotoStandard.js';

// Local files only. No database, credentials, storage client or publication path.
const [sourcePath, outputPath, cropJson] = process.argv.slice(2);
if (!sourcePath || !outputPath) throw new Error('Usage: node scripts/preview-product-photo-standard.mjs SOURCE OUTPUT_DIR [REVIEWED_CROP_JSON]');
const source = await readFile(resolve(sourcePath));
const output = resolve(outputPath);
const crop = cropJson ? JSON.parse(cropJson) : undefined;
const result = await previewStandardProductPhoto(source,{crop,cropApproved:Boolean(crop)});
await mkdir(output,{recursive:true});
for (const [size, body] of Object.entries(result.variants)) await writeFile(`${output}/preview-${size}.webp`,body);
await writeFile(`${output}/preview-manifest.json`,JSON.stringify({
  sourceSha256:createHash('sha256').update(source).digest('hex'),
  standard:result.standard,settings:{crop:crop||null},metadata:result.metadata,
  automaticPublicationAllowed:result.automaticPublicationAllowed,
  databaseWrites:0,storageUploads:0,publicUrlsChanged:0,
},null,2));
console.log(JSON.stringify({output,reviewStatus:result.metadata.reviewStatus,published:false}));
