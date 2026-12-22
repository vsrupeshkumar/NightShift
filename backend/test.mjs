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

import {teams} from './worker/index.js';
function client(db,user,github=pull('sha1')) {
 return async (body,expected=200)=>{
  const request=new Request(root+'/api/teams',{method:body?'POST':'GET',
    headers:{origin:root,'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})},body:JSON.stringify(body)});
  const res=await teams(request,db,github);
  const data=await res.json();
  assert.equal(res.status,expected,JSON.stringify(data).slice(0,120));
  return data;
 };
}
test('invite redemption, membership boundaries, removal, revocation and expiry',async()=>{
 const db=localDB(),a=client(db,'a'),b=client(db,'b'),c=client(db,'c');
 await client(db,null)(undefined,401);
 const {team}=await a({action:'create',title:'Night crew',nickname:'Alex'},201);
 const join={action:'join',nickname:'Bea'};
 const invite=()=>a({action:'invite',team});
 const {code}=await invite();
 await b({action:'overview',team},403);
 await b({...join,code});
 await c({...join,code,nickname:'Chris'},409);
 const info=await b({action:'overview',team});
 assert.equal(info.members.length,2);
 assert.equal(info.me.nickname,'Bea');
 assert.ok(!JSON.stringify(info).includes(code));
 await b({action:'invite',team},403);
 await b({action:'add',repo,team},403);
 await a({action:'remove',team,member:info.me.member});
 await b({action:'overview',team},403);
 await c({...join,code},409);
 const revoked=await invite();
 await a({action:'revoke',team});
 await b({...join,code:revoked.code},409);
 const expired=await invite();
 db.prepare('UPDATE team_invites SET expires=0 WHERE code=?').bind(expired.code).run();
 await b({...join,code:expired.code},409);
 assert.deepEqual((await b()).teams,[]);
});
async function exercise(db,github){
 const a=client(db,'a',github),b=client(db,'b',github);
 const {team}=await a({action:'create',title:'Review',nickname:'A'},201);
 const {code}=await a({action:'invite',team});
 await b({action:'join',nickname:'B',code});
 const project={repo,team};
 const board=await a({...project,action:'add'});
 assert.equal(board.projects[0],repo);
 const {number,revision}=board.rows[0];
 const item={...project,number,revision};
 const select=result=>result.rows.find(p=>p.number===number);
 const claimed=await b({...item,action:'claim'});
 await a({...item,action:'claim'},409);
 await a({...item,action:'complete'},409);
 await b({...item,action:'complete'});
 const seen=select(await a({...project,action:'board'}));
 assert.ok(seen.done);
 assert.equal(seen.reviewer,claimed.me.member);
 await b({...item,action:'reopen'});
 await b({...item,action:'release'});
 return {a,b,team,item,project};
}
test('two reviewers share a queue, retain exclusive claims and invalidate stale revisions',async()=>{
 const db=localDB();
 const {a,b,team,item,project}=await exercise(db,pull('sha1'));
 await a({...item,action:'claim'});
 const next=client(db,'b',pull('sha2'));
 await next({...item,action:'claim'},409);
 const data=await next({...project,action:'board'});
 assert.ok(data.rows[0].changed);
 assert.equal(data.rows[0].reviewer,null);
 await next({...item,revision:'sha2',action:'claim'});
 await b({action:'leave',team});
 assert.equal((await next(undefined)).teams.length,0);
 await a({...project,repo:'other/project',action:'board'},404);
});
test('live GitHub team workflow through two identities',{skip:!process.env.LIVE},async()=>{
 const response=await fetch('https://api.github.com/repos/'+repo+'/pulls?state=all&per_page=50');
 assert.ok(response.ok);
 const data=await response.json();
 await exercise(localDB(),async()=>Response.json(data));
});

test('public page loads with team controls, while team records require sign-in',async()=>{
 const html=await (await worker.fetch(new Request(root),{})).text();
 for(const id of ['shared','personal','teamSelect','invite','join','scope','roster','tasks'])assert.ok(html.includes('id="'+id+'"'));
 const {Script}=await import('node:vm');
 new Script(html.split('<script>')[1].split('</script>')[0]);
 const res=await worker.fetch(new Request(root+'/api/teams'),{DB:localDB()});
 assert.equal(res.status,401);
 assert.match(res.headers.get('cache-control'),/no-store/);
});

test('team sync is restricted, reflects new assignments and avoids GitHub calls',async()=>{
 const db=localDB(), {item,a,project}=await exercise(db,pull('sha1'));
 const sync={...project,action:'sync'};
 const observer=client(db,'b',()=>{throw Error('sync should use D1 only')});
 assert.equal((await observer(sync)).assignments.length,0);
 await a({...item,action:'claim'});
 assert.equal((await observer(sync)).assignments[0].done,0);
 await a({...item,action:'complete'});
 assert.equal((await observer(sync)).assignments[0].done,1);
 await client(db,'other')(sync,403);
 await observer({...sync,repo:'other/private'},404);
});

test('GitHub fetch uses supported Worker redirect modes and preserves failure status',async()=>{
 const db=localDB();
 const response=await call(db,'alice',connect,async(url,options)=>{
   assert.equal(options.redirect,'manual');
   return new Response('',{status:429});
 });
 assert.equal(response.status,429);
});

import {repositorySnapshot} from './worker/index.js';
test('a shared snapshot never includes personal metadata, marks stale results and drops inaccessible repositories',async()=>{
 const db=localDB(),start=Date.now();
 const data=await repositorySnapshot(db,repo,pull('v1'),start);
 data.rows[0].reviewer='private';
 const limited=async()=>new Response('',{status:429});
 const cached=await repositorySnapshot(db,repo,limited,start+3000);
 assert.equal(cached.rows[0].reviewer,undefined);
 assert.equal(cached.stale,false);
 assert.equal((await repositorySnapshot(db,repo,limited,start+180000)).stale,true);
 assert.equal((await repositorySnapshot(db,repo,limited,start+3600001)).status,429);
 const missing=async()=>new Response('',{status:404});
 assert.equal((await repositorySnapshot(db,repo,missing,start+3600010)).status,404);
 assert.equal((await repositorySnapshot(db,repo,limited,start+3600020)).status,429);
});

test('public review feed fallback is repository-specific and never used after a 404',async()=>{
 const db=localDB();
 const data={fetched:Date.now(),rows:[{number:1,title:'Recorded PR',revision:'abc',updated:'2026-01-01',created:'2026-01-01'}]};
 const github=async url=>url.startsWith('https://raw.githubusercontent.com/')?Response.json(data):new Response('',{status:429});
 const recovered=await repositorySnapshot(db,repo,github);
 assert.equal(recovered.feed,true);
 assert.equal(recovered.stale,true);
 assert.equal(recovered.rows[0].title,'Recorded PR');
 assert.equal((await repositorySnapshot(db,'other/repo',github)).status,429);
 assert.equal((await repositorySnapshot(db,repo,async()=>new Response('',{status:404}))).status,404);
});

import {rankPulls} from './worker/index.js';

test('priority includes a full 72-hour window and excludes self and early closures',()=>{
  const now=Date.UTC(2026,5,20);
  const ago=h=>new Date(now-h*3600000).toISOString();
  const pr={number:1,created_at:ago(24),updated_at:ago(1)};
  const history=[
    {number:1,created_at:ago(120)},
    {number:2,created_at:ago(96)},
    {number:3,created_at:ago(95.99)},
    {number:4,created_at:ago(120),closed_at:ago(96)},
    {number:5,created_at:ago(120),closed_at:ago(24)},
    {number:6,created_at:'unknown'}
  ];
  const [result]=rankPulls([pr],history,now);
  assert.equal(result.sample,2);
  assert.equal(result.remaining,1);
  assert.equal(result.delay,10);
});
