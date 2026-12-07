import{randomUUID}from'node:crypto';
import{pool}from'../config/db.js';
import{photoRequestId}from'../services/ProductPhotoRequestService.js';

export async function claimPhotoTelegramDelivery(db=pool){
  const token=randomUUID();
  const result=await db.query(`WITH next AS(
    SELECT id FROM user_notifications WHERE type='PRODUCT_PHOTO_REQUEST' AND payload #>> '{telegramPhoto,version}'='1'
    AND ((payload #>> '{telegramPhoto,status}'='PENDING' AND CASE WHEN(payload #>> '{telegramPhoto,nextAttemptAt}')~'^[0-9]{1,12}$' THEN(payload #>> '{telegramPhoto,nextAttemptAt}')::bigint ELSE 0 END<=EXTRACT(EPOCH FROM NOW()))
      OR(payload #>> '{telegramPhoto,status}'='IN_FLIGHT' AND CASE WHEN(payload #>> '{telegramPhoto,leaseUntil}')~'^[0-9]{1,12}$' THEN(payload #>> '{telegramPhoto,leaseUntil}')::bigint ELSE 0 END<=EXTRACT(EPOCH FROM NOW())))
    ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE user_notifications n SET payload=jsonb_set(n.payload,'{telegramPhoto}',(n.payload->'telegramPhoto')||jsonb_build_object(
      'status',CASE WHEN n.created_at<NOW()-INTERVAL '7 days' OR CASE WHEN(n.payload #>> '{telegramPhoto,attempts}')~'^[0-9]{1,2}$' THEN(n.payload #>> '{telegramPhoto,attempts}')::integer ELSE 8 END>=8 THEN 'FAILED' ELSE 'IN_FLIGHT' END,
      'attempts',CASE WHEN(n.payload #>> '{telegramPhoto,attempts}')~'^[0-9]{1,2}$' THEN(n.payload #>> '{telegramPhoto,attempts}')::integer ELSE 8 END+1,'claimToken',$1::text,
      'leaseUntil',FLOOR(EXTRACT(EPOCH FROM NOW()))::bigint+120))
    FROM next WHERE n.id=next.id RETURNING n.id::text,n.payload #>> '{telegramPhoto,status}' AS status`,[token]);
  const row=result.rows[0];return row?{id:row.id,claimToken:token,status:row.status}:null;
}
function identity(delivery){
  if(!/^[a-f0-9-]{36}$/i.test(delivery?.claimToken||''))throw new Error('INVALID_PHOTO_DELIVERY_CLAIM');
  return[photoRequestId(delivery?.id),delivery.claimToken];
}
export async function loadPhotoTelegramDelivery(delivery,db=pool){
  const row=(await db.query(`SELECT n.user_id AS staff_user_id,n.payload,r.*,s.telegram_chat_id::text AS chat_id,
    (u.is_active=TRUE AND ep.access_enabled=TRUE AND ep.telegram_allowed=TRUE AND ep.removed_at IS NULL
      AND ep.staff_role IN('ADMIN','MANAGER')) AS authorized,
    (s.notifications_enabled=TRUE AND s.telegram_chat_id=s.telegram_user_id AND s.telegram_chat_id>0) AS connected,
    (SELECT MIN(n2.user_id) FROM user_notifications n2 JOIN makatron_staff_links s2 ON s2.user_id=n2.user_id
      JOIN users u2 ON u2.id=n2.user_id JOIN employee_profiles ep2 ON ep2.user_id=n2.user_id
      WHERE n2.type='PRODUCT_PHOTO_REQUEST' AND n2.payload->>'photoRequestId'=n.payload->>'photoRequestId'
        AND s2.telegram_chat_id=s.telegram_chat_id AND s2.notifications_enabled=TRUE AND s2.telegram_chat_id=s2.telegram_user_id
        AND u2.is_active=TRUE AND ep2.access_enabled=TRUE AND ep2.telegram_allowed=TRUE
        AND ep2.removed_at IS NULL AND ep2.staff_role IN('ADMIN','MANAGER')) AS canonical_user
    FROM user_notifications n LEFT JOIN product_photo_requests r ON r.id::text=n.payload->>'photoRequestId'
    LEFT JOIN users u ON u.id=n.user_id LEFT JOIN employee_profiles ep ON ep.user_id=u.id
    LEFT JOIN makatron_staff_links s ON s.user_id=u.id
    WHERE n.id=$1 AND n.type='PRODUCT_PHOTO_REQUEST' AND n.payload #>> '{telegramPhoto,version}'='1'
      AND n.payload #>> '{telegramPhoto,claimToken}'=$2 AND n.payload #>> '{telegramPhoto,status}'='IN_FLIGHT'
      AND (n.payload #>> '{telegramPhoto,leaseUntil}')::bigint>EXTRACT(EPOCH FROM NOW())`,identity(delivery))).rows[0];
  if(!row)return null;
  if(row.authorized!==true||!row.id||row.status==='CLOSED')return{skip:true};
  if(!row.connected)return{retry:true};
  if(String(row.staff_user_id)!==String(row.canonical_user))return{skip:true};
  return{request:row,chatId:photoRequestId(row.chat_id)};
}
export async function finishPhotoTelegramDelivery(delivery,outcome,db=pool){
  if(!['SENT','SKIPPED','RETRY'].includes(outcome))throw new Error('INVALID_PHOTO_DELIVERY_OUTCOME');
  const result=await db.query(`UPDATE user_notifications n SET payload=jsonb_set(n.payload,'{telegramPhoto}',(n.payload->'telegramPhoto')||jsonb_build_object(
    'status',CASE WHEN $3='SENT' THEN 'SENT' WHEN $3='SKIPPED' THEN 'SKIPPED'
      WHEN (n.payload #>> '{telegramPhoto,attempts}')::integer>=8 THEN 'FAILED' ELSE 'PENDING' END,
    'claimToken',NULL,'leaseUntil',NULL,'lastErrorCode',CASE WHEN $3='RETRY' THEN 'SEND_FAILED' ELSE NULL END,
    'nextAttemptAt',FLOOR(EXTRACT(EPOCH FROM NOW()))::bigint+LEAST(3600,30*POWER(2,LEAST(8,(n.payload #>> '{telegramPhoto,attempts}')::integer)-1))::integer))
    WHERE n.id=$1 AND n.type='PRODUCT_PHOTO_REQUEST' AND n.payload #>> '{telegramPhoto,claimToken}'=$2
      AND n.payload #>> '{telegramPhoto,status}'='IN_FLIGHT' AND (n.payload #>> '{telegramPhoto,leaseUntil}')::bigint>EXTRACT(EPOCH FROM NOW())
    RETURNING id`,[...identity(delivery),outcome]);
  if(result.rowCount!==1)throw new Error('PHOTO_DELIVERY_CLAIM_LOST');
}
