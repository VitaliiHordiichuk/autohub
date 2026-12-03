import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { previewStandardProductPhoto } from './ProductPhotoStandard.js';

test('a reviewed frame preserves all four subject corners, source bytes and unbranded full-resolution output', async () => {
  const colors = ['#d62828', '#147c32', '#1530d2', '#101010'];
  const blocks = await Promise.all(colors.map(background => sharp({ create: { width: 160, height: 160, channels: 3, background } }).png().toBuffer()));
  const source = await sharp({ create: { width: 1600, height: 2000, channels: 3, background: '#d0ccca' } }).composite(blocks.map((input, i) => ({ input, left: i % 2 ? 1180 : 260, top: i < 2 ? 340 : 1260 }))).jpeg({quality:95}).toBuffer();
  const hash = createHash('sha256').update(source).digest('hex');
  const result = await previewStandardProductPhoto(source, { crop: { left:.1, top:.1, width:.8, height:.8 }, cropApproved: true });
  assert.equal(createHash('sha256').update(source).digest('hex'), hash);
  assert.equal(result.metadata.upscaleRatio, 1);
  assert.deepEqual(result.metadata.brandingLayers, []);
  assert.ok(result.merchant.variant.equals(result.variants[1500]));
  const metadata = await sharp(result.merchant.variant).metadata();
  assert.equal(metadata.width,1500);assert.equal(metadata.height,1500);
  assert.equal(metadata.exif,undefined);assert.equal(metadata.icc,undefined);
  // Check real colour patches after the expected proportional transformation.
  const {data,info}=await sharp(result.merchant.variant).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const sample=(x,y)=>[...data.subarray((y*info.width+x)*info.channels,(y*info.width+x)*info.channels+3)];
  const left=174,top=30,scale=.9;
  for(let i=0;i<4;i++){
    const pixel=sample(Math.round(left+((i%2?1260:340)-160)*scale),Math.round(top+((i<2?420:1340)-200)*scale));
    const expected=[parseInt(colors[i].slice(1,3),16),parseInt(colors[i].slice(3,5),16),parseInt(colors[i].slice(5,7),16)];
    assert.ok(pixel.every((v,k)=>Math.abs(v-expected[k])<12),`corner ${i}: ${pixel}`);
  }
});

test('an unreviewed manual crop cannot become a publishable preview', async () => {
  await assert.rejects(previewStandardProductPhoto(Buffer.from('not read'), { crop: {left:0,top:0,width:.5,height:.5} }), /Подтвердите/);
});

test('a textured or uncertain background keeps the full photograph and requires review', async () => {
  const source = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1600"><defs><linearGradient id="g"><stop stop-color="#e8e0d0"/><stop offset="1" stop-color="#706a66"/></linearGradient></defs><rect width="1200" height="1600" fill="url(#g)"/><rect x="100" y="200" width="1000" height="1200" fill="#151515"/></svg>');
  const result = await previewStandardProductPhoto(source);
  assert.equal(result.metadata.detectionMethod,'SAFE_FULL_FRAME');
  assert.equal(result.automaticPublicationAllowed,false);
  assert.equal(result.metadata.reviewStatus,'NEEDS_REVIEW');
  assert.deepEqual(result.metadata.detectedBounds,{left:0,top:0,width:1200,height:1600});
});
