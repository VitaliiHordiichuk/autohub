import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { pool } from "../src/config/db.js";
import { AuthService } from "../src/services/AuthService.js";
import { ProductArrivalService } from "../src/services/ProductArrivalService.js";
import { adminArrivalsRouter } from "../src/routes/admin-arrivals.routes.js";
import { getCategoryProducts } from "../src/controllers/catalog.controller.js";
import { PublicCatalogService } from "../src/services/PublicCatalogService.js";
import { CustomerPricingService } from "../src/services/CustomerPricingService.js";
import { PublicAvailabilityContextService } from "../src/services/PublicAvailabilityContextService.js";
after(() => pool.end());

test("photo queue is private; customers and managers cannot query the admin photo workflow", async t => {
  let calls=0;
  t.mock.method(AuthService,"verifySessionToken",async token=>({userId:1,role:token,mustChangePassword:false}));
  t.mock.method(ProductArrivalService,"awaitingPhotos",async options=>{calls++;assert.equal(options.page,"2");return{products:[],pagination:{page:2,pages:2,total:25,pageSize:24}};});
  const app=express();app.use("/api/admin/arrivals",adminArrivalsRouter);
  const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/api/admin/arrivals/awaiting-photos?page=2`;
  assert.equal((await fetch(url)).status,401);
  for(const role of ["CLIENT","MANAGER"])assert.equal((await fetch(url,{headers:{authorization:`Bearer ${role}`}})).status,403);
  assert.equal(calls,0);
  const allowed=await fetch(url,{headers:{authorization:"Bearer ADMIN"}});
  assert.equal(allowed.status,200);assert.equal(allowed.headers.get("cache-control"),"private, no-store");assert.equal(calls,1);
});
test("the full arrivals category uses the same paginated public listing as the homepage",async t=>{
  let calls=0;
  t.mock.method(CustomerPricingService,"getContext",async()=>null);
  t.mock.method(PublicAvailabilityContextService,"fromRequest",async()=>null);
  t.mock.method(PublicCatalogService,"getNewArrivals",async options=>{calls++;assert.equal(options.page,"2");return{products:[],pagination:{page:2,total:100,pages:5,pageSize:24}};});
  const res={statusCode:200,set(){return this;},status(value){this.statusCode=value;return this;},json(value){this.body=value;return this;}};
  await getCategoryProducts({params:{slug:"new-arrivals"},query:{page:"2",locale:"uk"},auth:null},res);
  assert.equal(calls,1);assert.equal(res.statusCode,200);assert.equal(res.body.pagination.total,100);
});
