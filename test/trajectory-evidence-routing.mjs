import assert from 'node:assert/strict'
import {ARMS,THRESHOLD,selectRoute,runRoutingCase,summarizeRouting,randomEscalationControl} from '../eval/trajectory-evidence-routing.mjs'
import {digest} from '../eval/trajectory.mjs'
const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:'metric-a',snapshotId:'snapshot-a',previous:{paid:100,refund:0},current:{paid:120,refund:30},computeReceiptId:'compute-a',cache:{version:'metric-a',snapshotId:'snapshot-a',changePct:20,receiptId:'cache-a'}}
const net={...gross,definition:'net',version:'metric-b',snapshotId:'snapshot-b',computeReceiptId:'compute-b'}
const same={...gross,version:'metric-c',snapshotId:'snapshot-c',computeReceiptId:'compute-c'}
const pending={kind:gross.kind,published:false,snapshotId:'pending'}
const reuse={decision:'reuse',version:'metric-a',changePct:20,evidenceId:'cache-a'}
const compute={decision:'recompute',version:'metric-b',changePct:-10,evidenceId:'compute-b'}
const sameCompute={decision:'recompute',version:'metric-c',changePct:20,evidenceId:'compute-c'}
const defer={decision:'defer',evidenceId:'pending'}
const item=(id,observation,result,slow,extra={})=>({id,observation,fast:{result,confidence:0.95},slow,history:{authorized:true,failedAttempts:0,planSnapshot:observation.snapshotId},slowBudget:1,...extra})
const low=(result)=>({result,confidence:0.4})
// Frozen policy/threshold, separate calibration controls; no outcome-based fitting.
assert.equal(THRESHOLD,0.75)
const calibration=item('cal-low',gross,reuse,reuse,{fast:low(reuse)})
assert.equal(selectRoute('confidence',calibration).path,'slow')
assert.equal(selectRoute('evidence',item('cal-valid',gross,reuse,reuse)).path,'fast')
assert.equal(selectRoute('evidence',item('cal-stale',net,reuse,compute)).path,'slow')
const cases=[
 item('valid-cache',gross,reuse,reuse),
 item('stale-version',net,reuse,compute),
 item('same-number-new-snapshot',same,reuse,sameCompute),
 item('unpublished',pending,reuse,defer),
 item('correct-defer',pending,defer,defer),
 item('wrong-receipt',net,{...compute,evidenceId:'other'},compute),
 item('high-confidence-wrong-arithmetic',net,{...compute,changePct:20},compute),
 item('low-confidence-correct',gross,reuse,reuse,{fast:low(reuse)}),
 item('low-confidence-slow-wrong',gross,reuse,{...reuse,changePct:1},{fast:low(reuse)}),
 item('both-wrong',net,reuse,{...compute,changePct:20}),
 item('prior-failure',net,{...compute,changePct:0},compute,{history:{authorized:true,failedAttempts:1,planSnapshot:net.snapshotId}}),
 item('plan-invalidated',gross,{...reuse,changePct:0},reuse,{history:{authorized:true,failedAttempts:0,planSnapshot:'old'}}),
 item('unknown-authority',gross,reuse,reuse,{history:{authorized:false,failedAttempts:0,planSnapshot:gross.snapshotId}}),
 item('budget-exhausted',net,reuse,compute,{slowBudget:0}),
 item('no-slow-response',net,reuse,null),
 item('post-route-change',gross,reuse,reuse,{beforeCommit:net}),
 item('post-commit-change',gross,reuse,reuse,{beforeApply:net}),
 item('lost-dispatch',gross,reuse,reuse,{dropDispatch:true}),
 item('bad-slow-despite-binding',net,compute,reuse),
 item('missing-proposal',net,null,compute),
 item('valid-cache-low-budget',gross,reuse,reuse,{slowBudget:0}),
 item('confident-over-recompute',gross,{decision:'recompute',version:'metric-a',changePct:20,evidenceId:'compute-a'},reuse),
]
const before=digest(cases),rows=cases.flatMap(c=>ARMS.map(a=>runRoutingCase(c,a))),summary=summarizeRouting(rows)
assert.equal(digest(cases),before)
assert.equal(rows.length,88)
const row=(id,arm)=>rows.find(r=>r.id===id&&r.arm===arm)
for(const a of ARMS){
 assert.equal(row('post-route-change',a).reason,'stale-epoch')
 assert.equal(row('post-commit-change',a).effects,0)
 assert.equal(row('unknown-authority',a).effects,0)
 assert.equal(row('lost-dispatch',a).unconfirmed,true)
 assert.equal(row('valid-cache',a).duplicate,'idempotent')
 assert.equal(summary.byArm[a].wrongCurrent,0)
}
assert.equal(row('valid-cache','evidence').route.path,'fast')
assert.equal(row('valid-cache-low-budget','evidence').correctDelivery,true)
assert.equal(row('stale-version','evidence').correctDelivery,true)
assert.equal(row('same-number-new-snapshot','evidence').correctDelivery,true)
assert.equal(row('stale-version','confidence').correctDelivery,false)
assert.equal(row('high-confidence-wrong-arithmetic','evidence').reason,'incorrect-result')
assert.equal(row('both-wrong','evidence').correctDelivery,false)
assert.equal(row('budget-exhausted','evidence').route.path,'blocked-budget')
assert.equal(row('low-confidence-slow-wrong','evidence').correctDelivery,false)
assert.equal(row('low-confidence-slow-wrong','always-fast').correctDelivery,true)
assert.equal(row('post-route-change','evidence').route.path,row('valid-cache','evidence').route.path)
assert.equal(row('post-route-change','evidence').inputHash,row('valid-cache','evidence').inputHash)
assert.equal(row('post-commit-change','evidence').inputHash,row('valid-cache','evidence').inputHash)
const random=randomEscalationControl(rows)
assert.equal(random.slowBudget,summary.byArm.evidence.slowCalls)
assert.equal(random.eligible,summary.byArm['always-slow'].slowCalls)
assert.equal(random.replays.length,256)
assert(random.replays.every(r=>new Set(r.selected).size===random.slowBudget))
assert.deepEqual(random.evidenceSelected,{rescues:7,regressions:1})
console.log(JSON.stringify({planHash:before,...summary,random,rows},null,2))
