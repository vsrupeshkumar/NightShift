import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {parseHTML} from 'linkedom';
import worker,{teams,workspace} from './worker/index.js';
import {localDB} from './local-db.mjs';

// DOM component tests. Isolated identity and storage fixtures, no browser sessions.
const origin='https://example.test';
const html=await (await worker.fetch(new Request(origin),{})).text();
const script=html.split('<script>')[1].split('</script>')[0];
const pulls=[{number:12,user:{login:'contributor'},state:'open',created_at:'2026-01-01',updated_at:'2026-01-02',head:{sha:'rev1'},title:'Fix parser'}];
function mount(db,user,hash=''){
 const {document}=parseHTML(html);
 const $=id=>document.getElementById(id);
 const memory=()=>{const map=new Map();return {getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)}};
 let tick;
 for(const select of document.querySelectorAll('select')){
   Object.defineProperty(select,'value',{writable:true,value:select.querySelector('option')?.value||''});
 }
 for(const e of document.querySelectorAll('*'))e.scrollIntoView=()=>{};
 const context=vm.createContext({
   document,location:{origin,hash,pathname:'/'},history:{replaceState(){}},
   localStorage:memory(),sessionStorage:memory(),URLSearchParams,confirm:()=>true,
   setInterval:fn=>{tick=fn},AbortSignal,
   Option:function(name,value){const el=document.createElement('option');el.value=value;el.textContent=name;return el},
   fetch:async (path,options={})=>{
     if(path==='/api/public')return Response.json({rows:pulls.map(p=>({...p,updated:p.updated_at}))});
     const req=new Request(origin+path,{...options,headers:{...options.headers,origin,...(user?{'oai-authenticated-user-id':user}:{})}});
     return (path==='/api/teams'?teams:workspace)(req,db,async()=>Response.json(pulls));
   }
 });
 vm.runInContext(script,context);
 const settle=async()=>{await new Promise(r=>setImmediate(r));assert.equal($('message').textContent,'')};
 const submit=async id=>{ $(id).onsubmit({preventDefault(){}});await settle() };
 const click=async selector=>{const el=document.querySelector(selector);assert.ok(el,selector);el.click();await settle()};
 return {$,click,submit,settle,tick};
}

test('signed-out landing renders PRs and keeps private controls hidden',async()=>{
 const {settle,$}=mount(localDB(),null);
 await settle();
 assert.equal($('public').hidden,false);
 assert.match($('publicList').textContent,/Fix parser/);
 assert.ok($('teams').hidden&&$('desk').hidden);
});
test('two independent clients create, invite, join, claim, complete and sync without reloading',async()=>{
 const db=localDB(),a=mount(db,'owner');
 await a.settle();await a.click('#shared');
 a.$('title').value='Coast';a.$('nickname').value='Kai';await a.submit('create');
 a.$('project').value='example/repo';await a.submit('add');
 await a.click('#invite');
 const code=a.$('token').value;
 assert.ok(code);
 const b=mount(db,'peer','#join='+code);
 await b.settle();
 assert.equal(b.$('code').value,code);
 b.$('nickname').value='Lee';await b.submit('join');
 assert.equal(b.$('owner').hidden,true);
 await b.click('#tasks button');
 await a.tick();
 assert.match(a.$('tasks').textContent,/Claimed by Lee/);
 assert.equal(a.$('token').value,code);
 await b.click('#tasks button');
 await a.tick();
 assert.match(a.$('tasks').textContent,/Reviewed by Lee/);
 assert.match(a.$('metrics').textContent,/1 \/ 1/);
 await a.click('#sync');
 assert.equal(a.$('token').value,code);
});
