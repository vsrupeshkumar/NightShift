import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localDB} from './local-db.mjs';
import worker,{workspace} from './worker/index.js';
const root='https://example.test';
const repo='vsrupeshkumar/nightshift';
const connect={action:'connect',repo};
function call(db,user,body,github,origin=root){
 const headers=user?{'oai-authenticated-user-id':user}:{};
 if(body)Object.assign(headers,{origin,'Content-Type':'application/json'});
 return workspace(new Request(root+'/api/workspace',{headers,method:body?'POST':'GET',body:JSON.stringify(body)}),db,github);
}
const pull=revision=>async()=>Response.json([{number:8,title:'Review',user:{login:'dev'},head:{sha:revision},state:'open'}]);
test('anonymous, cross-origin, malformed and unavailable repositories',async()=>{
 const db=localDB();
 assert.equal((await call(db,null)).status,401);
 assert.equal((await call(db,'alice',connect,pull('a'),'https://other.test')).status,403);
 for(const name of ['../invalid','org/..','https://other.test/foo','a/b?x=2'])assert.equal((await call(db,'alice',{...connect,repo:name})).status,400);
 for(const status of [404,429,500])assert.equal((await call(db,'alice',connect,async()=>new Response('',{status}))).status,status===500?502:status);
 assert.equal((await (await call(db,'alice')).json()).repo,undefined);
});
test('progress follows identity and exact revision, including reopen and undo',async()=>{
 const db=localDB();
 const get=async(user,body,sha='a')=>(await call(db,user,body,pull(sha))).json();
 for(const u of ['alice','bob'])await get(u,connect);
 const mark={repo,action:'review',number:8,revision:'a',done:true};
 await get('alice',mark);
 await get('alice',{repo,action:'variant',variant:'latest'});
 assert.ok((await get('alice')).rows[0].done);
 assert.equal((await get('alice')).variant,'latest');
 assert.equal((await get('bob')).variant,'oldest');
 assert.equal((await get('bob')).rows[0].done,null);
 assert.equal((await get('alice',undefined,'b')).rows[0].changed,true);
 assert.equal((await call(db,'alice',mark,pull('b'))).status,409);
 assert.equal((await get('alice',{...mark,done:false})).rows[0].done,null);
});
test('live GitHub repository with D1-compatible storage',{skip:!process.env.LIVE},async()=>{
 const env={DB:localDB()};
 const send=async body=>{
 const res=await worker.fetch(new Request(root+'/api/workspace',{headers:{'oai-authenticated-user-id':'integration',origin:root,'content-type':'application/json'},method:body?'POST':'GET',body:JSON.stringify(body)}),env);
 const data=await res.json();assert.equal(res.status,200,data.error);return data;
 };
 const data=await send(connect);
 const {number,revision}=data.rows[0];
 console.log(data.repo,data.rows.length,number,revision);
 await send({action:'review',repo,number,revision,done:true});
 assert.ok((await send()).rows.find(row=>row.number===number).done);
});

test('new account, repository switch, private review counts and stale tab handling',async()=>{
 const db=localDB();
 const first=await call(db,'owner');
 assert.deepEqual(await first.json(),{name:'Reviewer'});
 const open=async body=>(await call(db,'owner',body,pull('x'))).json();
 await open({...connect,repo:'https://github.com/vsrupeshkumar/NightShift.git'});
 const mark={action:'review',repo,number:8,revision:'x',done:true};
 await open(mark);
 const other=await open({...connect,repo:'octocat/hello-world'});
 assert.equal(other.rows[0].done,null);
 assert.equal((await call(db,'owner',mark,pull('x'))).status,409);
 assert.ok((await open(connect)).rows[0].done);
});
test('private response headers and browser entry point',async()=>{
 const response=await worker.fetch(new Request(root),{});
 assert.match(response.headers.get('cache-control'),/no-store/);
 const html=await response.text();
 assert.match(html,/signin-with-chatgpt/);
 assert.match(html,/signout-with-chatgpt/);
 assert.match(html,/Participants/);
 assert.equal((await worker.fetch(new Request(root+'/api/workspace'),{})).status,401);
});
