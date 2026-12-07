import {Router} from 'express';
import {isIP} from 'node:net';
import {optionalSessionAuth,requireAuth,requireRole} from '../middleware/auth.middleware.js';
import {createPhotoRequest,listPhotoRequests,updatePhotoRequest} from '../services/ProductPhotoRequestService.js';

export function photoRequestClientIp(req){
  const remote=req.socket?.remoteAddress||req.ip||'';
  const loopback=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote);
  const forwarded=req.headers?.['x-real-ip'];
  return loopback&&typeof forwarded==='string'&&isIP(forwarded)?forwarded:remote;
}
export function photoRequestHandlers({create=createPhotoRequest,list=listPhotoRequests,update=updatePhotoRequest,logger=console}={}){
  const wrap=fn=>async(req,res)=>{
    res.set('Cache-Control','no-store');
    try{return await fn(req,res);}catch(error){
      const status=[400,404,409,429,503].includes(error.statusCode)?error.statusCode:500;
      if(status===500)logger.error('Product photo request operation failed');
      if(status===429)res.set('Retry-After','900');
      return res.status(status).json({success:false,code:status===500?'PHOTO_REQUEST_UNAVAILABLE':error.code});
    }
  };
  return{
    create:wrap(async(req,res)=>res.status(201).json({success:true,request:await create({input:req.body,userId:req.auth?.userId||null,ip:photoRequestClientIp(req)})})),
    list:wrap(async(req,res)=>res.json({success:true,...await list(req.query)})),
    update:wrap(async(req,res)=>res.json({success:true,request:await update(req.params.id,req.body,req.auth.userId)})),
  };
}
export function createPhotoRequestRouters({handlers=photoRequestHandlers()}={}){
  const publicRouter=Router(),managerRouter=Router();
  publicRouter.post('/',optionalSessionAuth,handlers.create);
  managerRouter.use(requireAuth,requireRole('ADMIN','MANAGER'));
  managerRouter.get('/',handlers.list);managerRouter.patch('/:id',handlers.update);
  return{publicRouter,managerRouter};
}
const routers=createPhotoRequestRouters();
export const publicProductPhotoRequestRouter=routers.publicRouter;
export const managerProductPhotoRequestRouter=routers.managerRouter;
