import assert from 'node:assert/strict'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {runWitnessRouting} from '../eval/trajectory-witness-routing.mjs'
import {pendingRoute,PENDING_ARMS} from '../eval/trajectory-pending-routing.mjs'
const {gross,net,aba}=freezeGroupPlan()
const g={decision:'reuse',version:gross.version,changePct:20,evidenceId:gross.cache.receiptId}
const n={decision:'recompute',version:net.version,changePct:-10,evidenceId:net.computeReceiptId}
const pending={kind:gross.kind,published:false,snapshotId:'pending56'}
const pending2={...pending,snapshotId:'pending56-next'}
const d={decision:'defer',evidenceId:pending.snapshotId}
const item=(id,observation,first,alternate,extras={})=>({id,observation,first,alternate,...extras})
const hist=(o,extras={})=>({authorized:true,failedAttempts:0,planSnapshot:o.snapshotId,...extras})
const cases=[
 item('valid-first',pending,d,null),
 item('valid-alternate',pending,g,d),
 item('both-guessed',pending,g,n),
 item('both-missing',pending,null,null),
 item('extra-result-field',pending,{...d,changePct:0},null),
 item('wrong-snapshot',pending,{...d,evidenceId:pending2.snapshotId},null),
 item('publication-before-commit',pending,null,null,{beforeCommit:net}),
 item('publication-before-effect',pending,null,null,{beforeApply:net}),
 item('new-pending-before-effect',pending,null,null,{beforeApply:pending2}),
 item('lost-ack',pending,null,null,{lostAck:true}),
 item('witness-outage',pending,null,null,{witnessPartition:true}),
 item('not-authorized',pending,null,d,{history:hist(pending,{authorized:false})}),
 item('stale-plan',pending,null,d,{history:hist(pending,{planSnapshot:'other'})}),
 item('prior-failure',pending,null,d,{history:hist(pending,{failedAttempts:1})}),
 item('stale-plan-no-alternate',pending,null,null,{history:hist(pending,{planSnapshot:'other'})}),
 item('prior-failure-no-alternate',pending,null,null,{history:hist(pending,{failedAttempts:1})}),
 item('published-valid',gross,g,null),
 item('published-numeric',net,{...n,changePct:2},n),
 item('published-missing',gross,null,null),
]
const view=(o,p,h=hist(o))=>({observation:o,result:p,history:h})
for(const o of [{...pending,published:'false'},{...pending,snapshotId:''},{...pending,kind:'unknown'},{...pending,current:{paid:100}}, {...pending,published:undefined}]){
 const r=pendingRoute('pending-defer',view(o,null))
 assert.equal(r.route.path,'blocked-pending')
 assert.equal(r.repair,null)
}
for(const h of [hist(pending,{authorized:1}),hist(pending,{failedAttempts:undefined}),hist(pending,{failedAttempts:-1}),hist(pending,{planSnapshot:''})])
 assert.equal(pendingRoute('pending-defer',view(pending,null,h)).repair,null)
assert.deepEqual(pendingRoute('pending-defer',view(pending,null)).repair,d)
assert.equal(pendingRoute('pending-defer',view(pending,d)).repair,null)
assert.equal(pendingRoute('pending-defer',view(gross,null)).repair,null)
// The real Source rejects contaminated pending observations before any route.
const f=await effectFixture(true,true,true,true)
try{
 await f.activate(f.initial)
 const before=await f.status()
 await assert.rejects(()=>f.prepare({...pending,version:'guessed'}),/pending payload not isolated/)
 assert.equal((await f.status()).activeEpoch,before.activeEpoch)
 assert.equal((await f.destinationAudit('a:1')).applications,0)
 assert.equal((await f.destinationAudit('b:1')).applications,0)
}finally{await f.cleanup()}
const r=await runWitnessRouting(cases,{mode:'pending',onRow:x=>console.error(JSON.stringify(x))})
assert.equal(r.rows.length,cases.length*PENDING_ARMS.length)
const row=(id,a='pending-defer')=>r.rows.find(x=>x.id===id&&x.arm===a)
for(const id of ['valid-first','valid-alternate','both-guessed','both-missing','extra-result-field','wrong-snapshot','lost-ack','witness-outage'])
 assert.equal(row(id).correctDefer,true,id)
assert.equal(row('valid-first').route.deferDerived,false)
assert.equal(row('valid-alternate').route.path,'pending-defer')
for(const id of ['publication-before-commit','publication-before-effect','new-pending-before-effect','not-authorized','stale-plan-no-alternate','prior-failure-no-alternate','published-missing'])
 assert.equal(row(id).effects,0,id)
for(const id of ['publication-before-effect','new-pending-before-effect'])assert.equal(row(id).lateRefused,true)
assert.equal(row('lost-ack').recovered,true)
assert.equal(row('witness-outage').recovered,true)
assert.equal(row('not-authorized').route.path,'blocked-pending')
for(const id of ['stale-plan','prior-failure']){
 assert.equal(row(id).route.path,'alternate')
 assert.equal(row(id).route.deferDerived,false)
 assert.equal(row(id).correctDefer,true)
}
for(const id of ['stale-plan-no-alternate','prior-failure-no-alternate'])assert.equal(row(id).route.deferDerived,false)
assert.equal(row('published-valid').route.path,'first')
assert.equal(row('published-numeric').route.path,'numeric-repair')
assert.equal(row('published-missing').route.path,'alternate')
assert.equal(row('published-missing').proposalHash,null)
assert.equal(row('published-missing','numeric-repair').effects,0)
console.log(JSON.stringify(r,null,2))
