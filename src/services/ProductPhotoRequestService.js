import {createHmac} from 'node:crypto';
import {parsePhoneNumberFromString} from 'libphonenumber-js';
import {pool} from '../config/db.js';
import {transaction} from '../db/transaction.js';
import {normalizeArticle} from './articleEngine/normalize.js';
import {publicProductName} from './ProductNameService.js';
import {NotificationRepository} from '../repositories/NotificationRepository.js';
import {ProductRepository} from '../repositories/ProductRepository.js';
import {presentPublicOffers} from './OfferService.js';

export function photoRequestError(code,statusCode=400){
  return Object.assign(new Error(code),{code,statusCode});
}
export function photoRequestId(value){
  const id=String(value??'');
  if(!/^[1-9][0-9]{0,18}$/.test(id)||BigInt(id)>9223372036854775807n)throw photoRequestError('INVALID_REQUEST');
  return id;
}
export function validatePhotoRequest(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw photoRequestError('INVALID_REQUEST');
  if(String(input.website??'').trim())throw photoRequestError('REQUEST_REJECTED');
  if(input.consent!==true)throw photoRequestError('CONSENT_REQUIRED');
  if(typeof input.article!=='string'||!/^[\p{L}\p{N}\s./_-]{1,120}$/u.test(input.article))throw photoRequestError('ARTICLE_INVALID');
  const article=normalizeArticle(input.article);if(!article)throw photoRequestError('ARTICLE_INVALID');
  const rawPhone=String(input.phone??'').trim();
  if(rawPhone.length>32||!/^[+\d\s().-]+$/.test(rawPhone))throw photoRequestError('PHONE_INVALID');
  const phone=parsePhoneNumberFromString(rawPhone,'UA');
  if(!phone?.isValid())throw photoRequestError('PHONE_INVALID');
  if(!['VIBER','TELEGRAM','WHATSAPP','PHONE'].includes(input.messenger))throw photoRequestError('MESSENGER_INVALID');
  return{article,phone:phone.number,messenger:input.messenger,locale:['uk','ru','en'].includes(input.locale)?input.locale:'uk'};
}
export function photoRequestIpKey(ip,secret=process.env.AUTH_JWT_SECRET){
  if(typeof secret!=='string'||secret.length<32)throw photoRequestError('PHOTO_REQUEST_UNAVAILABLE',503);
  return createHmac('sha256',secret).update('product-photo-request-v1\0'+String(ip||'unknown')).digest('hex');
}
export async function createPhotoRequest({input,userId=null,ip},deps={}){
  const data=validatePhotoRequest(input),ipKey=photoRequestIpKey(ip,deps.ipSecret);
  const run=deps.runTransaction||transaction,notify=deps.notify||NotificationRepository.createForStaff;
  const saved=await run(async db=>{
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1),14001)',[data.phone]);
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1),14002)',[ipKey]);
    const product=(await db.query(`SELECT p.id,p.article,p.name,
      CASE WHEN EXISTS(SELECT 1 FROM product_translations t WHERE t.product_id=p.id AND t.provider='MANUAL' AND t.name=p.name) THEN 'MANUAL' ELSE NULL END AS name_provider
      FROM products p WHERE p.is_active=TRUE AND
      (p.article_normalized=$1 OR UPPER(REGEXP_REPLACE(p.article,'[^A-Za-z0-9]','','g'))=$1)
      ORDER BY CASE WHEN p.article_normalized=$1 THEN 0 ELSE 1 END,p.id LIMIT 1 FOR SHARE OF p`,[data.article])).rows[0];
    if(!product)throw photoRequestError('PRODUCT_NOT_FOUND',404);
    if((await db.query('SELECT 1 FROM product_images WHERE product_id=$1 LIMIT 1',[product.id])).rowCount)throw photoRequestError('PHOTO_ALREADY_AVAILABLE',409);
    const offers=presentPublicOffers(await ProductRepository.findOffersByProductIds([product.id],null,db),null,data.locale);
    if(!offers.some(offer=>offer.sourceType==='OWN_STOCK'&&offer.isAvailable===true&&offer.availabilityStatus==='AVAILABLE'))throw photoRequestError('PHOTO_NOT_IN_STOCK',409);
    const counts=(await db.query(`SELECT
      COUNT(*) FILTER(WHERE contact_phone=$1 AND created_at>=NOW()-INTERVAL '1 hour')::integer AS phone_hour,
      COUNT(*) FILTER(WHERE contact_phone=$1)::integer AS phone_day,
      COUNT(*) FILTER(WHERE ip_key=$3 AND created_at>=NOW()-INTERVAL '1 hour')::integer AS ip_hour,
      COUNT(*) FILTER(WHERE ip_key=$3)::integer AS ip_day,
      COUNT(*) FILTER(WHERE contact_phone=$1 AND product_id=$2 AND status<>'CLOSED')::integer AS duplicate
      FROM product_photo_requests WHERE created_at>=NOW()-INTERVAL '24 hours' AND(contact_phone=$1 OR ip_key=$3)`,[data.phone,product.id,ipKey])).rows[0];
    if(counts.duplicate>0)throw photoRequestError('DUPLICATE_PHOTO_REQUEST',429);
    if(counts.phone_hour>=3||counts.phone_day>=10||counts.ip_hour>=10||counts.ip_day>=30)throw photoRequestError('PHOTO_REQUEST_RATE_LIMIT',429);
    const row=(await db.query(`INSERT INTO product_photo_requests(product_id,user_id,article,product_name,contact_phone,messenger,locale,ip_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id::text,created_at`,[product.id,userId,product.article,publicProductName(product.name,product.name_provider),data.phone,data.messenger,data.locale,ipKey])).rows[0];
    await notify({eventKey:`product-photo:${row.id}`,type:'PRODUCT_PHOTO_REQUEST',payload:{photoRequestId:row.id,article:product.article,
      telegramPhoto:{version:1,status:'PENDING',attempts:0,nextAttemptAt:0}}},db);
    return row;
  });
  return{id:saved.id,createdAt:saved.created_at};
}
export function mapPhotoRequest(row){
  return{id:String(row.id),productId:Number(row.product_id),article:row.article,name:row.product_name,phone:row.contact_phone,
    messenger:row.messenger,status:row.status,createdAt:row.created_at,updatedAt:row.updated_at};
}
export async function listPhotoRequests(query={},db=pool){
  const status=query.status||'OPEN';
  if(!['OPEN','ALL','NEW','IN_PROGRESS','CLOSED'].includes(status))throw photoRequestError('INVALID_REQUEST');
  const page=Number(query.page||1);if(!Number.isSafeInteger(page)||page<1||page>10000)throw photoRequestError('INVALID_REQUEST');
  const id=query.request?photoRequestId(query.request):null;
  const where=`($1='ALL' OR($1='OPEN' AND status<>'CLOSED') OR status=$1) AND($2::bigint IS NULL OR id=$2)`;
  const result=await db.query(`SELECT *,COUNT(*) OVER()::integer AS total FROM product_photo_requests WHERE ${where}
    ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET $3`,[id?'ALL':status,id,(page-1)*20]);
  return{items:result.rows.map(mapPhotoRequest),total:Number(result.rows[0]?.total||0),page};
}
export async function updatePhotoRequest(id,input,userId,db=pool){
  if(!['NEW','IN_PROGRESS','CLOSED'].includes(input?.status))throw photoRequestError('INVALID_REQUEST');
  const result=await db.query(`UPDATE product_photo_requests SET status=$2,handled_by=$3,updated_at=NOW() WHERE id=$1 RETURNING *`,[photoRequestId(id),input.status,userId]);
  if(!result.rowCount)throw photoRequestError('PHOTO_REQUEST_NOT_FOUND',404);
  return mapPhotoRequest(result.rows[0]);
}
