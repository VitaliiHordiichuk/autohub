import { ClientSearchHistoryRepository } from "../repositories/ClientSearchHistoryRepository.js";

export async function getClientSearchHistory(req,res){
  try{
    const expected=req.method==='PUT'?req.body?.expectedUserId:req.query?.expectedUserId;
    // GET remains compatible with already-open old tabs.
    if(expected!==undefined||req.method==='PUT'){
      if(!Number.isInteger(Number(expected))||Number(expected)<=0)return res.status(400).json({success:false,error:'Потрібен коректний expectedUserId'});
      if(Number(expected)!==Number(req.auth.userId))return res.status(409).json({success:false,error:'Обліковий запис змінився'});
    }
    if(req.method==='PUT')await ClientSearchHistoryRepository.merge({userId:req.auth.userId,items:req.body?.items});
    const history=await ClientSearchHistoryRepository.list({
      userId:req.auth.userId,search:req.query.search,limit:req.query.limit,
    });
    res.set('Cache-Control','private, no-store');
    return res.json({success:true,history});
  }catch(error){
    if(error.statusCode===400)return res.status(400).json({success:false,error:error.message});
    console.error("Ошибка истории поиска клиента:",error);
    return res.status(500).json({success:false,error:"Не удалось загрузить историю поиска"});
  }
}
