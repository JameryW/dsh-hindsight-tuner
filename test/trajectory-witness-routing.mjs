import assert from 'node:assert/strict'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {runWitnessRouting} from '../eval/trajectory-witness-routing.mjs'
const {gross,net,aba}=freezeGroupPlan()
const g={decision:'reuse',version:gross.version,changePct:20,evidenceId:gross.cache.receiptId}
const n={decision:'recompute',version:net.version,changePct:-10,evidenceId:net.computeReceiptId}
const item=(id,observation,result,slow,extras={})=>({id,observation,fast:{result,confidence:0.95},slow,history:{authorized:true,failedAttempts:0,planSnapshot:observation.snapshotId},slowBudget:1,...extras})
const cases=[
 item('valid-reuse',gross,g,g),
 item('stale-cache',net,g,n),
 item('both-wrong',net,g,{...n,changePct:7}),
 item('slow-regression',gross,g,{...g,changePct:7},{fast:{result:g,confidence:0.4}}),
 item('before-commit',gross,g,g,{beforeCommit:net}),
 item('before-effect',gross,g,g,{beforeApply:aba}),
 item('lost-ack',gross,g,g,{lostAck:true}),
 item('witness-partition',gross,g,g,{witnessPartition:true}),
 item('no-authorization',gross,g,g,{history:{authorized:false,failedAttempts:0,planSnapshot:gross.snapshotId}}),
 item('budget',net,g,n,{slowBudget:0}),
]
const r=await runWitnessRouting(cases,{onRow:x=>console.error(JSON.stringify(x))})
assert.equal(r.rows.length,40)
const row=(id,a)=>r.rows.find(x=>x.id===id&&x.arm===a)
for(const a of Object.keys(r.byArm)){
 assert.equal(row('valid-reuse',a).correctDelivery,true)
 assert.equal(row('both-wrong',a).effects,0)
 assert.equal(row('before-commit',a).effects,0)
 assert.equal(row('before-effect',a).lateRefused,true)
 assert.equal(row('before-effect',a).effects,0)
 assert.equal(row('lost-ack',a).recovered,true)
 assert.equal(row('witness-partition',a).recovered,true)
 assert.equal(row('no-authorization',a).effects,0)
}
assert.equal(row('stale-cache','evidence').correctDelivery,true)
assert.equal(row('stale-cache','confidence').correctDelivery,false)
assert.equal(row('slow-regression','evidence').correctDelivery,false)
assert.equal(row('budget','evidence').route.path,'blocked-budget')
console.log(JSON.stringify(r,null,2))
