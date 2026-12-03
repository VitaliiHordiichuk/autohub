import { pool } from "../config/db.js";

export const SEARCH_HISTORY_LIMIT=50;
export const SEARCH_HISTORY_DAYS=30;

export function normalizeSearchHistoryItems(items,now=new Date()) {
  if(!Array.isArray(items)||items.length>SEARCH_HISTORY_LIMIT){
    throw Object.assign(new Error("items має містити не більше 50 пошуків"),{statusCode:400});
  }
  const latest=new Map(),time=now.getTime();
  for(const item of items){
    const query=typeof item?.query==='string'?item.query.trim():'';
    const timestamp=Date.parse(typeof item?.createdAt==='string'?item.createdAt:'');
    if(!query||query.length>255||!Number.isFinite(timestamp)
      ||timestamp<=time-SEARCH_HISTORY_DAYS*86400000||timestamp>time+300000)continue;
    const key=query.toLowerCase();
    const entry={query,key,createdAt:new Date(Math.min(timestamp,time)),found:null,searchedArticle:null,productId:null};
    if(!latest.has(key)||latest.get(key).createdAt<entry.createdAt)latest.set(key,entry);
  }
  return [...latest.values()].sort((a,b)=>b.createdAt-a.createdAt);
}

async function store(userId,entries) {
  if(!entries.length)return;
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
    for(const entry of entries){
      await db.query(`
        INSERT INTO account_search_history(user_id,raw_query,normalized_query,created_at,found,searched_article,exact_product_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(user_id,normalized_query) DO UPDATE SET
          raw_query=CASE WHEN EXCLUDED.created_at>=account_search_history.created_at THEN EXCLUDED.raw_query ELSE account_search_history.raw_query END,
          found=CASE WHEN EXCLUDED.created_at>=account_search_history.created_at AND EXCLUDED.found IS NOT NULL THEN EXCLUDED.found ELSE account_search_history.found END,
          searched_article=CASE WHEN EXCLUDED.created_at>=account_search_history.created_at AND EXCLUDED.found IS NOT NULL THEN EXCLUDED.searched_article ELSE account_search_history.searched_article END,
          exact_product_id=CASE WHEN EXCLUDED.created_at>=account_search_history.created_at AND EXCLUDED.found IS NOT NULL THEN EXCLUDED.exact_product_id ELSE account_search_history.exact_product_id END,
          created_at=GREATEST(account_search_history.created_at,EXCLUDED.created_at)
      `,[userId,entry.query,entry.key,entry.createdAt,entry.found,entry.searchedArticle,entry.productId]);
    }
    await db.query("DELETE FROM account_search_history WHERE user_id=$1 AND created_at<=CURRENT_TIMESTAMP-INTERVAL '30 days'",[userId]);
    await db.query(`DELETE FROM account_search_history WHERE user_id=$1 AND id NOT IN(
      SELECT id FROM account_search_history WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2
    )`,[userId,SEARCH_HISTORY_LIMIT]);
    await db.query('COMMIT');
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}

export const ClientSearchHistoryRepository={
  async list({userId,search='',limit=20},db=pool){
    const result=await db.query(`
      SELECT h.id,h.raw_query,h.normalized_query,h.searched_article,h.found,h.created_at,
        p.article AS product_article,p.name AS product_name
      FROM account_search_history h LEFT JOIN products p ON p.id=h.exact_product_id
      WHERE h.user_id=$1 AND h.created_at>CURRENT_TIMESTAMP-INTERVAL '30 days'
        AND ($2='' OR h.raw_query ILIKE '%'||$2||'%' OR h.searched_article ILIKE '%'||$2||'%')
      ORDER BY h.created_at DESC,h.id DESC LIMIT $3
    `,[userId,String(search).trim().slice(0,255),Math.trunc(Math.min(50,Math.max(1,Number(limit)||20)))]);
    return result.rows.map(row=>({id:Number(row.id),query:row.raw_query,normalized:row.normalized_query,
      searchedArticle:row.searched_article,found:row.found!==false,createdAt:row.created_at,
      productArticle:row.product_article,productName:row.found===false?null:row.product_name}));
  },
  async merge({userId,items}){await store(userId,normalizeSearchHistoryItems(items));},
  async remember({userId,query,found,searchedArticle=null,productId=null}){
    const entries=normalizeSearchHistoryItems([{query,createdAt:new Date().toISOString()}]);
    if(entries.length){Object.assign(entries[0],{found:found===true,searchedArticle,productId});await store(userId,entries);}
  },
};
