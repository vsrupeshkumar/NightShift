// Hosted identity is supplied by Sites. No user ID comes from the request body.
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const reply = (value, status = 200) => Response.json(value, { status, headers });
const fail = (message, status = 400) => reply({ error: message }, status);
const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;

async function pulls(repo, requestGitHub) {
  const url = "https://api.github.com/repos/" + repo + "/pulls?state=all&sort=updated&direction=desc&per_page=50";
  const response = await requestGitHub(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "NightShift-Review" },
    signal: AbortSignal.timeout?.(12000), redirect: "manual"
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
  const repo = connect ? normalizeRepo(body.repo) : current?.repo;
  if (!repo) return fail("Enter a public GitHub repository as owner/name.");
  if (!read && !connect && body.repo !== repo) return fail("Repository changed. Refresh this tab.", 409);
  const variant = body.action === "variant" ? body.variant : current?.variant || "oldest";
  if (!["oldest","latest"].includes(variant)) return fail("Choose a valid queue.");
  const data = await snapshot(db,repo,requestGitHub);
  if (data instanceof Response) return data;
  const {rows,fetched,stale}=data;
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
  return reply({ ...profile, repo, variant, rows, fetched, stale });
}

async function loadPulls(repo, requestGitHub) {
  let rows;
  try { rows = await pulls(repo, requestGitHub); }
  catch (err) {
    console.error("GitHub request failed",err.name,String(err.message).replace(/https?:\/\/[^ ]+/g,"[url]").slice(0,150));
    return fail("Could not reach GitHub. Try again shortly.", 502);
  }
  if (typeof rows === "number") {
    if (rows === 404) return fail("Repository unavailable. Check the name and public visibility.", 404);
    if ([403,429].includes(rows)) return fail("GitHub limited requests. Please retry later.", 429);
    return fail("GitHub is unavailable. Please retry.", 502);
  }
  return rows;
}
// Cache only public GitHub fields. Always decorate a new copy with per-user
// progress; never save member IDs or review state in this shared cache.
export async function repositorySnapshot(db,repo,requestGitHub,now=Date.now()) {
  const saved = await db.prepare("SELECT fetched,payload FROM public_pull_cache WHERE repo=?").bind(repo).first();
  if (saved && now-saved.fetched < 120000) return {rows:JSON.parse(saved.payload),fetched:saved.fetched,stale:false};
  const rows=await loadPulls(repo,requestGitHub);
  if (rows instanceof Response) {
    if (rows.status===404) {
      if (saved) await db.prepare("DELETE FROM public_pull_cache WHERE repo=?").bind(repo).run();
      return rows;
    }
    // This repository publishes a read-only feed on PR changes. Never use it
    // for other repositories, or after an explicit "not found" from GitHub.
    if (repo==="vsrupeshkumar/nightshift") {
      try {
        const response=await requestGitHub("https://raw.githubusercontent.com/vsrupeshkumar/NightShift/gh-pages/reviews.json", {
          redirect:"manual",signal:AbortSignal.timeout?.(8000)
        });
        if (response.ok) {
          const feed=await response.json();
          if (Array.isArray(feed.rows) && feed.rows.length<=50 && Number.isSafeInteger(feed.fetched)
            && feed.fetched<=now+60000 && feed.fetched>(saved?.fetched||0)
            && feed.rows.every(p=>Number.isSafeInteger(p.number) && typeof p.title==="string" &&
              typeof p.updated==="string" && typeof p.created==="string" && typeof p.revision==="string")) {
            return {rows:feed.rows,fetched:feed.fetched,stale:true,feed:true};
          }
        }
      } catch { /* Prefer the last verified D1 snapshot if available. */ }
    }
    if (saved && now-saved.fetched < 3600000) return {rows:JSON.parse(saved.payload),fetched:saved.fetched,stale:true};
    return rows;
  }
  await db.prepare("INSERT INTO public_pull_cache VALUES(?,?,?) ON CONFLICT(repo) DO UPDATE SET fetched=excluded.fetched,payload=excluded.payload WHERE excluded.fetched>public_pull_cache.fetched")
    .bind(repo,now,JSON.stringify(rows)).run();
  return {rows,fetched:now,stale:false};
}
async function snapshot(db,repo,github) {
  if(github===fetch)return repositorySnapshot(db,repo,github);
  const rows=await loadPulls(repo,github);
  return rows instanceof Response?rows:{rows,fetched:Date.now(),stale:false};
}

// Team IDs, membership IDs and the viewer identity are distinct. Only membership
// IDs and user-chosen nicknames are shared in a team.
export async function teams(request, db, github = fetch) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return fail("Sign in to view your teams.", 401);
  const url = new URL(request.url);
  const sql = (query, ...args) => db.prepare(query).bind(...args);
  const list = async (query, ...args) => (await sql(query, ...args).all()).results;
  if (request.method === "GET") {
    return reply({ teams: await list("SELECT team,title,nickname,role FROM team_members WHERE viewer=? ORDER BY title",viewer) });
  }
  if (request.method !== "POST" || request.headers.get("origin") !== url.origin ||
      request.headers.get("content-type") !== "application/json") return fail("Invalid request.",403);
  const body = await request.json().catch(()=>null);
  if (!body || typeof body.action !== "string") return fail("Invalid request.");
  const {action,team,code,number,revision} = body;
  const valid = s => typeof s === "string" && /^[a-z0-9-]{36}$/.test(s);
  const clean = (s,n) => typeof s === "string" && s.trim().length <= n && !/[\x00-\x1f]/.test(s) ? s.trim() : "";
  if (action === "create" || action === "join") {
    const nickname = clean(body.nickname,32);
    if (!nickname) return fail("Choose a display name of up to 32 characters.");
    if (action === "create") {
      const title = clean(body.title,60);
      if (!title) return fail("Choose a team name of up to 60 characters.");
      const id = crypto.randomUUID();
      await sql("INSERT INTO team_members VALUES(?,?,?,?,?,'owner',NULL)",id,title,crypto.randomUUID(),viewer,nickname).run();
      return reply({team:id},201);
    }
    if (!valid(code)) return fail("Check your invitation code.");
    // The unique invitation column makes redemption atomic, even in two tabs.
    const joined = await sql(`INSERT OR IGNORE INTO team_members
      SELECT i.team,m.title,?,?,?,'member',i.code FROM team_invites i
      JOIN team_members m ON m.team=i.team AND m.role='owner'
      WHERE i.code=? AND i.expires>? RETURNING team`,
      crypto.randomUUID(),viewer,nickname,code,Date.now()).first();
    return joined ? reply(joined) : fail("Invitation expired or used, or that name or account already belongs to this team.",409);
  }
  if (!valid(team)) return fail("Choose a team.");
  const me = await sql("SELECT member,role,title,nickname FROM team_members WHERE team=? AND viewer=?",team,viewer).first();
  if (!me) return fail("Team access required.",403);
  const owner = me.role === "owner";
  if (["invite","revoke","remove","add"].includes(action) && !owner) return fail("Only the team owner can do that.",403);
  if (action === "invite") {
    const token = crypto.randomUUID();
    const expires = Date.now()+86400000;
    await sql("INSERT INTO team_invites VALUES(?,?,?)",token,team,expires).run();
    return reply({code:token,expires});
  }
  if (action === "revoke") {
    await sql("DELETE FROM team_invites WHERE team=?",team).run();
    return reply({ok:true});
  }
  if (action === "remove" || action === "leave") {
    const target = action === "leave" ? me.member : body.member;
    if (!valid(target)) return fail("Choose a member.");
    // A redeemed link must never become usable again when its member leaves.
    await sql("DELETE FROM team_invites WHERE team=? AND code IN (SELECT invitation FROM team_members WHERE team=? AND member=?)",team,team,target).run();
    const removed = await sql("DELETE FROM team_members WHERE team=? AND member=? AND role='member' RETURNING member",team,target).first();
    if (!removed) return fail("Cannot remove this member.",409);
    await sql("DELETE FROM team_queue WHERE team=? AND reviewer=?",team,target).run();
    return reply({ok:true});
  }
  const projects = (await list("SELECT repo FROM team_projects WHERE team=? ORDER BY repo",team)).map(p=>p.repo);
  const members = await list("SELECT member,nickname,role FROM team_members WHERE team=? ORDER BY nickname",team);
  const info = {team,me,projects,members};
  if (action === "overview") return reply(info);
  // Poll member-visible assignments without spending a GitHub request on every tick.
  if (action === "sync") {
    const repo = normalizeRepo(body.repo);
    if (!repo || !projects.includes(repo)) return fail("Choose a shared project.",404);
    const assignments = await list("SELECT number,revision,reviewer,done FROM team_queue WHERE team=? AND repo=?",team,repo);
    return reply({...info,repo,assignments});
  }
  if (!["add","board","claim","release","complete","reopen"].includes(action)) return fail("Unknown action.");
  const repo = normalizeRepo(body.repo);
  if (!repo) return fail("Enter owner/repository or a GitHub repository URL.");
  if (action !== "add" && !projects.includes(repo)) return fail("This project is not shared with the team.",404);
  const data = await snapshot(db,repo,github);
  if (data instanceof Response) return data;
  const {rows,fetched,stale}=data;
  if (!await sql("SELECT member FROM team_members WHERE team=? AND viewer=? AND member=?",team,viewer,me.member).first())
    return fail("Team membership changed.",403);
  if (action === "add") {
    await sql("INSERT OR IGNORE INTO team_projects VALUES(?,?)",team,repo).run();
    if (!projects.includes(repo)) projects.push(repo);
  } else if (action !== "board") {
    if (!rows.some(p=>p.number===number && p.revision===revision)) return fail("The pull request changed. Refresh this board.",409);
    const key = [team,repo,number,revision,me.member];
    let changed;
    if (action === "claim") {
      changed = await sql(`INSERT INTO team_queue VALUES(?,?,?,?,?,0)
        ON CONFLICT(team,repo,number) DO UPDATE SET revision=excluded.revision,reviewer=excluded.reviewer,done=0
        WHERE team_queue.revision<>excluded.revision RETURNING number`,...key).first();
    } else {
      const where = " WHERE team=? AND repo=? AND number=? AND revision=? AND reviewer=? AND done=? RETURNING number";
      const update = action==="release" ? "DELETE FROM team_queue" : "UPDATE team_queue SET done=1-done";
      changed = await sql(update+where,...key,action==="reopen"?1:0).first();
    }
    if (!changed) return fail("The assignment changed or belongs to another reviewer. Refresh this board.",409);
  }
  const saved = await list("SELECT number,revision,reviewer,done FROM team_queue WHERE team=? AND repo=?",team,repo);
  const byNumber = new Map(saved.map(row=>[row.number,row]));
  for (const item of rows) {
    const record=byNumber.get(item.number);
    item.changed=!!record && record.revision!==item.revision;
    item.reviewer=record && !item.changed ? record.reviewer : null;
    item.done=!!item.reviewer && !!record.done;
  }
  return reply({...info,repo,rows,fetched,stale});
}

function normalizeRepo(value) {
  if (typeof value !== "string") return null;
  const repo = value.trim().replace(/^https:\/\/github\.com\//i,"").replace(/\/$/,"").replace(/\.git$/i,"").toLowerCase();
  return repoPattern.test(repo) && !/^\.+$/.test(repo.split("/")[1]) ? repo : null;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/teams") {
      try { return await teams(request,env.DB); }
      catch { return fail("Could not load this team. Please retry.",500); }
    }
    if (path === "/api/workspace") {
      try { return await workspace(request, env.DB); }
      catch { return fail("Could not load your workspace. Retry shortly.", 500); }
    }
    if (path === "/api/public") {
      const repo = "vsrupeshkumar/nightshift";
      const data = await repositorySnapshot(env.DB,repo,fetch);
      if (data instanceof Response) return data;
      return Response.json({repo,...data}, {headers:{"cache-control":"public, max-age=60"}});
    }
    if (path === "/health") return reply({service:"nightshift", version:2});
    if (path !== "/") return new Response("Not found",{status:404});
    return new Response(page, { headers: {...headers, "content-type":"text/html; charset=utf-8",
      "content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' https://api.github.com; base-uri 'none'; form-action 'self'" } });
  }
};

// Browser equivalent of experiments/attention/priority.rt. REST exposes pending
// requests but no aggregate reviewDecision, so only explicit requests count.
export function rankPulls(open, history, now) {
  const hour = 3600000;
  // Parse each historical timestamp once, independent of queue size.
  const peers = history.map(peer => {
    const created = Date.parse(peer.created_at);
    return {
      number: peer.number,
      observedHours: (now - created) / hour,
      duration: peer.closed_at ? (Date.parse(peer.closed_at) - created) / hour : Infinity
    };
  });
  return open.map(pr => {
    const age = Math.max(0, Math.floor((now - Date.parse(pr.created_at)) / hour));
    let remaining = 0, sample = 0;
    for (const {number, observedHours, duration} of peers) {
      if (number === pr.number || !(observedHours >= age + 72 && duration > age)) continue;
      sample++;
      if (duration > age + 72) remaining++;
    }
    const delay = sample >= 10 ? Math.floor(20 * remaining / sample) : 10;
    const hours = Math.max(0, (now - Date.parse(pr.updated_at)) / hour) || 0;
    const idle = hours >= 120 ? 25 : Math.floor(hours / 5);
    const urgent = pr.labels?.some(l => /^(urgent|critical|p0|p1|priority: ?(high|critical))$/i.test(l.name)) ? 35 : 0;
    const review = pr.requested_reviewers?.length || pr.requested_teams?.length ? 20 : 0;
    const score = pr.draft ? 0 : delay + idle + urgent + review;
    return {pr, score, remaining, sample, delay, idle, urgent, review};
  }).sort((a,b) => Number(!!a.pr.draft) - Number(!!b.pr.draft) || b.score - a.score || a.pr.number - b.pr.number);
}

const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>NightShift · Review desk</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4efe4;color:#211e19;font:16px/1.5 system-ui,sans-serif}
main,header{max-width:1160px;margin:auto;padding:20px 4%}header,.row,form,.spread{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.spread{justify-content:space-between}header{border-bottom:1px solid #24221a}header strong{font-size:23px;letter-spacing:-1px}
i{display:inline-block;background:#ffcc43;width:21px;height:21px;border:2px solid;border-radius:50%;box-shadow:inset 7px -2px #282519}
h1,h2{font-family:Georgia,serif;font-weight:400;line-height:1.05;margin:12px 0}
h1{font-size:clamp(38px,6vw,68px);letter-spacing:-.05em;overflow-wrap:break-word;word-break:normal}h2{font-size:29px}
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
#modes{margin:22px 0}button[aria-pressed=true]{background:#22201c;color:#fff}
#projects,#owner,#ticket,#leave{margin-top:16px}#projects button,#teamName,select,#who{max-width:100%;overflow-wrap:anywhere}#headline{max-width:100%;overflow-wrap:break-word;word-break:normal}
#metrics div{background:#26231f;color:white;border-radius:10px;padding:20px}
#metrics strong{display:block;font:38px Georgia;color:#ffcc43}
#tasks strong{display:block;margin-top:6px}#tasks button{margin-right:8px}
#message{position:sticky;top:0;z-index:2;background:#f4efe4}
#message:not(:empty){padding:12px;border-left:4px solid #b84c19}
summary{cursor:pointer;font-weight:600;margin:12px 0}
#teams[inert]{opacity:.75}#hint{margin-top:12px}
.intel{background:#f7f3e8;border:1px solid #ccc3ac;border-radius:10px;padding:16px;margin:16px 0;overflow-wrap:anywhere}
.intel article{background:transparent}.intel article strong{display:inline-block;padding:2px 8px;margin-right:10px;background:#ffe59c;border-radius:5px;font-variant-numeric:tabular-nums}
.intel details{margin:12px 0;font-size:14px}.intel summary{cursor:pointer;font-weight:600}
:root{color-scheme:dark;--gold:#ffcf64;--ink:#101528;--line:#303954;--soft:#adb9d4}
body{background:#0b1020;color:#f2f5ff;font:15px/1.55 system-ui,sans-serif}
main,header{max-width:1180px;padding:20px 4%}
header{border-color:var(--line)}header strong{display:flex;align-items:center;gap:10px}
i{background:var(--gold);border:0;box-shadow:inset -7px 3px #0b1020;transform:rotate(-18deg);width:25px;height:25px}
h1,h2{font-family:inherit;font-weight:680;letter-spacing:-.04em}
h1{font-size:clamp(34px,4.5vw,58px);overflow-wrap:break-word;word-break:normal}h2{font-size:23px}
progress{display:block;width:100%;height:10px;margin:12px 0 8px;border:0;border-radius:99px;overflow:hidden;background:#243150;accent-color:var(--gold)}
progress::-webkit-progress-bar{background:#243150;border-radius:99px}
progress::-webkit-progress-value{background:linear-gradient(90deg,#ffe294,#ffc24b);border-radius:99px}
progress::-moz-progress-bar{background:#ffc24b;border-radius:99px}
#sky{position:relative;isolation:isolate;padding:34px 30% 34px 32px;border-radius:22px;overflow:hidden;background:linear-gradient(118deg,#1c274a,#303d79 72%,#815f87);border:1px solid #424e76}
#sky svg{position:absolute;right:0;bottom:0;height:100%;max-width:52%;z-index:-1}
#intro{color:#dae2fa;margin:0;max-width:520px}
.eyebrow{color:var(--gold);font:650 12px monospace;letter-spacing:.13em}
section,.intel{background:#141c31;border:1px solid var(--line);border-radius:18px;padding:24px}
article,.intel article{background:transparent;border-color:var(--line);padding:18px 4px;color:var(--soft);font-size:14px}
article:hover{background:#1b2540}
a{color:#b0caff}article a{color:#f0f4ff;text-decoration:none;font-size:16px}a:hover{text-decoration:underline;color:var(--gold)}
a[target=_blank]:after,.primary:after,#up:after{
 content:'';display:inline-block;width:18px;height:18px;vertical-align:middle;background:currentColor;margin-left:7px;
 clip-path:polygon(0 44%,76% 44%,45% 13%,54% 5%,100% 50%,54% 95%,45% 87%,76% 56%,0 56%)}
a[target=_blank]:after{transform:rotate(-45deg);color:#9db4ea;width:15px;height:15px}
#up:after{transform:rotate(-90deg);margin:0}
small,.note,#publicStatus{color:var(--soft)}
input,select{background:#0c1326;border:1px solid #445171;color:white;border-radius:11px;min-height:46px}
input::placeholder{color:#9baac8}
button,button.primary,.button,.grid button,button[aria-pressed=true],.person[aria-pressed=true],.grid button[aria-pressed=true]{
 --top:#394765;--base:#243150;--edge:#101628;--rim:#526184;
 display:inline-block;position:relative;min-height:42px;max-width:100%;overflow-wrap:anywhere;cursor:pointer;color:white;
 border:1px solid var(--rim);border-radius:12px;background:linear-gradient(var(--top),var(--base));text-decoration:none;
 box-shadow:inset 0 1px 0 #ffffff35,0 4px 0 var(--edge),0 6px 9px #0005;
 transition:transform .12s,box-shadow .12s,filter .12s;margin-bottom:4px}
button.primary,a.button,button[aria-pressed=true]:not(#sound),.grid button[aria-pressed=true],.intel .spread button{
 --top:#ffe294;--base:#ffc24b;--edge:#a26718;--rim:#ffdc89;color:#211808}
button:hover,.button:hover{background:linear-gradient(var(--top),var(--base));filter:brightness(1.12);transform:translateY(-1px);text-decoration:none}
button:not(:disabled):active,.button:active{transform:translateY(3px);box-shadow:inset 0 2px 5px #0003,0 1px var(--edge)}
:focus-visible{outline:3px solid #83e2ff;outline-offset:4px}

#lookup input{font:16px monospace}
.intel{background:linear-gradient(115deg,#242e53,#1a2342);border-color:#495681;padding:18px}
.intel article strong{color:#231803}#metrics div{background:#212d49}
#message{background:#162039;color:#ffd99b}
#tools{margin:20px 0;display:flex;flex-wrap:wrap;gap:12px}#tools input{min-width:min(100%,180px)}
#publicList article{display:grid;grid-template-columns:1fr auto;gap:3px 10px;align-items:center}
.badge{grid-column:2;grid-row:1/3;padding:4px 10px;border-radius:20px;background:#34405c;color:white;font-size:12px;text-transform:capitalize}
.merged{color:#dcc4ff;background:#392e58}.open{color:#87efc8;background:#163d38}.closed{color:#ffc1bc;background:#512e3d}
#guide{max-width:min(460px,90vw);background:#18213a;color:white;border:1px solid #546689;border-radius:18px;padding:26px}
#guide::backdrop{background:#030817bf}#guide li{margin-bottom:14px}
#up{position:fixed;bottom:22px;right:16px;z-index:3;font-size:20px}
#sound:before{content:'♫ ';color:var(--gold)}#sound[aria-pressed=false]:before{content:'× '}
#publicRefresh:before{content:'↻ ';font-size:17px}
#who:empty{display:none}
@media(max-width:800px){
 main,header{padding:14px 4% 96px}section,.intel{padding:15px}
 #sky{padding:22px 18px 148px}#sky svg{height:126px;max-width:100%}
 #sky h1,#intro{position:relative;z-index:1}
 header .row{gap:8px}header button,header .button{font-size:13px;padding:9px}
 #public h2{font-size:19px}#publicRefresh{padding:8px;font-size:13px}
 #lookup input,#connect input,#add input,#tools input{flex-basis:100%}
 #tools{align-items:stretch}#kind{flex:1;min-width:0}#resetFilters{flex:0 0 auto}
 #publicList article{display:flex;flex-direction:column;align-items:start}
 #publicList a{max-width:100%}
 .spread{align-items:flex-start}
}
@media(prefers-reduced-motion:reduce){button,.button{transition:none}}
</style>
<header><strong><i></i> NightShift</strong><div class="row"><button id="sound" aria-pressed="true">Sound on</button><button id="help">Guide</button>
<span id="who"></span><a class="button" target="_top" id="login" href="/signin-with-chatgpt?return_to=/">Log in with ChatGPT</a><a id="logout" target="_top" hidden href="/signout-with-chatgpt?return_to=/">Sign out</a></div></header>
<dialog id="guide" aria-labelledby="guideTitle"><h2 id="guideTitle">Your first review</h2>
<ol><li>Enter a public repository like <b>cli/cli</b>. Use <b>/</b> to focus the repository field.</li>
<li>Choose <b>Rank open PRs</b> to see what needs attention. Open a title to inspect the changes on GitHub.</li>
<li>Log in for private checkmarks or open Teams to share a project, claim a review and mark it complete. These actions stay in NightShift.</li></ol>
<p>Use Tab to move, Enter to activate, and Escape to close this guide. Press <b>?</b> to reopen it.</p>
<button id="closeGuide" class="primary">Got it</button></dialog>
<button id="up" hidden aria-label="Back to top"></button>
<main><div id="sky">
<svg aria-hidden="true" viewBox="0 0 440 230" preserveAspectRatio="xMaxYMax meet">
<defs>
<radialGradient id="halo"><stop stop-color="#ffdb93" stop-opacity=".5"/><stop offset="1" stop-color="#ffae71" stop-opacity="0"/></radialGradient>
<linearGradient id="moon" x2=".3" y2="1"><stop stop-color="#fff2c2"/><stop offset="1" stop-color="#ffbb52"/></linearGradient>
</defs>
<circle cx="316" cy="102" r="128" fill="url(#halo)"/>
<circle cx="316" cy="102" r="57" fill="url(#moon)"/>
<path fill="#fff5dc" d="M127 42l2 7 7 2-7 2-2 7-2-7-7-2 7-2zm100 47 1 5 5 1-5 1-1 5-1-5-5-1 5-1zm167-61 2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>
<path stroke="#fff" stroke-linecap="round" stroke-width="2.5" d="M86 91h0m70-67h0m46 39h0m49-35h0m161 56h0m-22 42h0M180 110h0M47 32h0"/>
<path fill="#706495" d="M32 230l138-88 49 19 62-48 58 36 101-51v132"/>
<path fill="#404477" d="M60 230l178-64 62 7 62-43 78 31v69"/>
<path fill="#212d54" d="M110 230l90-54 31 5 102-36 107 55v30"/>
<path fill="#10182f" d="M0 230l133-33 61 8 82-16 44 7 120-51v85"/>
<g fill="#10182f"><path d="M146 205v-29a28 28 0 0 1 56 0v29z"/><path d="M172 159l34-31 12 13-36 27z"/><path d="M201 127l5-5 18 20-5 5z"/></g>
<path stroke="#ffda85" stroke-width="4" d="M155 185h7m5 0h7m5 0h7"/>
</svg>
<div class="eyebrow">GitHub / Review desk</div><h1 id="headline">Your review queue</h1>
<p id="intro">Sign in to create a team, share public repositories and track pull request reviews.</p>
</div><div id="message" role="status" aria-live="polite"></div>
<section id="public" hidden>
<div class="spread"><h2>Public pull requests</h2><button id="publicRefresh">Refresh</button></div>
<form id="lookup"><input aria-label="Public GitHub repository" id="publicRepo" value="vsrupeshkumar/NightShift" required maxlength="160"><button class="primary">Explore repository</button></form>
<p id="publicStatus" class="note" role="status"></p>
<div class="intel" hidden id="publicIntel"></div>
<div id="filters" hidden><div id="tools">
<input id="query" type="search" aria-label="Find a pull request" placeholder="Search by title, author or #number">
<select id="kind" aria-label="Pull request status"><option value="all">All states</option><option value="open">Open</option><option value="draft">Draft</option><option value="merged">Merged</option><option value="closed">Closed</option></select>
<button id="resetFilters">Clear</button></div><small role="status" id="matches"></small></div>
<div id="publicList"></div>
<p><a href="/signin-with-chatgpt?return_to=/" target="_top">Sign in to save reviews or join a team</a></p>
</section>
<nav id="modes" hidden class="row" aria-label="Workspace">
<button id="personal">Personal</button><button id="shared">Teams</button></nav>
<div id="teams" hidden>
<section>
<div class="spread"><h2>My teams</h2><select id="teamSelect" aria-label="Current team"></select></div>
<details id="onboard"><summary>Create a team or accept an invitation</summary>
<p class="note">Choose a name your teammates will see. Your personal reviews stay separate.</p>
<label>Display name <input id="nickname" maxlength="32" placeholder="Your name"></label>
<form id="create"><input id="title" maxlength="60" required placeholder="Team name" aria-label="Team name"><button class="primary">Create team</button></form>
<form id="join"><input id="code" required maxlength="36" placeholder="Single-use invitation code" aria-label="Invitation code" autocomplete="off"><button>Join team</button><button type="button" id="dismiss">Clear invitation</button></form>
</details>
</section>
<div id="teamBoard" hidden>
<section>
<div class="spread"><h2 id="teamName"></h2><button id="sync">Refresh now</button></div>
<div id="owner">
<div class="row"><button id="invite">Create invitation</button><button id="revoke">Revoke open invites</button></div>
<div id="ticket" hidden><p>Share this code privately. One use, expires in 24 hours.</p><div class="row"><input aria-label="Your invitation" id="token" readonly><button id="copy">Copy code</button><button id="shareInvite">Copy invite link</button></div></div>
<form id="add"><input id="project" placeholder="owner/repository" aria-label="Public repository to share" required><button class="primary">Add project</button></form>
</div>
<button id="leave">Leave team</button>
<div class="row" id="projects"></div><p id="hint"></p>
</section>
<div class="intel" hidden id="teamIntel"></div>
<div id="metrics" class="grid"></div>
<div class="split">
<section><h2>Shared reviews</h2>
<div class="row"><select id="scope" aria-label="Assignment filter"><option value="all">Everyone</option><option value="mine">My queue</option><option value="free">Unassigned</option><option value="done">Reviewed</option></select>
<select id="sort" aria-label="Team queue order"><option value="oldest">A · Oldest first</option><option value="latest">B · Recently updated</option></select></div>
<p class="note">Up to 50 recently updated PRs. New commits reopen work. Team updates every 12 seconds. GitHub refreshes every 3 minutes.</p>
<p class="note" id="syncState" role="status"></p><div id="tasks"></div></section>
<aside><section><h2>Team progress</h2><p class="note">Reviewed / claimed for this project</p><div id="roster"></div></section></aside>
</div>
</div></div>
<div id="desk" hidden>
<form id="connect"><input id="repo" aria-label="Public GitHub repository" placeholder="owner/repository" required maxlength="160"><button class="primary">Load repository</button></form>
<p class="note">Public repositories only · Reviews are private checkmarks. No changes are sent to GitHub.</p>
<div id="board" hidden>
<section><div class="spread"><h2 id="progress"></h2><button id="refresh">Refresh GitHub</button></div>
<progress id="bar" aria-label="Review progress"></progress><p id="summary"></p>
<div class="intel" hidden id="deskIntel"></div>
<div class="grid"><button id="oldest" type="button">A · Oldest first<span></span></button><button id="latest" type="button">B · Recently updated<span></span></button></div>
<div class="note">Both queues use the same pull requests. Changing the order keeps your progress.</div></section>
<div class="split"><section><div class="spread"><h2 id="label">Pull requests</h2><select id="filter" aria-label="Filter pull requests"><option value="all">All states</option><option>open</option><option>draft</option><option>merged</option><option>closed</option></select></div>
<p class="note">Unreviewed first. New commits reopen your review.</p><div id="queue"></div></section>
<aside><section><h2>Participants</h2><small>Your progress by PR author</small><div id="people"></div></section></aside></div>
</div></div><p><a href="https://vsrupeshkumar.github.io/NightShift/demo/" target="_blank" rel="noopener noreferrer">Explore the separate sample shift</a></p>
</main><script>
const $=id=>document.getElementById(id);
function node(tag,label){const n=document.createElement(tag);n.textContent=label;return n}
${rankPulls.toString()}
function intelligence(id,repo){
 const panel=$(id);
 if(panel.dataset.repo===repo && repo)return;
 panel.dataset.repo=repo||'';
 panel.replaceChildren();panel.hidden=!repo;
 if(!repo)return;
 const head=node('div',''),title=node('strong','PR Intelligence'),run=node('button','Rank open PRs');
 head.className='spread';title.className='eyebrow';run.type='button';
 const status=node('div','Find the most urgent reviews across up to 100 open PRs in '+repo+'.');
 status.setAttribute('role','status');status.className='note';
 const results=node('div','');
 head.append(title,run);panel.append(head,status,results);
 run.onclick=async()=>{
   run.disabled=true;results.replaceChildren();
   status.textContent='Reading open pull requests from GitHub…';
   async function get(query){
     const r=await fetch('https://api.github.com/repos/'+repo+'/pulls?'+query,{credentials:'omit',signal:AbortSignal.timeout(18000)});
     if(!r.ok)throw Error('GitHub unavailable');
     const data=await r.json();
     if(!Array.isArray(data))throw Error('Invalid response');
     return data;
   }
   try{
     const open=await get('state=open&sort=created&direction=desc&per_page=100');
     if(!open.length){status.textContent=repo+' has no open pull requests.';return}
     status.textContent='Comparing '+open.length+' pull requests with repository history…';
     const peers=new Map();
     let partial=false;
     for(let page=1;page<=3;page++){
       if(!panel.contains(run))return;
       try{
         const data=await get('state=all&sort=created&direction=desc&per_page=100&page='+page);
         for(const q of data)peers.set(q.number,{number:q.number,created_at:q.created_at,closed_at:q.closed_at});
         if(data.length<100)break;
       }catch{partial=true;break}
     }
     const rows=rankPulls(open,[...peers.values()],Date.now());
     status.textContent=repo+' · '+rows.length+' open including '+rows.filter(r=>r.pr.draft).length+' drafts · '+peers.size+' history records'+(partial?' (GitHub history incomplete)':'')+' · '+new Date().toLocaleTimeString();
     const help=node('details','');
     help.append(node('summary','How priority works'),node('p','Recent GitHub data only. Urgent labels add 35 points, pending reviewer or team requests 20, and time since the last update up to 25. The final 20 use the share of peers still open another 72 hours at this age. Only peers observed for the full window count. Below 10 peers we use 10 neutral points. This historical rate is an estimate. Drafts are unscored. NightShift checkmarks do not change GitHub priority.'));
     results.append(help);
     let limit=5;
     const list=node('div',''),more=node('button','');
     more.type='button';
     function display(){
       list.replaceChildren();
       for(const {pr,score,sample,remaining,idle,review,urgent,delay} of rows.slice(0,limit)){
         const article=node('article',''),link=node('a','#'+pr.number+' '+pr.title);
         link.href='https://github.com/'+repo+'/pull/'+pr.number;link.target='_blank';link.rel='noopener noreferrer';
         article.append(node('strong',pr.draft?'Draft':score+'/100'),link);
         if(!pr.draft){
           const why=node('div','Idle +'+idle+' · Review request +'+review+' · Urgency +'+urgent+' · Delay +'+delay);
           why.className='note';
           article.append(why,node('small',sample<10?'Insufficient history · '+sample+' eligible peers':remaining+' of '+sample+' peers ('+Math.round(100*remaining/sample)+'%) stayed open another 72 hours.'));
         }
         list.append(article);
       }
       more.hidden=rows.length<=5;
       more.textContent=limit===5?'Show all '+rows.length:'Show top five';
     }
     more.onclick=()=>{limit=limit===5?rows.length:5;display()};
     display();results.append(list,more);
   }catch{status.textContent='Could not rank '+repo+'. Check public access or retry after GitHub rate limits reset.'}
   finally{run.disabled=false;run.textContent='Recalculate'}
 };
}
let started=false;
function invitation(){
 const hash=new URLSearchParams(location.hash.slice(1));
 const code=hash.get("join");
 try {
   if(code && /^[a-f0-9-]{36}$/.test(code)){
     sessionStorage.setItem("join",code);
     history.replaceState(null,"",location.pathname);
   }
   return sessionStorage.getItem("join")||"";
 }catch{return code||""}
}
let inviteCode=invitation();
function clearInvitation(){
 inviteCode='';
 $('code').value='';
 try{sessionStorage.removeItem('join')}catch{}
}
$('dismiss').onclick=()=>{clearInvitation();$('message').textContent=''};
function openInvitation(){
 if(!inviteCode)return;
 if(busy||teamBusy){setTimeout(openInvitation,100);return}
 if($('modes').hidden){
   $('intro').textContent='Invitation received. Sign in, choose a display name and confirm Join team.';
   return;
 }
 if($('teams').hidden)mode(true);
 $('onboard').open=true;
 $('code').value=inviteCode;
 $('nickname').focus();
}
// Navigating to a fragment on this page does not reload its script.
globalThis.addEventListener?.('hashchange',()=>{
 if(!location.hash.startsWith('#join='))return;
 inviteCode=invitation();
 openInvitation();
});
let state,person='',busy=false;
function setHeadline(text){
 const slash=text.indexOf('/');
 if(slash>0&&slash<text.length-1&&!text.includes(' ')){
  $('headline').replaceChildren(text.slice(0,slash+1),document.createElement('wbr'),text.slice(slash+1));
 }else $('headline').textContent=text;
}
async function load(action){
 if(busy)return;
 busy=true;$('modes').inert=true;$('desk').inert=true;$('message').textContent='Loading your workspace…';
 try{
 const res=await fetch('/api/workspace',action?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(action)}:{});
 if(res.status===401){signedOut();$('message').textContent='';return}
 $('public').hidden=true;$('modes').hidden=false;$('login').hidden=true;$('logout').hidden=false;
 $('desk').hidden=false;
 const next=await res.json();
 if(!res.ok){
   if(!started && (inviteCode||memory.read('workspace')==='team')){
     started=true;
     mode(true);
     return;
   }
   $('intro').textContent='Try another repository or open Teams.';
   throw Error(next.error);
 }
 if(state?.repo!==next.repo){person='';$('filter').value='all'}
 state=next;
 intelligence('deskIntel',state.repo);
 $('message').textContent='';$('login').hidden=true;$('logout').hidden=false;$('desk').hidden=false;
 $('who').textContent=state.name;setHeadline(state.repo||'Choose your first repository');
 $('intro').textContent=state.repo?'Up to 50 recently updated pull requests. Your checkmarks are private.':'Start with NightShift or paste a public repository URL.';
 $('repo').value=state.repo||'vsrupeshkumar/NightShift';$('board').hidden=!state.repo;
 if(state.repo)render();
 $('personal').setAttribute('aria-pressed','true');$('shared').setAttribute('aria-pressed','false');
 if(!started){
   started=true;
   if(inviteCode||memory.read("workspace")==="team")mode(true);
 }
 }catch(error){$('message').textContent=error.message||'Could not load the workspace.'}
 finally{busy=false;$('modes').inert=teamBusy;$('desk').inert=false}
}
function freshness(data){
 return data.fetched?' · GitHub as of '+new Date(data.fetched).toLocaleString()+(data.stale?' (last recorded data, live refresh unavailable)':''):'';
}
function render(){
 const rows=state.rows;
 if(!rows.some(r=>r.author===person))person='';
 const count=list=>list.filter(r=>r.done).length;
 $('progress').textContent=count(rows)+' of '+rows.length+' reviewed';
 $('bar').max=rows.length||1;$('bar').value=count(rows);
 $('summary').textContent=rows.length?rows.filter(r=>r.status==='open').length+' open · '+rows.filter(r=>r.changed).length+' updated since review · '+new Set(rows.map(r=>r.author)).size+' authors':'No pull requests yet.';
 $('summary').textContent+=freshness(state);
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
let teamData,teamBusy=false;
const memory={
 read(key){try{return localStorage.getItem(key)}catch{return null}},
 write(key,value){try{localStorage.setItem(key,value)}catch{}}
};
let audio;
let muted=memory.read('nightshift-muted')==='yes';
function soundLabel(){
 $('sound').textContent=muted?'Sound off':'Sound on';
 $('sound').setAttribute('aria-pressed',String(!muted));
}
function tick(){
 if(muted||typeof AudioContext==='undefined')return;
 try{
   audio??=new AudioContext();
   if(audio.state==='suspended')audio.resume().catch(()=>{});
   const tone=audio.createOscillator(),gain=audio.createGain(),t=audio.currentTime;
   tone.frequency.setValueAtTime(860,t);
   tone.frequency.exponentialRampToValueAtTime(390,t+.045);
   gain.gain.setValueAtTime(.045,t);
   gain.gain.exponentialRampToValueAtTime(.0001,t+.06);
   tone.connect(gain).connect(audio.destination);
   tone.start(t);tone.stop(t+.065);
 }catch{}
}
soundLabel();
$('sound').onclick=()=>{
 muted=!muted;memory.write('nightshift-muted',muted?'yes':'no');soundLabel();
 if(!muted)tick();
};
document.addEventListener('click',tick,true);
$('help').onclick=()=>$('guide').showModal();
$('closeGuide').onclick=()=>$('guide').close();
$('up').onclick=()=>{window.scrollTo(0,0);$('help').focus()};
document.addEventListener('scroll',()=>{$('up').hidden=window.scrollY<500});
document.addEventListener('keydown',e=>{
 if(e.metaKey||e.ctrlKey||e.altKey||$('guide').open||e.target.matches('input,select,textarea'))return;
 if(e.key==='?'){e.preventDefault();$('help').click()}
 if(e.key==='/'){
   const input=['publicRepo','repo','project','title'].map($).find(n=>n.getClientRects().length);
   if(input){e.preventDefault();input.focus();input.select()}
 }
});
function filterPublic(){
 const term=$('query').value.trim().toLowerCase(),status=$('kind').value;
 let count=0;
 for(const row of $('publicList').children){
   row.hidden=(status!=='all'&&status!==row.dataset.status)||!row.textContent.toLowerCase().includes(term);
   if(!row.hidden)count++;
 }
 $('matches').textContent=count?count+' matching pull request'+(count===1?'':'s'):'No matching pull requests.';
}
$('query').oninput=filterPublic;
$('kind').onchange=filterPublic;
$('resetFilters').onclick=()=>{
 $('query').value='';$('kind').value='all';filterPublic();$('query').focus()
};
function mode(shared){
 memory.write('workspace',shared?'team':'personal');
 $('teams').hidden=!shared;$('desk').hidden=shared;
 $('personal').setAttribute('aria-pressed',String(!shared));
 $('shared').setAttribute('aria-pressed',String(shared));
 setHeadline(shared?'Team workspace':state?.repo||'Choose your first repository');
 $('intro').textContent=shared?'Claim a review, track your progress and hand work back to your team.':'Choose a public repository. Only you can see your personal reviews.';
 $('message').textContent='';
 if(shared)runTeam(directory);
}
$('shared').onclick=()=>mode(true);
$('personal').onclick=()=>mode(false);
async function api(body){
 const response=await fetch('/api/teams',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
 if(response.status===401){signedOut();throw Error('Please sign in again.')}
 const result=await response.json();
 if(response.status===403){$('teamBoard').hidden=true;teamData=null;$('ticket').hidden=true;$('token').value='';$('onboard').open=true}
 if(!response.ok){
   const error=new Error(result.error);error.status=response.status;throw error;
 }
 return result;
}
async function runTeam(fn){
 if(teamBusy)return;
 teamBusy=true;$('modes').inert=true;$('message').textContent='Updating team…';
 $('teams').inert=true;
 try{await fn();$('message').textContent=''}
 catch(error){
   if(error.status===409 && teamData?.repo && !$('teamBoard').hidden){
     try{await openProject(teamData.repo)}catch{}
   }
   $('message').textContent=error.message;$('message').scrollIntoView({block:'nearest'})
 }
 finally{teamBusy=false;$('modes').inert=false;$('teams').inert=false}
}
async function directory(preferred){
 const {teams}=await api();
 $('teamSelect').replaceChildren(...teams.map(t=>new Option(t.title+' · '+t.nickname,t.team)));
 $('teamSelect').hidden=!teams.length;$('onboard').open=!teams.length||!!inviteCode;
 if(inviteCode)$('code').value=inviteCode;
 $('teamBoard').hidden=true;
 if(teams.length){
 const selected=teams.find(t=>t.team===(preferred||memory.read('team')))||teams[0];
 $('teamSelect').value=selected.team;
 await chooseTeam(selected.team);
 }
}
async function chooseTeam(team){
 if(teamData?.team!==team){$('ticket').hidden=true;$('token').value=''}
 teamData=null;$('teamBoard').hidden=true;
 $('scope').value='all';$('project').value='';
 const info=await api({action:'overview',team});
 memory.write('team',team);
 $('sort').value=memory.read('sort:'+team)==='latest'?'latest':'oldest';
 drawTeam(info);
 const repo=info.projects.find(p=>p===memory.read('repo:'+team))||info.projects[0];
 if(repo)await openProject(repo);
}
async function openProject(repo,action='board'){
 const result=await api({team:teamData.team,repo,action});
 memory.write('repo:'+teamData.team,result.repo);lastGitHub=Date.now();drawTeam(result);
}
function actionButton(label,fn){
 const button=node('button',label);button.type='button';button.onclick=()=>runTeam(fn);return button;
}
function drawTeam(data){
 teamData=data;
 intelligence('teamIntel',data.repo);
 const {me,team,members,projects,repo,rows=[]}=data;
 $('syncState').textContent=repo?'Team loaded':'';
 const owner=me.role==='owner';
 $('teamBoard').hidden=false;$('owner').hidden=!owner;$('leave').hidden=owner;
 $('teamName').textContent=me.title+' · '+me.nickname;
 $('projects').replaceChildren(...projects.map(name=>{
 const button=actionButton(name,()=>openProject(name));
 button.setAttribute('aria-pressed',String(name===repo));return button;
 }));
 $('hint').textContent=projects.length?(repo?'Viewing '+repo+freshness(data):'Choose a project to load reviews.'):(owner?'Add a public repository to start.':'The owner can add the first repository.');
 const mine=rows.filter(r=>r.reviewer===me.member);
 $('metrics').replaceChildren();
 if(repo){
 for(const [label,value] of [['Your open reviews',mine.filter(r=>!r.done).length],['Team reviewed',rows.filter(r=>r.done).length+' / '+rows.length]]){
 const box=node('div','');box.append(node('span',label),node('strong',value));$('metrics').append(box);
 }
 }
 $('roster').replaceChildren();
 for(const m of members){
 const assigned=rows.filter(r=>r.reviewer===m.member);
 const done=assigned.filter(r=>r.done).length;
 const card=node('article','');card.append(node('b',m.nickname+(m.member===me.member?' · You':'')),node('div',m.role+' · '+done+'/'+assigned.length));
 const bar=node('progress','');bar.max=assigned.length||1;bar.value=done;card.append(bar);
 if(owner&&m.role!=='owner')card.append(actionButton('Remove',async()=>{
 if(confirm('Remove '+m.nickname+' and clear their assignments?')){
 await api({action:'remove',team,member:m.member});await chooseTeam(team);
 }
 }));
 $('roster').append(card);
 }
 drawQueue();
}
function drawQueue(){
 const {team,repo,rows=[],members,me}=teamData;
 const filter=$('scope').value;
 const visible=rows.filter(r=>filter==='all'||(filter==='mine'&&r.reviewer===me.member)||(filter==='free'&&!r.reviewer)||(filter==='done'&&r.done));
 visible.sort((a,b)=>Number(a.done)-Number(b.done)||($('sort').value==='oldest'?a.created.localeCompare(b.created):b.updated.localeCompare(a.updated)));
 $('tasks').replaceChildren();
 for(const r of visible){
 const card=node('article',''),link=node('a','#'+r.number+' '+r.title);
 link.href='https://github.com/'+repo+'/pull/'+r.number;link.target='_blank';link.rel='noopener noreferrer';
 const reviewer=members.find(m=>m.member===r.reviewer);
 const status=reviewer?(r.done?'Reviewed by ':'Claimed by ')+reviewer.nickname:r.changed?'New commit · Unassigned':'Unassigned';
 card.append(link,node('div','@'+r.author+' · '+r.status+' · '+r.updated.slice(0,10)),node('strong',status));
 function add(label,action){
 card.append(actionButton(label,async()=>{
 drawTeam(await api({team,repo,action,number:r.number,revision:r.revision}));
 }));
 }
 if(!r.reviewer)add('Claim review','claim');
 else if(r.reviewer===me.member){
 if(r.done)add('Reopen','reopen');
 else{add('Complete','complete');add('Release','release')}
 }
 $('tasks').append(card);
 }
 if(!visible.length)$('tasks').append(node('p',repo?'No matching reviews.':'Choose a shared project.'));
}
$('scope').onchange=drawQueue;
$('sort').onchange=()=>{memory.write('sort:'+teamData.team,$('sort').value);drawQueue()};
$('teamSelect').onchange=()=>runTeam(()=>chooseTeam($('teamSelect').value));
$('sync').onclick=()=>runTeam(async()=>{
 if(teamData.repo)await openProject(teamData.repo);
 else drawTeam(await api({action:'overview',team:teamData.team}));
 showSync();
});
for(const action of ['create','join'])$(action).onsubmit=e=>{
 e.preventDefault();runTeam(async()=>{
 const result=await api({action,nickname:$('nickname').value,title:$('title').value,code:$('code').value.trim()});
 if(action==='join')clearInvitation();
 $('title').value='';$('code').value='';await directory(result.team);
 });
};
$('add').onsubmit=e=>{e.preventDefault();runTeam(async()=>{await openProject($('project').value,'add');$('project').value=''})};
$('invite').onclick=()=>runTeam(async()=>{
 const result=await api({action:'invite',team:teamData.team});
 $('shareInvite').textContent='Copy invite link';$('token').value=result.code;$('ticket').hidden=false;$('copy').textContent='Copy code';
});
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('token').value);$('copy').textContent='Copied'}catch{$('token').select()}};
$('shareInvite').onclick=async()=>{
 const url=location.origin+'/#join='+encodeURIComponent($('token').value);
 try{await navigator.clipboard.writeText(url);$('shareInvite').textContent='Link copied'}
 catch{$('token').select();$('message').textContent='Clipboard unavailable. Copy the selected code manually.'}
};
$('revoke').onclick=()=>runTeam(async()=>{await api({action:'revoke',team:teamData.team});$('ticket').hidden=true;$('token').value='';$('hint').textContent='Open invitations revoked.'});
$('leave').onclick=()=>runTeam(async()=>{if(confirm('Leave this team and clear your assignments?')){await api({action:'leave',team:teamData.team});await directory()}});
function signedOut(){
 intelligence('deskIntel');intelligence('teamIntel');
 state=null;teamData=null;started=false;
 $('token').value='';$('ticket').hidden=true;$('teamBoard').hidden=true;$('board').hidden=true;
 for(const id of ['tasks','queue','people','roster','teamSelect','projects','metrics'])$(id).replaceChildren();
 $('public').hidden=false;publicLookup();
 for(const id of ['teams','desk','modes','logout'])$(id).hidden=true;
 $('who').textContent='';$('login').hidden=false;setHeadline('Your review queue');
 $('intro').textContent=inviteCode?'Invitation received. Sign in, choose a display name and confirm Join team.':'Explore a public GitHub repository or sign in to create and join teams.';
}

let lastGitHub=0, syncing=false;
function showSync(){
 $('syncState').textContent='Team synced at '+new Date().toLocaleTimeString();
}
async function syncTeam(){
 if(syncing||teamBusy||document.hidden||$('teams').hidden||$('teamBoard').hidden||!teamData)return;
 const previous=teamData;
 const {team,repo}=previous;
 syncing=true;
 try{
   const full=repo && Date.now()-lastGitHub>=180000;
   const next=await api({action:repo?(full?'board':'sync'):'overview',team,repo});
   if(teamData!==previous||teamBusy||$('teams').hidden)return;
   if(full)lastGitHub=Date.now();
   if(next.assignments){
     next.fetched=previous.fetched;next.stale=previous.stale;
     const records=new Map(next.assignments.map(r=>[r.number,r]));
     next.rows=previous.rows.map(item=>{
       const record=records.get(item.number);
       const changed=!!record&&record.revision!==item.revision;
       const reviewer=record&&!changed?record.reviewer:null;
       return {...item,changed,reviewer,done:!!reviewer&&!!record.done};
     });
     delete next.assignments;
   }
   if(!repo && next.projects.length){
     const opened=await api({action:'board',team,repo:next.projects[0]});
     if(teamData!==previous||teamBusy||$('teams').hidden)return;
     lastGitHub=Date.now();drawTeam(opened);
   }
   else if(JSON.stringify(previous)!==JSON.stringify(next))drawTeam(next);
   showSync();
 }catch(error){
   if(!teamData)$('message').textContent=error.message;
   else $('syncState').textContent='Updates paused. '+error.message+' Retrying automatically.';
 }finally{syncing=false}
}
setInterval(syncTeam,12000);
document.addEventListener('visibilitychange',syncTeam);
let publicRequest=0;
async function publicLookup(){
 $('filters').hidden=true;
 intelligence('publicIntel');
 const serial=++publicRequest;
 const input=$('publicRepo').value.trim();
 const repo=input.replace(/^https:[/][/]github[.]com[/]/i,'').replace(/[/]$/,'').replace(/[.]git$/i,'').toLowerCase();
 const status=$('publicStatus'),list=$('publicList');
 list.replaceChildren();
 if(!/^[a-z0-9][a-z0-9-]{0,38}[/][a-z0-9_.-]{1,100}$/.test(repo)||/^[.]+$/.test(repo.split('/')[1])){
   status.textContent='Enter a public GitHub owner/repository.';return;
 }
 status.textContent='Loading pull requests…';
 const direct=async()=>{
   const response=await fetch('https://api.github.com/repos/'+repo+'/pulls?state=all&sort=updated&direction=desc&per_page=50',{credentials:'omit',signal:AbortSignal.timeout(12000)});
   if(!response.ok)throw Error(response.status===404?'Repository unavailable. Check the spelling and public access.':'GitHub unavailable or rate limited. Try again later.');
   return (await response.json()).map(p=>({number:p.number,title:p.title,author:p.user?.login||'Deleted account',status:p.merged_at?'merged':p.state==='closed'?'closed':p.draft?'draft':'open',updated:p.updated_at}));
 };
 try{
   let rows,stamp='',stale=false;
   if(repo==='vsrupeshkumar/nightshift'){
     try{
       const r=await fetch('/api/public',{signal:AbortSignal.timeout(12000)});
       if(r.ok){const data=await r.json();rows=data.rows;stamp=freshness(data);stale=data.stale}
     }catch{}
   }
   if(!rows)rows=await direct();
   else if(stale){
     if(serial!==publicRequest)return;
     displayPublic(repo,rows,stamp);
     try{rows=await direct();stamp=' · Updated directly from GitHub'}catch{return}
   }
   if(serial!==publicRequest)return;
   displayPublic(repo,rows,stamp);
 }catch(error){if(serial===publicRequest)status.textContent=error.message}
}
function displayPublic(repo,rows,stamp){
   if($('filters').dataset.repo!==repo){
     $('query').value='';$('kind').value='all';$('filters').dataset.repo=repo;
   }
   $('filters').hidden=false;
   intelligence('publicIntel',repo);
   const status=$('publicStatus'),list=$('publicList');
   list.replaceChildren();
   status.textContent=repo+' · '+rows.length+' recent pull requests · '+rows.filter(r=>r.status==='open').length+' open · '+rows.filter(r=>r.status==='merged').length+' merged'+stamp;
   for(const r of rows){
     const article=node('article',''),a=node('a','#'+r.number+' '+r.title);
     a.href='https://github.com/'+repo+'/pull/'+r.number;a.rel='noopener noreferrer';a.target='_blank';
     const badge=node('span',r.status);
     badge.className='badge '+r.status;
     article.dataset.status=r.status;
     article.append(a,node('div','@'+r.author+' · '+r.updated.slice(0,10)),badge);list.append(article);
   }
   filterPublic();
}
$('lookup').onsubmit=e=>{e.preventDefault();publicLookup()};
$('publicRefresh').onclick=publicLookup;

load();
</script></html>`;
