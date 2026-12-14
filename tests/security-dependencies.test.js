import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { simpleParser } from 'mailparser';
import * as XLSX from 'xlsx';
import { ImportFileParserService } from '../src/services/ImportFileParserService.js';

async function serverFor(t, app) {
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return `http://127.0.0.1:${server.address().port}`;
}

test('JSON parser handles compressed requests, rejects invalid data and remains responsive', async t=>{
  const app=express();
  app.use(express.json({limit:'32kb'}));
  app.post('/json',(req,res)=>res.json(req.body));
  app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.type}));
  const url=await serverFor(t,app);
  const request=(body,encoding)=>fetch(url+'/json',{method:'POST',headers:{'Content-Type':'application/json',...(encoding?{'Content-Encoding':encoding}:{})},body});
  assert.deepEqual(await (await request(gzipSync('{"ok":true}'),'gzip')).json(),{ok:true});
  assert.equal((await request(Buffer.from('broken gzip'),'gzip')).status,400);
  assert.equal((await request('{broken')).status,400);
  assert.equal((await request(gzipSync(JSON.stringify({value:'x'.repeat(40000)})),'gzip')).status,413);
  assert.deepEqual(await (await request('{"alive":true}')).json(),{alive:true});
});

test('multipart uploads retain file bytes, asynchronous disk storage and size rejection',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'maka-upload-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const app=express();
  const upload=multer({storage:multer.diskStorage({
    destination(req,file,cb){setImmediate(()=>cb(null,dir));},
    filename(req,file,cb){cb(null,'fixture.txt');},
  }),limits:{fileSize:1024*1024}});
  app.post('/upload',upload.single('file'),async(req,res)=>res.json({name:req.file.originalname,content:await readFile(req.file.path,'utf8')}));
  app.use((error,req,res,next)=>res.status(400).json({code:error.code}));
  const url=await serverFor(t,app);
  const content='A2711800109;Фільтр;1250.00;3\r\n';
  const send=async text=>{const form=new FormData();form.append('file',new Blob([text]),'price.txt');return fetch(url+'/upload',{method:'POST',body:form});};
  assert.deepEqual(await (await send(content)).json(),{name:'price.txt',content});
  const limited=await send('x'.repeat(1024*1024+1));
  assert.equal(limited.status,400);
  assert.equal((await limited.json()).code,'LIMIT_FILE_SIZE');
  assert.equal((await send(content)).status,200);
});

test('price email parser preserves XLSX attachment, sender, Cyrillic subject and quantities',async()=>{
  const workbook=XLSX.utils.book_new();
  const rows=[['Артикул','Назва','Ціна','Залишок'],['A2711800109','Фільтр',1250.25,3]];
  XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet(rows),'Прайс');
  const bytes=XLSX.write(workbook,{type:'buffer',bookType:'xlsx'});
  const encoded=value=>`=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`;
  const raw=[
    'From: Supplier <supplier@test.invalid>', 'To: import@test.invalid',
    'Date: Sun, 13 Dec 2026 12:00:00 +0200',`Subject: ${encoded('Прайс запчастин')}`,
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="fixture"','',
    '--fixture','Content-Type: text/plain; charset=UTF-8','','Тестове вкладення',
    '--fixture','Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    `Content-Disposition: attachment; filename="${encoded('Прайс.xlsx')}"`,'Content-Transfer-Encoding: base64','',bytes.toString('base64'),
    '--fixture--','',
  ].join('\r\n');
  const mail=await simpleParser(raw);
  assert.equal(mail.from.value[0].address,'supplier@test.invalid');
  assert.equal(mail.subject,'Прайс запчастин');
  assert.equal(mail.attachments.length,1);
  assert.equal(mail.attachments[0].filename,'Прайс.xlsx');
  assert.deepEqual(mail.attachments[0].content,bytes);
  const parsed=await ImportFileParserService.parseFileBuffer({buffer:mail.attachments[0].content,fileType:'XLSX',startRow:2});
  assert.deepEqual(parsed[0].map(String),rows[1].map(String));
});
