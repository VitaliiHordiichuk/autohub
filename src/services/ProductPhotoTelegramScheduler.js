import{areBackgroundJobsEnabled}from'../config/backgroundJobs.js';
import{claimPhotoTelegramDelivery,loadPhotoTelegramDelivery,finishPhotoTelegramDelivery}from'../repositories/ProductPhotoTelegramRepository.js';
import{sendSpecialOrderInquiryTelegram}from'./SpecialOrderInquiryNotificationService.js';

const escape=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function buildPhotoRequestMessage(request){
  return{parse_mode:'HTML',text:[`📷 <b>Запит фото №${escape(request.id)}</b>`,'',`Артикул: <code>${escape(request.article)}</code>`,
    escape(request.product_name),`Телефон: <code>${escape(request.contact_phone)}</code>`,
    `Зв’язок: ${escape({VIBER:'Viber',TELEGRAM:'Telegram',WHATSAPP:'WhatsApp',PHONE:'Телефонний дзвінок'}[request.messenger]||'Телефон')}`].join('\n'),
    reply_markup:{inline_keyboard:[[{text:'Відкрити заявку',url:`https://maka.com.ua/uk/admin/photo-requests?request=${encodeURIComponent(request.id)}`}]]}};
}
export async function processPhotoTelegramDelivery({claim=claimPhotoTelegramDelivery,load=loadPhotoTelegramDelivery,finish=finishPhotoTelegramDelivery,transport=sendSpecialOrderInquiryTelegram,logger=console}={}){
  const delivery=await claim();if(!delivery)return'EMPTY';if(delivery.status==='FAILED')return'FAILED';
  try{
    const data=await load(delivery);if(!data)return'CLAIM_LOST';
    if(data.skip){await finish(delivery,'SKIPPED');return'SKIPPED';}
    if(data.retry){await finish(delivery,'RETRY');return'RETRY';}
    await transport(data.chatId,buildPhotoRequestMessage(data.request));await finish(delivery,'SENT');return'SENT';
  }catch{
    try{await finish(delivery,'RETRY');}catch{logger.error('Photo request retry state unavailable');}
    logger.error('Photo request Telegram delivery failed');return'RETRY';
  }
}
let started=false;
export function startPhotoTelegramScheduler(env=process.env,{process:processDelivery=processPhotoTelegramDelivery,schedule=setInterval,logger=console}={}){
  if(started||!areBackgroundJobsEnabled(env)||env.NODE_ENV==='test'||!String(env.TELEGRAM_BOT_TOKEN||'').trim())return false;
  started=true;let busy=false;
  const tick=async()=>{if(busy)return;busy=true;try{for(let i=0;i<10;i++)if(await processDelivery()==='EMPTY')break;}catch{logger.error('Photo request delivery batch failed');}finally{busy=false;}};
  const timer=schedule(()=>{void tick();},15000);timer.unref?.();void tick();return true;
}
