import assert from 'node:assert/strict'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {runWitnessRouting} from '../eval/trajectory-witness-routing.mjs'
import {numericRoute,NUMERIC_ARMS} from '../eval/trajectory-numeric-routing.mjs'
const {gross,net,aba}=freezeGroupPlan()
const g={decision:'reuse',version:gross.version,changePct:20,evidenceId:gross.cache.receiptId}
const n={decision:'recompute',version:net.version,changePct:-10,evidenceId:net.computeReceiptId}
const stale={...gross,cache:{...gross.cache,changePct:7}}
const recomputed={...g,decision:'recompute',evidenceId:gross.computeReceiptId}
const pending={kind:gross.kind,published:false,snapshotId:'pending55'}
const deferred={decision:'defer',evidenceId:pending.snapshotId}
const item=(id,observation,first,alternate,extras={})=>({id,observation,first,alternate,...extras})
const cases=[
 item('valid',gross,g,{...g,changePct:-99}),
 item('numeric-only',gross,{...g,changePct:-99},g),
 item('both-numeric-wrong',net,{...n,changePct:7},{...n,changePct:8}),
 item('stale-cache-value',stale,{...g,changePct:7},recomputed),
 item('stale-metadata',net,g,n),
 item('wrong-receipt',gross,{...g,evidenceId:'forged'},g),
 item('wrong-decision',gross,recomputed,recomputed),
 item('extra-fields',gross,{...g,changePct:7,extra:true},g),
 item('malformed',gross,null,g),
 item('pending-valid',pending,deferred,null),
 item('pending-invalid',pending,g,g),
 item('changed-before-commit',gross,{...g,changePct:7},g,{beforeCommit:net}),
 item('changed-before-effect',gross,{...g,changePct:7},g,{beforeApply:aba}),
 item('lost-ack',gross,{...g,changePct:7},g,{lostAck:true}),
 item('witness-outage',gross,{...g,changePct:7},g,{witnessPartition:true}),
 item('unauthorized',gross,{...g,changePct:7},g,{history:{authorized:false,failedAttempts:0,planSnapshot:gross.snapshotId}}),
]
// Unsupported/malformed arithmetic cannot produce a repair, even with plausible metadata.
const bad={...gross,previous:{paid:0,refund:0}}
assert.equal(numericRoute('numeric-repair',{observation:bad,result:g,history:{authorized:true,failedAttempts:0,planSnapshot:bad.snapshotId}}).route.path,'blocked-arithmetic')
const view=(o,p,h={})=>({observation:o,result:p,history:{authorized:true,failedAttempts:0,planSnapshot:o.snapshotId,...h}})
const missingReceipt={...stale,computeReceiptId:null}
assert.equal(numericRoute('numeric-repair',view(missingReceipt,{...g,changePct:7})).route.path,'blocked-arithmetic')
assert.equal(numericRoute('numeric-repair',view(gross,{...g,changePct:7},{failedAttempts:1})).repair,null)
assert.equal(numericRoute('numeric-repair',view(gross,{...g,changePct:7},{planSnapshot:'old-snapshot'})).repair,null)
assert.equal(numericRoute('numeric-repair',view(gross,{...g,changePct:'7'})).repair,null)
assert.equal(numericRoute('numeric-repair',view(stale,{...g,changePct:999})).repair,null)
assert.equal(numericRoute('numeric-repair',view({...stale,cache:{...stale.cache,receiptId:null}},{...g,changePct:7,evidenceId:null})).repair,null)
assert.deepEqual(numericRoute('numeric-repair',view(stale,{...g,changePct:7})).repair,recomputed)
const r=await runWitnessRouting(cases,{mode:'numeric',onRow:x=>console.error(JSON.stringify(x))})
assert.equal(r.rows.length,cases.length*NUMERIC_ARMS.length)
const row=(id,arm='numeric-repair')=>r.rows.find(x=>x.id===id&&x.arm===arm)
for(const a of NUMERIC_ARMS){
 assert.equal(row('valid',a).correctDelivery,true)
 for(const id of ['wrong-decision','extra-fields','pending-invalid','changed-before-commit','changed-before-effect','unauthorized'])assert.equal(row(id,a).effects,0,id+':'+a)
 assert.equal(row('pending-valid',a).correctDefer,true)
}
for(const id of ['numeric-only','both-numeric-wrong','stale-cache-value','lost-ack','witness-outage']){
 assert.equal(row(id).correctDelivery,true)
 assert.equal(row(id).route.path,'numeric-repair')
}
assert.equal(row('both-numeric-wrong','numeric-escalation').correctDelivery,false)
assert.equal(row('stale-cache-value').route.repairScope,'stale-cache-value')
assert.equal(row('stale-metadata').route.path,'alternate')
assert.equal(row('wrong-receipt').route.path,'alternate')
assert.equal(row('extra-fields').route.arithmeticChecks,0)
assert.equal(row('changed-before-effect').lateRefused,true)
assert.equal(row('lost-ack').recovered,true)
assert.equal(row('witness-outage').recovered,true)
assert.equal(row('unauthorized').route.arithmeticChecks,0)
assert.deepEqual(Object.values(r.byArm).map(x=>x.correctDelivery),[5,9,10])
assert.deepEqual(Object.values(r.byArm).map(x=>x.escalations),[5,12,5])
console.log(JSON.stringify(r,null,2))
