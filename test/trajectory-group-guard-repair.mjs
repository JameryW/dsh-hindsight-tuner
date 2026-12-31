import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1'
const cases=['aligned-idempotent','lagged-restore-progress','pending-matching','two-two-split','missing-peer','duplicate-vote','forged-vote','wrong-group','old-challenge','restart-challenge','changed-target','divergent-pending','divergent-finished','no-rewind','rollback-destination','lost-apply-reply','multi-step-prefix','pending-peer','one-corrupt-vote','one-replayed-vote','atomic-repair-abort','history-limit']
const plan={schema:'dsh-hindsight-tuner/group-guard-repair-plan@1',cases,scope:'fixed four pinned guards; explicit repair using all three other peers; actual HTTP processes and SQLite histories; bounded 48 finished rows; no model'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true);let repair=0,refused=0,beforeBlocked=0,afterVerified=0,appended=0,checks=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const x=await f.claim(A),send=(s='applied')=>f.effect(A,'dispatch',x.message,s)
  const replica=async i=>(await f.replicaAudit(A))[i]
  const assertAligned=async(n,apps=1)=>{const d=await f.destinationAudit(A),rs=await f.replicaAudit(A);assert.equal(d.applications,apps);assert.equal(d.distinctEffects,apps);assert.equal(rs.filter(g=>g&&!g.pending&&g.head===d.guardHead).length,n);checks++}
  const begin=async(m=A,i=3)=>{const r=await f.repairCall(m,i,'repair-challenge');assert.equal(r.status,'challenged');return r.challenge}
  const votes=(c,m=A,i=3)=>f.repairCollect(m,i,c)
  const apply=(c,v,m=A,i=3)=>f.repairCall(m,i,'repair-apply',c,v)
  const accept=async(r,n)=>{assert.equal(r?.status,'repaired');assert.equal(r.appended,n);repair++;appended+=n}
  const reject=async r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refused++}
  const lag=async()=>{f.backupGuard(A,3,'old');await send();await f.restoreGuard(A,3,'old');await assertAligned(3)}
  const certificate=async()=>{const c=await begin(),v=await votes(c);assert.equal(v.length,3);return {c,v}}
  switch(id){
  case 'aligned-idempotent':await send();await accept(await f.repair(A,3),0);await assertAligned(4);break
  case 'lagged-restore-progress':{
   await lag();await f.kill(f.replicas.get(A)[2]);await f.read('blocked');beforeBlocked++;await f.restartReplica(A,2);await accept(await f.repair(A,3),1);await assertAligned(4);await f.kill(f.replicas.get(A)[2]);await f.read('verified');afterVerified++;await send('idempotent');await assertAligned(3);break}
  case 'pending-matching':await f.replicaFault(A,3,'finish','drop-before');await send();assert.ok((await replica(3)).pending);await accept(await f.repair(A,3),1);await assertAligned(4);break
  case 'two-two-split':{
   f.backupGuard(A,0,'old');await f.kill(f.replicas.get(A)[3]);await send();await f.restoreGuard(A,0,'old');await f.restartReplica(A,3);const before=await f.replicaAudit(A);await reject(await f.repair(A,3));assert.deepEqual(await f.replicaAudit(A),before);await f.read('blocked');beforeBlocked++;await assertAligned(2);break}
  case 'missing-peer':await lag();await f.kill(f.replicas.get(A)[2]);await reject(await f.repair(A,3));await assertAligned(2);break
  case 'duplicate-vote':case 'forged-vote':case 'wrong-group':case 'old-challenge':case 'restart-challenge':case 'changed-target':{
   await lag();const {c,v}=await certificate(),before=await replica(3)
   if(id==='duplicate-vote')await reject(await apply(c,[v[0],v[0],v[2]]))
   if(id==='forged-vote')await reject(await apply(c,[{...v[0],signature:'00'.repeat(64)},v[1],v[2]]))
   if(id==='wrong-group'){const b=await begin(B);const bv=await votes(b,B);assert.equal(bv.length,3);await reject(await apply(c,bv))}
   if(id==='old-challenge'){await begin();await reject(await apply(c,v))}
   if(id==='restart-challenge'){await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await reject(await apply(c,v))}
   if(id==='changed-target'){assert.equal((await f.guardManual(A,3,'reserve',before.head,digest('different'))).status,'reserved');const changed=await replica(3);await reject(await apply(c,v));assert.deepEqual(await replica(3),changed);break}
   assert.deepEqual(await replica(3),before);await accept(await f.repair(A,3),1);await assertAligned(4);break}
  case 'divergent-pending':case 'divergent-finished':{
   await lag();const old=await replica(3),next=digest('different');assert.equal((await f.guardManual(A,3,'reserve',old.head,next)).status,'reserved')
   if(id==='divergent-finished')assert.equal((await f.guardManual(A,3,'finish',old.head,next)).status,'finished')
   const before=await replica(3);await reject(await f.repair(A,3));assert.deepEqual(await replica(3),before);await assertAligned(3);break}
  case 'no-rewind':{
   for(let i=0;i<3;i++)f.backupGuard(A,i,'before');await send();const current=await replica(3)
   for(let i=0;i<3;i++)await f.restoreGuard(A,i,'before')
   await reject(await f.repair(A,3));assert.deepEqual(await replica(3),current);await assertAligned(1);break}
  case 'rollback-destination':{
   f.backupDestination(A,'old');await lag();await f.restoreDestination(A,'old');await accept(await f.repair(A,3),1);await f.read('blocked');await send('rejected');await assertAligned(0,0);break}
  case 'lost-apply-reply':{
   await lag();const {c,v}=await certificate();await f.replicaFault(A,3,'repair-apply','drop-after');await reject(await apply(c,v));await assertAligned(4);await reject(await apply(c,v));await accept(await f.repair(A,3),0);break}
  case 'multi-step-prefix':{
   f.backupGuard(A,3,'old');await send();await f.activate(await f.prepare(freezeGroupPlan().net));await f.commit(await f.makeRequest());const y=await f.claim(A);await f.effect(A,'dispatch',y.message,'applied');await f.restoreGuard(A,3,'old');await assertAligned(3,2);await accept(await f.repair(A,3),3);await assertAligned(4,2);break}
  case 'pending-peer':{
   await lag();const g=await replica(0);assert.equal((await f.guardManual(A,0,'reserve',g.head,digest('pending'))).status,'reserved');await reject(await f.repair(A,3));await assertAligned(2);break}
  case 'atomic-repair-abort':{
   await lag();const before=await replica(3),{c,v}=await certificate();f.repairAbort(A,3,true);await reject(await apply(c,v));assert.deepEqual(await replica(3),before);f.repairAbort(A,3,false);await accept(await f.repair(A,3),1);await assertAligned(4);break}
  case 'history-limit':{
   const old=await replica(3);let h=old.head
   for(let j=0;j<48;j++){const next=digest({j});for(let i=0;i<3;i++){assert.equal((await f.guardManual(A,i,'reserve',h,next)).status,'reserved');assert.equal((await f.guardManual(A,i,'finish',h,next)).status,'finished')}h=next}
   assert.equal((await replica(0)).finished,49);await reject(await f.repair(A,3));assert.deepEqual(await replica(3),old);checks++;break}
  case 'one-corrupt-vote':case 'one-replayed-vote':{
   await lag();if(id==='one-replayed-vote'){const c=await begin();assert.equal((await votes(c)).length,3)}
   await f.replicaFault(A,0,'repair-vote',id==='one-corrupt-vote'?'corrupt':'replay');await reject(await f.repair(A,3));await assertAligned(3);await accept(await f.repair(A,3),1);await assertAligned(4);break}
  }
  rows.push({id,repair,refused,beforeBlocked,afterVerified,appended,checks,crashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,repairs:count('repair'),refusals:count('refused'),beforeBlocked:count('beforeBlocked'),afterVerified:count('afterVerified'),appended:count('appended'),checks:count('checks'),hardCrashes:count('crashes'),restores:count('restores')}
assert.equal(summary.passed,22);assert.equal(summary.afterVerified,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/group-guard-repair-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair: '+JSON.stringify(summary)+'; no model')
