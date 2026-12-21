import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'

const hour = 3600000
function hours(ms, round = Math.floor) {
  const n = round(ms / hour)
  if (!Number.isSafeInteger(n) || n < 0 || n > 10000000) throw Error('Invalid GitHub timestamps')
  return n
}

// Only bounded numbers and booleans enter the temporary driver.
export function analyze(open, history, now = Date.now()) {
  if (!open.length) return []
  const calls = open.map((p, i) => {
    const age = hours(now - Date.parse(p.createdAt))
    const idle = hours(now - Date.parse(p.updatedAt))
    const urgent = p.labels.some(l => /^(urgent|critical|p0|p1|priority: ?(high|critical))$/i.test(l.name))
    const requested = p.reviewRequests.length > 0 || p.reviewDecision === 'REVIEW_REQUIRED'
    const peers = history.filter(q => q.number !== p.number &&
      now - Date.parse(q.createdAt) >= (age + 72) * hour)
      .map(q => q.closedAt ? hours(Date.parse(q.closedAt) - Date.parse(q.createdAt), Math.ceil) : 4294967295)
    const args = [i, age, idle, urgent, requested, p.reviewDecision === 'APPROVED', !!p.isDraft]
    return 'rank(' + args.join(',') + ', &[' + peers.join(',') + ']);'
  })
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-attention-'))
  try {
    const root = process.env.RATTLE_ROOT && resolve(process.env.RATTLE_ROOT)
    const source = readFileSync(new URL('priority.rt', import.meta.url), 'utf8')
    const main = join(dir, 'main.rt')
    const bin = join(dir, 'attention')
    writeFileSync(main, (root ? source : source.replace('#![dialect(Rust)]', '')) +
      '\nfn main() {\n' + calls.join('\n') + '\n}\n')
    if (root) {
      const libs = ['core','os','access','heap','global','alloc','std']
      execFileSync(join(root,'build/rattle'), ['build','--unproved','--crate-name','attention','--output',bin,
        '--library-crates', libs.join(','), ...libs.map(l => l+'=bazel-bin/library/'+l+'/'+l+'.rti'),
        'attention='+main+',core,std'], {cwd:root})
    } else {
      execFileSync('rustc', ['--edition=2021', '--crate-name', 'attention', main, '-o', bin],
        {env:{...process.env, PATH:process.env.PATH+':'+join(homedir(),'.cargo/bin')}})
    }
    const rows = execFileSync(bin, {encoding:'utf8'}).trim().split('\n')
    if (rows.length !== open.length) throw Error('Incomplete ranking')
    return rows.map((line,index) => {
      const values = line.split(' ').map(Number)
      const [i,score,remaining,sample,delay,idle,urgent,review] = values
      if (i !== index || values.length !== 8 || !values.every(Number.isSafeInteger)) throw Error('Invalid ranking')
      const {number,title,url,isDraft,reviewDecision} = open[i]
      return {number,title,url,isDraft,reviewDecision,score,remaining,sample,
        openIn72h:sample >= 10 ? remaining/sample : null,
        points:isDraft ? {} : {delay,idle,urgent,review}}
    }).sort((a,b) => Number(a.isDraft)-Number(b.isDraft) || b.score-a.score || a.number-b.number)
  } finally { rmSync(dir, {recursive:true,force:true}) }
}

if (import.meta.main) {
  const [, , repo, flag] = process.argv
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || (flag && flag !== '--json')) throw Error('Usage: npm run attention -- owner/repo [--json]')
  function fetchPRs(state,limit,fields) {
    return JSON.parse(execFileSync('gh',['pr','list','-R',repo,'--state',state,'--limit',limit,'--json',fields],
      {encoding:'utf8',timeout:60000,maxBuffer:8000000}))
  }
  const open = fetchPRs('open','100','number,title,url,createdAt,updatedAt,isDraft,reviewDecision,reviewRequests,labels')
  const history = open.length ? fetchPRs('all','300','number,createdAt,closedAt') : []
  const rows = analyze(open,history)
  const engine = process.env.RATTLE_ROOT ? 'Rattle (unproved)' : 'Rust compatibility build'
  if (flag === '--json') console.log(JSON.stringify({repo,engine,history:history.length,rows},null,2))
  else {
    console.log(repo, engine, rows.length, 'open PRs sampled ·', history.length, 'history records')
    for (const r of rows) {
      const chance = r.openIn72h === null ? 'insufficient history' : Math.round(100*r.openIn72h)+'% of peers stayed open another 72h'
      console.log('#'+r.number, r.isDraft ? 'draft' : r.score+'/100', r.title.replace(/\p{C}/gu,' '))
      console.log(' ',chance,'(n='+r.sample+')',r.points,r.reviewDecision || '',r.url)
    }
  }
}
