import {createServer} from 'node:http';
import worker from './worker/index.js';
import {localDB} from './local-db.mjs';
const DB=localDB();
createServer(async(req,res)=>{
 const headers=new Headers(req.headers);
 const base='http://'+req.headers.host;
 headers.set('oai-authenticated-user-id','preview');
 headers.set('oai-authenticated-user-email','preview@sites.test');
 if(req.method==='POST')headers.set('origin',base);
 const body=[];for await(const chunk of req)body.push(chunk);
 const response=await worker.fetch(new Request(base+req.url,{headers,method:req.method,body:body.length?Buffer.concat(body):undefined}),{DB});
 res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
}).listen(Number(process.env.PORT||4173),'127.0.0.1');
