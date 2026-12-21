import test from 'node:test'
import assert from 'node:assert/strict'
import {analyze} from './run.mjs'

const now = Date.UTC(2026,6,1)
const ago = h => new Date(now-h*3600000).toISOString()
const pr = {number:1,createdAt:ago(120),updatedAt:ago(120),labels:[],reviewRequests:[],isDraft:false}
const history = Array.from({length:10}, (_,i) => ({
  number:100+i, createdAt:ago(200), closedAt:i<3 ? ago(8) : null
}))
test('conditions on survival, omits self and incomplete windows, counts closure at horizon', () => {
  const [r] = analyze([pr],history.concat([
    {...pr,createdAt:ago(300)}, {...pr,number:2,createdAt:ago(191)},
    {...pr,number:3,createdAt:ago(200),closedAt:ago(80)}
  ]),now)
  assert.equal(r.sample,10)
  assert.equal(r.openIn72h,0.7)
  assert.equal(r.score,39)
})
test('small cohort, priority, review state and draft handling', () => {
  const urgent = {...pr,labels:[{name:'P0'}],reviewRequests:[{}]}
  const rows = analyze([{...urgent,number:2,isDraft:true}, {...urgent,number:3,reviewDecision:'APPROVED'},urgent],history.slice(1),now)
  assert.deepEqual(rows.map(r=>[r.number,r.score,r.openIn72h]),[[1,90,null],[3,70,null],[2,0,null]])
})
test('empty queue and invalid date', () => {
  assert.deepEqual(analyze([],[]),[])
  assert.throws(()=>analyze([{...pr,createdAt:'invalid'}],[],now),/timestamps/)
})

import {rankPulls} from '../../backend/worker/index.js'
test('dashboard and dialect scorer agree on common GitHub signals', () => {
  const pulls = Array.from({length:24},(_,i)=>({...pr,number:i+1,isDraft:i%7===0,
    updatedAt:ago(i*5),labels:i%3?[{name:'Priority: high'}]:[],reviewRequests:i%2?[{}]:[]}))
  const scored = rankPulls(pulls.map(p=>({...p,created_at:p.createdAt,updated_at:p.updatedAt,
    draft:p.isDraft,requested_reviewers:p.reviewRequests})),history.map(p=>({...p,
    created_at:p.createdAt,closed_at:p.closedAt})),now)
  assert.deepEqual(scored.map(r=>[r.pr.number,r.score,r.sample,r.remaining]),
    analyze(pulls,history,now).map(r=>[r.number,r.score,r.sample,r.remaining]))
})
