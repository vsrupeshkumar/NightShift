// Hosted identity is supplied by Sites. No user ID comes from the request body.
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const reply = (value, status = 200) => Response.json(value, { status, headers });
const fail = (message, status = 400) => reply({ error: message }, status);
const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;

async function pulls(repo, requestGitHub) {
  const url = "https://api.github.com/repos/" + repo + "/pulls?state=all&sort=updated&direction=desc&per_page=50";
  const response = await requestGitHub(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "NightShift-Review" },
    signal: AbortSignal.timeout(12000), redirect: "error"
  });
  if (!response.ok) return response.status;
  const data = await response.json();
  if (!Array.isArray(data)) throw Error("Invalid pull request data");
  return data.map(p => ({
    number: p.number, title: p.title, author: p.user?.login || "Deleted account",
    revision: p.head.sha, updated: p.updated_at, created: p.created_at,
    status: p.merged_at ? "merged" : p.state === "closed" ? "closed" : p.draft ? "draft" : "open"
  }));
}

export async function workspace(request, db, requestGitHub = fetch) {
  const url = new URL(request.url);
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return fail("Sign in to view your workspace.", 401);
  const read = request.method === "GET";
  if (!read && (request.method !== "POST" || request.headers.get("origin") !== url.origin ||
      request.headers.get("content-type") !== "application/json")) return fail("Invalid request.", 403);
  const body = read ? {} : await request.json().catch(() => null);
  if (!body || (!read && !["connect","variant","review"].includes(body.action))) return fail("Unknown action.");
  const current = await db.prepare("SELECT repo,variant FROM workspaces WHERE viewer=?").bind(viewer).first();
  const profile = { name: request.headers.get("oai-authenticated-user-email")?.split("@")[0] || "Reviewer" };
  if (!current && read) return reply(profile);
  const connect = body.action === "connect";
  const repo = connect ? String(body.repo).trim().replace(/^https:\/\/github\.com\//i,"").replace(/\/$/,"").replace(/\.git$/i,"").toLowerCase() : current?.repo;
  if (!repo || !repoPattern.test(repo) || /^\.+$/.test(repo.split("/")[1])) return fail("Enter a public GitHub repository as owner/name.");
  if (!read && !connect && body.repo !== repo) return fail("Repository changed. Refresh this tab.", 409);
  const variant = body.action === "variant" ? body.variant : current?.variant || "oldest";
  if (!["oldest","latest"].includes(variant)) return fail("Choose a valid queue.");
  let rows;
  try { rows = await pulls(repo, requestGitHub); }
  catch { return fail("Could not reach GitHub. Try again shortly.", 502); }
  if (typeof rows === "number") {
    if (rows === 404) return fail("Repository unavailable. Check the name and public visibility.", 404);
    if ([403,429].includes(rows)) return fail("GitHub limited requests. Please retry later.", 429);
    return fail("GitHub is unavailable. Please retry.", 502);
  }
  if (connect) {
    await db.prepare("INSERT INTO workspaces(viewer,repo,variant) VALUES(?,?,?) ON CONFLICT(viewer) DO UPDATE SET repo=excluded.repo").bind(viewer,repo,variant).run();
  } else if (body.action === "variant") {
    await db.prepare("UPDATE workspaces SET variant=? WHERE viewer=? AND repo=?").bind(variant,viewer,repo).run();
  } else if (body.action === "review") {
    const item = rows.find(p => p.number === body.number && p.revision === body.revision);
    if (!item || typeof body.done !== "boolean") return fail("Pull request changed. Refresh and review the new revision.", 409);
    if (body.done) {
      await db.prepare("INSERT OR REPLACE INTO reviews VALUES(?,?,?,?,?)").bind(viewer,repo,item.number,item.revision,new Date().toISOString()).run();
    } else {
      await db.prepare("DELETE FROM reviews WHERE viewer=? AND repo=? AND number=? AND revision=?").bind(viewer,repo,item.number,item.revision).run();
    }
  }
  const saved = await db.prepare("SELECT number, revision, completed FROM reviews WHERE viewer=? AND repo=?").bind(viewer,repo).all();
  const byNumber = new Map(saved.results.map(row => [row.number,row]));
  for (const item of rows) {
    const previous = byNumber.get(item.number);
    item.done = previous?.revision === item.revision ? previous.completed : null;
    item.changed = Boolean(previous && !item.done);
  }
  return reply({ ...profile, repo, variant, rows });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/workspace") {
      try { return await workspace(request, env.DB); }
      catch { return fail("Could not load your workspace. Retry shortly.", 500); }
    }
    if (path === "/health") return reply({service:"nightshift", version:1});
    if (path !== "/") return new Response("Not found",{status:404});
    return new Response(page, { headers: {...headers, "content-type":"text/html; charset=utf-8",
      "content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'" } });
  }
};

const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>NightShift · Review desk</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4efe4;color:#211e19;font:16px/1.5 system-ui,sans-serif}
main,header{max-width:1160px;margin:auto;padding:20px 4%}header,.row,form,.spread{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.spread{justify-content:space-between}header{border-bottom:1px solid #24221a}header strong{font-size:23px;letter-spacing:-1px}
i{display:inline-block;background:#ffcc43;width:21px;height:21px;border:2px solid;border-radius:50%;box-shadow:inset 7px -2px #282519}
h1,h2{font-family:Georgia,serif;font-weight:400;line-height:1.05;margin:12px 0}
h1{font-size:clamp(38px,6vw,68px);letter-spacing:-.05em;overflow-wrap:anywhere}h2{font-size:29px}
p{margin:8px 0 16px}a{color:#174980;text-underline-offset:3px}input,button,.button,select{font:inherit;border:1px solid #353127;background:#fffdf7;padding:10px 14px;border-radius:7px;color:inherit}
button,.button{cursor:pointer;font-weight:600;font-size:14px}.primary,.button{background:#ffcc43;box-shadow:2px 2px #24221a}button:hover,.button:hover{background:#ffe8a3}button:disabled{opacity:.6}
input{flex:1;min-width:0;width:100%}small,.note{color:#605b52;font-size:14px}#who{overflow-wrap:anywhere}
section,article{padding:22px;border:1px solid #4e493e;border-radius:12px;background:#fffdf7;margin:16px 0}
.eyebrow{font:600 14px monospace;text-transform:uppercase;letter-spacing:.08em;color:#174980}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.grid button{text-align:left;padding:18px;font-size:16px;overflow-wrap:anywhere}
.grid button[aria-pressed=true]{background:#22201c;color:white}.grid span{display:block;margin-top:6px;font-weight:400;font-size:14px}
progress{width:100%;height:16px;accent-color:#236549}.split{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:16px;align-items:start}
article{padding:16px;margin:0;border:0;border-top:1px solid #d8d1c1;border-radius:0;overflow-wrap:anywhere}
article a{font-weight:650}article button{margin-top:10px}.person{display:block;width:100%;text-align:left;margin-top:10px;overflow-wrap:anywhere}
.person[aria-pressed=true]{background:#ffe9a7}#message{color:#823014}#queue{max-height:780px;overflow:auto}
[hidden]{display:none!important}form{margin-top:14px}.note{margin-top:12px}
@media(max-width:740px){.split,.grid{grid-template-columns:1fr}.split aside{grid-row:1}section{padding:14px}article{padding:12px 0}#people{max-height:210px;overflow:auto}}
</style>
<header><strong><i></i> NightShift</strong><div class="row"><span id="who"></span><a class="button" target="_top" id="login" href="/signin-with-chatgpt?return_to=/">Log in with ChatGPT</a><a id="logout" target="_top" hidden href="/signout-with-chatgpt?return_to=/">Sign out</a></div></header>
<main><div class="eyebrow">GitHub / Review desk</div><h1 id="headline">Your review queue</h1>
<p id="intro">Sign in to track pull requests, compare priorities and pick up where you left off.</p>
<div id="message" role="status"></div>
<div id="desk" hidden>
<form id="connect"><input id="repo" aria-label="Public GitHub repository" placeholder="owner/repository" required maxlength="160"><button class="primary">Load repository</button></form>
<p class="note">Public repositories only · Reviews are private checkmarks. No changes are sent to GitHub.</p>
<div id="board" hidden>
<section><div class="spread"><h2 id="progress"></h2><button id="refresh">Refresh GitHub</button></div>
<progress id="bar" aria-label="Review progress"></progress><p id="summary"></p>
<div class="grid"><button id="oldest" type="button">A · Oldest first<span></span></button><button id="latest" type="button">B · Recently updated<span></span></button></div>
<div class="note">Both queues use the same pull requests. Changing the order keeps your progress.</div></section>
<div class="split"><section><div class="spread"><h2 id="label">Pull requests</h2><select id="filter" aria-label="Filter pull requests"><option value="all">All states</option><option>open</option><option>draft</option><option>merged</option><option>closed</option></select></div>
<p class="note">Unreviewed first. New commits reopen your review.</p><div id="queue"></div></section>
<aside><section><h2>Participants</h2><small>Your progress by PR author</small><div id="people"></div></section></aside></div>
</div></div><p><a href="https://vsrupeshkumar.github.io/NightShift/demo/">Explore the separate sample shift ↗</a></p>
</main><script>
const $=id=>document.getElementById(id);
function node(tag,label){const n=document.createElement(tag);n.textContent=label;return n}
let state,person='',busy=false;
async function load(action){
 if(busy)return;
 busy=true;$('message').textContent='Loading your workspace…';
 try{
 const res=await fetch('/api/workspace',action?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(action)}:{});
 if(res.status===401){$('desk').hidden=true;$('login').hidden=false;$('logout').hidden=true;$('who').textContent='';$('headline').textContent='Your review queue';$('message').textContent='Sign in to continue.';return}
 const next=await res.json();
 if(!res.ok)throw Error(next.error);
 if(state?.repo!==next.repo){person='';$('filter').value='all'}
 state=next;
 $('message').textContent='';$('login').hidden=true;$('logout').hidden=false;$('desk').hidden=false;
 $('who').textContent=state.name;$('headline').textContent=state.repo||'Choose your first repository';
 $('intro').textContent=state.repo?'Your 50 most recently updated pull requests, at most.':'Start with NightShift or paste a public repository URL.';
 $('repo').value=state.repo||'vsrupeshkumar/NightShift';$('board').hidden=!state.repo;
 if(state.repo)render();
 }catch(error){$('message').textContent=error.message||'Could not load the workspace.'}
 finally{busy=false}
}
function render(){
 const rows=state.rows;
 if(!rows.some(r=>r.author===person))person='';
 const count=list=>list.filter(r=>r.done).length;
 $('progress').textContent=count(rows)+' of '+rows.length+' reviewed';
 $('bar').max=rows.length||1;$('bar').value=count(rows);
 $('summary').textContent=rows.length?rows.filter(r=>r.status==='open').length+' open · '+rows.filter(r=>r.changed).length+' updated since review · '+new Set(rows.map(r=>r.author)).size+' authors':'No pull requests yet.';
 const people=$('people');people.replaceChildren();
 for(const name of ['',...new Set(rows.map(r=>r.author))]){
 const list=name?rows.filter(r=>r.author===name):rows;
 const btn=node('button',(name?'@'+name:'Everyone')+' · '+count(list)+'/'+list.length);
 btn.className='person';btn.setAttribute('aria-pressed',String(name===person));
 const bar=node('progress','');bar.max=list.length||1;bar.value=count(list);btn.append(bar);
 btn.onclick=()=>{person=name;render()};people.append(btn)
 }
 const filtered=rows.filter(r=>(!person||person===r.author)&&($('filter').value==='all'||$('filter').value===r.status));
 const queue=$('queue');queue.replaceChildren();
 for(const variant of ['oldest','latest']){
 const button=$(variant);button.setAttribute('aria-pressed',String(state.variant===variant));
 const sorted=[...filtered].sort((a,b)=>Number(!!a.done)-Number(!!b.done)||(variant==='oldest'?a.created.localeCompare(b.created):b.updated.localeCompare(a.updated)));
 const first=sorted.find(r=>!r.done);
 button.querySelector('span').textContent=first?'Next · #'+first.number+' '+first.title:'No outstanding reviews';
 if(variant!==state.variant)continue;
 for(const r of sorted){
 const card=node('article',''),a=node('a','#'+r.number+' '+r.title);
 a.href='https://github.com/'+state.repo+'/pull/'+r.number;a.target='_blank';a.rel='noopener noreferrer';
 const detail=node('div','@'+r.author+' · '+r.status+' · '+r.updated.slice(0,10)+(r.changed?' · New revision':''));
 detail.className='note';
 const toggle=node('button',r.done?'Reviewed ✓ · Undo':'Mark reviewed');
 toggle.onclick=()=>load({action:'review',repo:state.repo,number:r.number,revision:r.revision,done:!r.done});
 card.append(a,detail,toggle);queue.append(card)
 }
 }
 if(!filtered.length)queue.append(node('p','No matching pull requests.'));
 $('label').textContent='Pull requests ('+filtered.length+')';
}
$('connect').onsubmit=e=>{e.preventDefault();load({action:'connect',repo:$('repo').value})};
$('refresh').onclick=()=>load();$('filter').onchange=render;
for(const variant of ['oldest','latest'])$(variant).onclick=()=>load({action:'variant',repo:state.repo,variant});
load();
</script></html>`;
