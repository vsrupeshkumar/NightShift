import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localDB} from './local-db.mjs';
import worker,{teams,workspace} from './worker/index.js';

const live='https://nightshift-repo-room.vishwajith-v-5307.chatgpt.site';
const local='https://nightshift.test';
const repo='vsrupeshkumar/NightShift';
const real=process.env.NIGHTSHIFT_REAL_ACCOUNTS==='1';
async function launch(t,headed=false){
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'chromium',headless:!headed});
 t.after(()=>browser.close());
 return browser;
}
async function open(browser,t,mobile=false){
 const page=await browser.newPage({viewport:mobile?{width:375,height:812}:{width:1280,height:900}});
 const errors=[];
 page.on('pageerror',error=>{if(new URL(page.url()).origin===live||page.url().startsWith(local))errors.push(error.message)});
 t.after(()=>assert.deepEqual(errors,[]));
 page.setDefaultTimeout(15000);
 page.on('dialog',dialog=>dialog.accept());
 return page;
}
async function fits(page){
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page overflows viewport');
}
test('production: public GitHub search, errors, refresh, mobile layout, both login links', {skip:!process.env.LIVE},async t=>{
 const browser=await launch(t);
 for(const mobile of [false,true]){
  const page=await open(browser,t,mobile);
  await page.goto(live);
  await page.waitForSelector('#publicList article');
  await fits(page);
  assert.match(await page.locator('#publicList a').first().getAttribute('href'),/^https:\/\/github.com\/vsrupeshkumar\/nightshift\/pull\/\d+/i);
  await page.click('#publicRefresh');
  await page.waitForSelector('#publicList article');
  await page.fill('#publicRepo','not-a-repository');
  await page.click('#lookup button');
  await page.getByText('Enter a public GitHub owner/repository.').waitFor();
  await page.fill('#publicRepo','https://github.com/'+repo+'.git');
  await page.press('#publicRepo','Enter');
  await page.waitForSelector('#publicList article');
  await page.click(mobile?'#public a[target="_top"]':'#login');
  await page.waitForURL('https://auth.openai.com/**');
  assert.match(await page.title(),/Sign in|Log in/i);
 }
});
const fixture=async()=>Response.json([1,2].map(number=>({
 number,head:{sha:'head'+number},state:number===2?'closed':'open',title:'Pull request '+number,
 created_at:'2026-01-0'+number,updated_at:'2026-01-0'+number,user:{login:'dev'+number}
})));
async function fixturePage(browser,t,db,identity,mobile=false){
 const page=await open(browser,t,mobile);
 // Test-only transport. No fixture identity or data can reach a live service.
 await page.route('**/*',async route=>{
   const r=route.request(),url=new URL(r.url());
   if(url.origin!==local)return route.abort();
   const req=new Request(r.url(),{method:r.method(),headers:{...r.headers(),'oai-authenticated-user-id':identity},body:r.postData()});
   const response=url.pathname==='/api/teams'?await teams(req,db,fixture):
     url.pathname==='/api/workspace'?await workspace(req,db,fixture):await worker.fetch(req,{DB:db});
   await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
 });
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:local});
 await page.goto(local);
 return page;
}
async function ready(page){
 await page.waitForSelector('#modes:not([inert])');
 await page.waitForSelector('#teams[inert]',{state:'detached'});
}
async function click(page,selector){
 await page.click(selector);
 await ready(page);
}
async function signIn(page,role){
 await page.goto(live);
 await page.bringToFront();
 console.log('Sign in manually in the '+role+' window. No credentials are collected.');
 await page.click('#login');
 await page.waitForURL(url=>url.origin===live&&url.pathname==='/',{timeout:300000});
 await ready(page);
}
async function collaborate(owner,peer,base){
 await click(owner,'#shared');
 if(!await owner.isVisible('#title'))await owner.click('#onboard summary');
 const title='Review QA '+Date.now();
 await owner.fill('#nickname','Owner');
 await owner.fill('#title',title);
 await click(owner,'#create button');
 await owner.fill('#project',repo);
 await click(owner,'#add button');
 await owner.waitForSelector('#tasks article');
 await click(owner,'#invite');
 const code=await owner.inputValue('#token');
 assert.ok(code);
 await click(owner,'#copy');
 await click(owner,'#shareInvite');
 await peer.bringToFront();
 await peer.goto(base+'/#join='+code);
 await ready(peer);
 await peer.waitForSelector('#code');
 assert.ok(await peer.inputValue('#code')===code,'invitation survived navigation');
 await peer.fill('#nickname','Peer');
 await click(peer,'#join button');
 await peer.waitForSelector('#tasks article');
 await peer.waitForSelector('#teamIntel button');
 assert.equal(await peer.isVisible('#owner'),false);
 assert.ok((await peer.innerText('#teamName')).includes(title));
 await fits(peer);
 await peer.selectOption('#scope','free');
 await peer.selectOption('#sort','latest');
 await peer.selectOption('#scope','all');
 await click(peer,'#tasks article:first-child button');
 await peer.selectOption('#scope','mine');
 await click(peer,'#tasks button:nth-of-type(2)');
 await peer.selectOption('#scope','free');
 await click(peer,'#tasks article:first-child button');
 await peer.selectOption('#scope','mine');
 await click(peer,'#tasks button');
 await owner.bringToFront();
 await owner.getByText('Reviewed by Peer',{exact:true}).waitFor({timeout:30000});
 await click(owner,'#sync');
 await owner.selectOption('#scope','done');
 assert.equal(await owner.locator('#tasks article').count(),1);
 await peer.bringToFront();
 await peer.reload();
 await peer.getByText('Reviewed by Peer',{exact:true}).waitFor();
 await peer.selectOption('#scope','done');
 await click(peer,'#tasks button');
 await click(owner,'#revoke');
 await click(owner,'#roster button');
 await click(peer,'#sync');
 await peer.waitForSelector('#teamBoard',{state:'hidden'});
}
test('isolated Chromium: personal reviews, variants, filters, participants, two-user collaboration',async t=>{
 const browser=await launch(t),db=localDB();
 const a=await fixturePage(browser,t,db,'owner'),b=await fixturePage(browser,t,db,'peer',true);
 await ready(a);
 await click(a,'#connect button');
 await click(a,'#latest');
 assert.match(await a.innerText('#queue article:first-child'),/#2/);
 await click(a,'#oldest');
 await click(a,'#queue article:first-child button');
 assert.match(await a.innerText('#progress'),/^1 of 2/);
 await click(a,'#refresh');
 await click(a,'#people button:nth-child(2)');
 await click(a,'#queue button');
 await click(a,'#people button:first-child');
 for(const status of ['open','draft','merged','closed','all'])await a.selectOption('#filter',status);
 await collaborate(a,b,local);
 await click(a,'#personal');
 await click(a,'#shared');
 await click(a,'#invite');
 await b.goto(local+'/#join='+await a.inputValue('#token'));
 await b.reload();
 await b.waitForSelector('#code');
 await b.fill('#nickname','Guest');
 await click(b,'#join button');
 await click(b,'#leave');
 assert.equal(await b.isVisible('#teamBoard'),false);
});
test('production: two manual sign-ins and a fresh QA team',{skip:!real,timeout:780000},async t=>{
 const browser=await launch(t,true);
 const a=await open(browser,t),b=await open(browser,t);
 await signIn(a,'owner');
 await signIn(b,'second account');
 await collaborate(a,b,live);
});

test('isolated Chromium: invalid invites, multiple projects, team selection and sign-out',async t=>{
 const db=localDB(),browser=await launch(t);
 const page=await fixturePage(browser,t,db,'owner');
 await ready(page);
 await click(page,'#shared');
 await page.fill('#nickname','Owner');
 await page.fill('#code','invalid');
 await click(page,'#join button');
 assert.match(await page.innerText('#message'),/invitation code/);
 await click(page,'#dismiss');
 assert.equal(await page.inputValue('#code'),'');
 await page.fill('#title','Original');
 await click(page,'#create button');
 for(const project of ['first/repo','second/repo']){
   await page.fill('#project',project);
   await click(page,'#add button');
 }
 await click(page,'#projects button:first-child');
 assert.match(await page.innerText('#hint'),/first\/repo/);
 await click(page,'#tasks button');
 await click(page,'#projects button:last-child');
 assert.equal(await page.getByText('Claimed by Owner').count(),0);
 await page.click('#onboard summary');
 await page.fill('#title','Another team');
 await click(page,'#create button');
 assert.equal(await page.locator('#projects button').count(),0);
 await page.selectOption('#teamSelect',{label:'Original · Owner'});
 await ready(page);
 await page.waitForSelector('#tasks article');
 await click(page,'#projects button:first-child');
 assert.equal(await page.getByText('Claimed by Owner').count(),1);
 await page.route(local+'/api/teams',route=>route.fulfill({status:401,json:{error:'Expired'}}));
 await page.route(local+'/api/public',route=>route.fulfill({json:{rows:[]}}));
 await page.click('#sync');
 await page.waitForSelector('#login');
 assert.equal(await page.locator('#tasks article').count(),0);
});
test('isolated Chromium: landing with invitation works despite a missing personal repository',async t=>{
 const browser=await launch(t),db=localDB();
 const page=await fixturePage(browser,t,db,'peer');
 await ready(page);
 await page.route(local+'/api/workspace',r=>r.fulfill({status:404,json:{error:'Repository unavailable'}}));
 await page.goto('about:blank');
 await page.goto(local+'/#join=11111111-1111-1111-1111-111111111111');
 await page.waitForSelector('#code');
 assert.equal((await page.inputValue('#code')).length,36);
 assert.equal(new URL(page.url()).hash,'');
});

test('production: rank real cli/cli reviews, expand and change repositories', {skip:!process.env.LIVE}, async t=>{
 const browser=await launch(t),page=await open(browser,t,true);
 await page.goto(live);
 await page.fill('#publicRepo','cli/cli');
 await page.press('#publicRepo','Enter');
 await page.locator('#publicStatus').filter({hasText:'cli/cli'}).waitFor();
 await page.click('#publicIntel button');
 await page.waitForSelector('#publicIntel article',{timeout:95000});
 const panel=page.locator('#publicIntel');
 assert.match(await panel.innerText(),/300 history records/);
 assert.match(await panel.locator('article a').first().getAttribute('href'),/^https:\/\/github.com\/cli\/cli\/pull\/\d+$/);
 await panel.locator('summary').click();
 await panel.getByText(/^Show all/).click();
 const scores=await panel.locator('article strong').allTextContents();
 assert.ok(scores.length>5);
 const points=scores.map(x=>x==='Draft'?-1:parseInt(x));
 assert.deepEqual(points,[...points].sort((a,b)=>b-a));
 await fits(page);
 await panel.getByText('Show top five').click();
 assert.equal(await panel.locator('article').count(),5);
 await page.fill('#publicRepo',repo);
 await page.press('#publicRepo','Enter');
 await page.waitForSelector('#publicList article');
 assert.equal(await panel.locator('article').count(),0);
});

test('priority retry, missing history, no open PRs and mobile layout',async t=>{
 const browser=await launch(t),page=await fixturePage(browser,t,localDB(),'analyst',true);
 await ready(page);
 await click(page,'#connect button');
 let attempts=0;
 await page.route('https://api.github.com/**',route=>{
   if(!route.request().url().includes('state=open')||++attempts===1)return route.fulfill({status:403});
   return route.fulfill({json:attempts===2?[{number:3,title:'Review <test>',labels:[{name:'P0'}],requested_teams:[{}],created_at:'2020-01-01',updated_at:'2020-01-02'}]:[]});
 });
 const panel=page.locator('#deskIntel');
 await panel.getByText('Rank open PRs').click();
 await panel.getByText(/Could not rank/).waitFor();
 await panel.getByText('Recalculate').click();
 await panel.getByText('90/100').waitFor();
 assert.match(await panel.innerText(),/history incomplete/);
 await fits(page);
 await panel.getByText('Recalculate').click();
 await panel.getByText(/has no open/).waitFor();
 assert.equal(await panel.locator('article').count(),0);
});

test('guide, keyboard shortcuts, sound preference and public search on mobile',async t=>{
 const browser=await launch(t),page=await open(browser,t,true);
 await page.addInitScript(()=>{
   window.tones=0;
   const create=AudioContext.prototype.createOscillator;
   AudioContext.prototype.createOscillator=function(){window.tones++;return create.call(this)};
 });
 await page.route(local+'/**',async route=>{
   const url=route.request().url();
   if(url===local+'/')return route.fulfill({contentType:'text/html',body:await (await worker.fetch(new Request(url),{})).text()});
   if(url.endsWith('/api/public'))return route.fulfill({json:{rows:Array.from({length:16},(_,i)=>({number:i+1,title:'Review '+i,author:'dev'+i,status:i?'merged':'open',updated:'2026-01-01'}))}});
   return route.fulfill({status:401,json:{}});
 });
 await page.goto(local);
 await page.waitForSelector('#publicList article');
 await page.keyboard.press('Tab');
 assert.equal(await page.evaluate(()=>document.activeElement.id),'sound');
 await page.keyboard.press('Enter');
 assert.ok(await page.evaluate(()=>window.tones>0));
 await page.reload();
 assert.equal(await page.innerText('#sound'),'Sound off');
 await page.keyboard.press('?');
 await page.waitForSelector('dialog[open]');
 await page.keyboard.press('Escape');
 await page.keyboard.press('/');
 assert.equal(await page.evaluate(()=>document.activeElement.id),'publicRepo');
 await page.fill('#query','@dev5');
 assert.equal(await page.locator('#publicList article:visible').count(),1);
 await page.selectOption('#kind','open');
 assert.match(await page.innerText('#matches'),/No matching/);
 await page.click('#resetFilters');
 assert.equal(await page.locator('#publicList article:visible').count(),16);
 assert.equal(await page.evaluate(()=>window.tones),0);
 await page.click('#sound');
 await page.click('#help');
 await page.click('#closeGuide');
 assert.equal(await page.evaluate(()=>window.tones),3);
 await page.evaluate(()=>window.scrollTo(0,document.body.scrollHeight));
 await page.click('#up');
 assert.equal(await page.evaluate(()=>window.scrollY),0);
 await fits(page);
});
