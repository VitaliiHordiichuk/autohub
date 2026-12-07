import assert from "node:assert/strict";
import test from "node:test";

import sharp from "sharp";

import { ProductPlaceholderService } from "./ProductPlaceholderService.js";

test("усі групи використовують один шаблон коробки", () => {
  for(const name of ["Фільтр мастила","Кільце сальника","Прокладки двигуна","Timing belt","Кронштейн"])
    assert.equal(ProductPlaceholderService.templateFor({name}),"box");
});

test("повертає реальні фото без заглушки", () => {
  const result = ProductPlaceholderService.getProductImage({
    article: "A2711800109",
    imageUrls: ["https://cdn.example.com/product.webp"],
  });

  assert.deepEqual(result, {
    imageUrl: "https://cdn.example.com/product.webp",
    imageUrls: ["https://cdn.example.com/product.webp"],
    imageVariant: {
      url: "https://cdn.example.com/product.webp",
      variants: [],
    },
    imageVariants: [
      {
        url: "https://cdn.example.com/product.webp",
        variants: [],
      },
    ],
    hasRealImage: true,
    isPlaceholder: false,
  });
});

test("створює стабільне URL заглушки з нормалізованого артикула", () => {
  const result = ProductPlaceholderService.getProductImage({
    article: "HU718/5X",
    article_normalized: "HU7185X",
    imageUrls: [],
  });

  assert.equal(result.imageUrl, "/api/products/HU7185X/placeholder");
  assert.deepEqual(result.imageUrls, []);
  assert.equal(result.hasRealImage, false);
  assert.equal(result.isPlaceholder, true);
});

test("генерує безпечне WebP 800 на 800 пікселів", async () => {
  const product = {
    article: "A2143571500<script>",
    brand: "Mercedes-Benz & MAKA",
    category: "Сальники",
    name: "Захисне кільце <сальника> півосі",
  };
  const first = await ProductPlaceholderService.generatePlaceholder(product);
  const second = await ProductPlaceholderService.generatePlaceholder(product);
  const metadata = await sharp(first.buffer).metadata();

  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 800);
  assert.equal(metadata.height, 800);
  assert.equal(first.template, "box");
  assert.equal(first.etag, second.etag);
  assert.equal(first.buffer, second.buffer);
});

test("довгі артикули мають власний стабільний вміст без нових URL та записів фото",async()=>{
  const buffers=[];
  for(const article of ['A4513230340','A001982810826','A0009058504647C450000123','A'.repeat(100)]){
    const rendered=await ProductPlaceholderService.generatePlaceholder({article});
    const meta=await sharp(rendered.buffer).metadata();
    assert.equal(meta.width,800);assert.equal(meta.height,800);assert.equal(meta.format,'webp');
    assert.equal(ProductPlaceholderService.productPlaceholderUrl({article}),`/api/products/${article}/placeholder`);
    buffers.push(rendered.buffer);
  }
  for(let i=1;i<buffers.length;i++)assert.notDeepEqual(buffers[0],buffers[i]);
});
