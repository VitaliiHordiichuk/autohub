import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/config/db.js';
import { PublicSeoService } from '../src/services/PublicSeoService.js';
import { PublicCatalogService } from '../src/services/PublicCatalogService.js';
import { ProductCardService } from '../src/services/ProductCardService.js';
import { CustomerPricingService } from '../src/services/CustomerPricingService.js';
import { EffectiveProductCategoryService } from '../src/services/EffectiveProductCategoryService.js';
import { OfferService } from '../src/services/OfferService.js';

after(() => pool.end());
const site = 'https://images.example.test/processed/first.webp';
const clean = 'https://images.example.test/merchant/first.webp';
const second = 'https://images.example.test/merchant/second.webp';

test('product SEO, real search presentation and sitemap share the pinned primary policy', async t => {
  let pinned = true, hasPhoto = true;
  const product = () => ({id:42,article:'A42',article_normalized:'A42',name:'Part',primary_image_alias:pinned});
  t.mock.method(CustomerPricingService,'getContext',async()=>({}));
  t.mock.method(EffectiveProductCategoryService,'getPublicByProductId',async()=>null);
  t.mock.method(ProductCardService,'build',async row=>({product:row,offers:[],analogs:[],replacements:[]}));
  t.mock.method(PublicCatalogService,'getTree',async()=>[]);
  t.mock.method(pool,'query',async sql=>{
    if(!sql.includes('public_name') && sql.includes('FROM site_languages'))return {rows:[{code:'uk'}]};
    assert.match(sql,/p\.primary_image_alias/);
    return {rows:[{...product(),public_name:'Part',image_urls:hasPhoto?[site]:[],image_variants:hasPhoto?[{url:site,variants:[{width:400,url:site.replace('.webp','-400.webp')}]}]:[]}]};
  });
  const db={query:async sql=>{
    if(sql.includes('GREATEST('))return {rows:[{...product(),image_urls:hasPhoto?[clean,second]:[],is_available:true}]};
    if(sql.includes('catalog_brand_id')){assert.match(sql,/p\.primary_image_alias/);return {rows:[product()]};}
    if(sql.includes('AS image_url'))return {rows:hasPhoto?[{image_url:clean},{image_url:second}]:[]};
    if(sql.includes('FROM site_languages'))return {rows:[{code:'uk'}]};
    return {rows:[]};
  }};
  for(const policy of [true,false]){
    pinned=policy;
    const result=await PublicSeoService.getProduct({article:'A42',locale:'uk'},db);
    assert.deepEqual(result.product.images,[policy?'/api/products/A42/placeholder':site]);
    assert.equal(result.product.imageVariants[0].url,result.product.images[0]);
    assert.equal(result.product.imageVariants[0].variants[0].width,400);
    assert.deepEqual(result.product.seoImages,[policy?'/api/products/A42/placeholder?view=merchant':clean,second]);
    const sitemap=await PublicSeoService.getSitemap(db);
    assert.deepEqual(sitemap.products[0].imageUrls,result.product.seoImages);
  }
  pinned=true;hasPhoto=false;
  const result=await PublicSeoService.getProduct({article:'A42',locale:'uk'},db);
  assert.equal(result.product.hasRealImage,false);
  assert.deepEqual(result.product.images,[]);assert.deepEqual(result.product.seoImages,[]);
  assert.equal(result.product.placeholderImageUrl,'/api/products/A42/placeholder');
  assert.equal((await PublicSeoService.getSitemap(db)).products[0].hasRealImage,false);
});

test('catalogue cards use the same primary address without losing other photo URLs', async t => {
  t.mock.method(OfferService,'getOffersByProductIds',async()=>new Map());
  const db={query:async()=>({rows:[{id:42,article:'A42',article_normalized:'A42',name:'Part',primary_image_alias:true,
    filtered_count:1,image_url:site,image_urls:[site,second],image_variants:[]}]})};
  const data=await PublicCatalogService.getProducts({locale:'uk',pricingContext:{discountPercent:0,isVip:false}},db);
  assert.equal(data.products[0].image_url,'/api/products/A42/placeholder');
  assert.deepEqual(data.products[0].image_urls,['/api/products/A42/placeholder',second]);
  assert.equal(data.products[0].hasRealImage,true);
  assert.equal(data.products[0].isPlaceholder,false);
});
