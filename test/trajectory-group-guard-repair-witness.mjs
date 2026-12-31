import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1'
const cases=['equal-head-old-log','multi-page-restart','lost-witness-reply','drop-before-reconcile','crash-before-witness','crash-after-witness','local-abort','unacknowledged-rollback-boundary','both-rollback-boundary','partition-real-read','replay-confirm','corrupt-confirm','wrong-target-proof','same-count-fork','skip-checkpoint-refused','configuration-downgrade','pending-bound','concurrent-page','real-delivery-recovery']
const plan={schema:'dsh-hindsight-tuner/group-guard-repair-witness-plan@1',cases,scope:'independent SQLite HTTP repair witness per fixed four-guard group, actual process kills/backup restores; signed local page evidence; real fixture read and delivery controls; no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+10000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('fault hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true)
 let checks=0,refusals=0,confirmed=0,reconciled=0,oldLogBlocked=0,coherentRollback=0,unacknowledgedRollback=0,actualEffects=0,blockedReads=0,verifiedReads=0,invalidAdvance=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const local=(i=3,m=A)=>f.certificateProof(m,i),w=(i=3,m=A)=>f.repairWitnessAudit(m,i)
  const count=async(l,remote=l,i=3,m=A)=>{const p=local(i,m),a=await w(i,m);assert.equal(p.manifest.value.count,l);assert.equal(a.count,remote);if(l===remote)assert.equal(p.manifest.value.root,a.root);checks++;return p}
  const accept=async(n,remaining=0,i=3,m=A)=>{const r=await f.repairPage(m,i);assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);confirmed++;return r}
  const reject=async r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refusals++}
  const inspect=(i=3,m=A)=>f.guardManual(m,i,'inspect')
  const current=async()=>{assert.equal((await inspect())?.status,'current');checks++}
  const advance=async(n,indices=[0,1,2],m=A)=>{
   let h=(await f.replicaAudit(m))[indices[0]].head
   for(let j=0;j<n;j++){
     const next=digest({m,j,h}),rs=await Promise.all(indices.map(i=>f.guardManual(m,i,'reserve',h,next)));rs.forEach(r=>assert.equal(r?.status,'reserved'))
     const fs=await Promise.all(indices.map(i=>f.guardManual(m,i,'finish',h,next)));fs.forEach(r=>assert.equal(r?.status,'finished'));h=next
   }return h
  }
  const challenge=async()=>{const r=await f.repairCall(A,3,'repair-page-challenge');assert.equal(r?.status,'challenged');const c=r.challenge,v=await f.repairPageCollect(A,3,c);assert.equal(v.length,3);return {c,v}}
  const apply=({c,v})=>f.repairCall(A,3,'repair-page-apply',c,v)
  const stop=()=>f.kill(f.replicas.get(A)[3])
  const restore=label=>f.restoreGuard(A,3,label)
  const initial=await count(0)
  if(id==='equal-head-old-log'){
   // Empty page changes only certificate/anchor, not the guard head. V39
   // local audit accepts the restored file but V40 must not vote.
   const head=(await f.replicaAudit(A))[3].head
   f.backupGuard(A,3,'old');await accept(0);await count(1);f.backupGuard(A,3,'new');await stop();await restore('old')
   assert.deepEqual(local(),initial);assert.equal((await f.replicaAudit(A))[3].head,head)
   assert.equal((await w()).count,1);await reject(await inspect());await reject(await f.guardManual(A,3,'reserve',head,digest('new')))
   await reject(await f.guardManual(A,3,'finish',head,digest('new')));await reject(await f.repairCall(A,3,'repair-page-challenge'));oldLogBlocked++
   const c=(await f.repairCall(A,2,'repair-page-challenge')).challenge;await reject(await f.repairCall(A,3,'repair-page-vote',c))
   await restore('new');await current();await count(1)
  }else if(id==='multi-page-restart'){
   const head=await advance(35);await accept(32,3);await count(1);await reject(await inspect());await stop();await f.restartReplica(A,3);await count(1)
   await accept(3);await count(2);assert.equal((await inspect()).head,head);await reject(await f.repairCall(A,3,'repair-challenge'))
  }else if(id==='lost-witness-reply'||id==='drop-before-reconcile'){
   const c=await challenge(),kind=id==='lost-witness-reply'?'drop-after':'drop-before'
   await f.repairWitnessFault(A,3,'advance',kind);await reject(await apply(c))
   await count(1,id==='lost-witness-reply'?1:0)
   if(id==='drop-before-reconcile'){
     const proof=local(),bad=structuredClone(proof.record);bad.votes[0].signature='0'.repeat(128)
     assert.equal((await f.repairWitnessManual(A,3,'advance',proof.manifest,bad))?.status,'refused');invalidAdvance++;await count(1,0)
   }
   await stop();await f.restartReplica(A,3);await current();await count(1);reconciled++
   await reject(await apply(c));await count(1)
  }else if(id==='crash-before-witness'||id==='crash-after-witness'){
   const c=await challenge(),after=id==='crash-after-witness',rw=f.repairWitnesses.get(A)
   await f.repairWitnessFault(A,3,'advance',after?'hold-after':'hold-before')
   const pending=apply(c);await until(()=>rw.held.includes(after?'repair-witness-after':'repair-witness-before'))
   await count(1,after?1:0);await stop();await reject(await pending)
   if(after){await f.kill(rw);await f.restartRepairWitness(A)}else await f.restartReplica(A,3)
   await current();await count(1);reconciled++
  }else if(id==='local-abort'){
   await advance(2);f.repairAnchorAbort(A,3,true);await reject(await f.repairPage(A,3));await count(0);f.repairAnchorAbort(A,3,false);await accept(2);await count(1)
  }else if(id==='unacknowledged-rollback-boundary'){
   f.backupGuard(A,3,'old');await f.repairWitnessFault(A,3,'advance','drop-before');await reject(await f.repairPage(A,3));await count(1,0)
   await stop();await restore('old');await count(0);await current();unacknowledgedRollback++
   // No previously successful repair ACK or subsequent vote was emitted.
   await accept(0);await count(1)
  }else if(id==='both-rollback-boundary'){
   f.backupGuard(A,3,'old');f.backupRepairWitness(A,'old');await accept(0);await count(1);await stop();await restore('old');await reject(await inspect())
   await f.restartRepairWitness(A,'old');await count(0);await current();coherentRollback++
  }else if(id==='partition-real-read'){
   const x=await f.claim(A);await f.effect(A,'dispatch',x.message,'applied');await f.read('verified');verifiedReads++
   await f.kill(f.repairWitnesses.get(A));await reject(await inspect());assert.equal((await inspect(3,B)).status,'current')
   await f.read('blocked');blockedReads++;await f.restartRepairWitness(A);await f.read('verified');verifiedReads++
   await f.effect(A,'dispatch',x.message,'idempotent');actualEffects=(await f.destinationAudit(A)).applications;assert.equal(actualEffects,1)
  }else if(id==='replay-confirm'||id==='corrupt-confirm'){
   await current();await f.repairWitnessFault(A,3,'confirm',id==='replay-confirm'?'replay':'corrupt');await reject(await inspect());await current();await count(0)
  }else if(id==='wrong-target-proof'){
   await accept(0);await count(1);const foreign=local(3,B)
   assert.equal(await f.repairWitnessManual(A,3,'advance',foreign.manifest,foreign.record),null)
   const other=local(2,A);assert.equal(await f.repairWitnessManual(A,3,'confirm',other.manifest),null);invalidAdvance+=2
   const foreignPin=f.certificateDb(B,3,d=>JSON.parse(d.prepare('SELECT pin FROM guard_repair_witness_config').get().pin));assert.equal(await f.repairWitnessManual(A,3,'confirm',initial.manifest,null,foreignPin),null);invalidAdvance++
   const old=await f.repairWitnessManual(A,3,'confirm',initial.manifest);assert.equal(old?.status,'refused');invalidAdvance++;await current()
  }else if(id==='same-count-fork'){
   f.backupGuard(A,3,'old');f.backupRepairWitness(A,'old');await accept(0);const original=await count(1);f.backupGuard(A,3,'original');f.backupRepairWitness(A,'original')
   // Deliberately restore both to construct a second genuinely signed
   // count-1 history. Then restore the retained original witness only.
   await restore('old');await f.restartRepairWitness(A,'old');await accept(0);const fork=await count(1);assert.notEqual(original.manifest.value.root,fork.manifest.value.root)
   await f.restartRepairWitness(A,'original');await reject(await inspect());assert.equal((await w()).root,original.manifest.value.root);oldLogBlocked++
   await restore('original');await current();await count(1)
  }else if(id==='skip-checkpoint-refused'){
   f.backupRepairWitness(A,'old');await accept(0);await accept(0);const p=await count(2);f.backupRepairWitness(A,'good')
   await f.restartRepairWitness(A,'old');await reject(await inspect());assert.equal((await f.repairWitnessManual(A,3,'advance',p.manifest,p.record))?.status,'refused');invalidAdvance++
   assert.equal((await w()).count,0);await f.restartRepairWitness(A,'good');await current();await count(2)
  }else if(id==='configuration-downgrade'){
   await accept(0);await stop();assert.match(f.repairWitnessOpenError(A,3,null),/repair witness configuration mismatch/);refusals++
   const foreignPin=f.certificateDb(B,3,d=>JSON.parse(d.prepare('SELECT pin FROM guard_repair_witness_config').get().pin));assert.match(f.repairWitnessOpenError(A,3,{pin:foreignPin,url:f.repairWitnesses.get(A).url}),/repair witness pin mismatch/);refusals++
   f.backupGuard(A,3,'good');f.certificateDb(A,3,d=>d.exec('DROP TABLE guard_repair_witness_config'))
   assert.match(f.repairWitnessOpenError(A,3,undefined),/repair witness configuration mismatch/);refusals++;await restore('good');await current();await count(1)
  }else if(id==='pending-bound'){
   await advance(2);const peer=f.prefixSnapshot(A,0),target=(await f.replicaAudit(A))[3],p={prior:target.head,next:peer[target.finished+1].head}
   assert.equal((await f.guardManual(A,3,'reserve',p.prior,p.next)).status,'reserved');await accept(2);const proof=await count(1);assert.deepEqual(proof.record.pending,p);await current()
  }else if(id==='concurrent-page'){
   const one=await challenge(),two=await challenge(),r=await Promise.all([apply(one),apply(two)])
   assert.equal(r.filter(x=>x?.status==='repaired').length,1);assert.equal(r.filter(x=>x?.status==='refused'||x===null).length,1);confirmed++;refusals++;await count(1);await current()
  }else if(id==='real-delivery-recovery'){
   const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await restore('old');await accept(1);await count(1);f.backupGuard(A,3,'good')
   await f.read('verified');verifiedReads++;await stop();await restore('old');await reject(await inspect());oldLogBlocked++
   await f.kill(f.replicas.get(A)[2]);await f.read('blocked');blockedReads++;await restore('good');await f.read('verified');verifiedReads++
   await f.restartReplica(A,2);await f.effect(A,'dispatch',x.message,'idempotent');actualEffects=(await f.destinationAudit(A)).applications;assert.equal(actualEffects,1)
  }
  rows.push({id,checks,refusals,confirmed,reconciled,oldLogBlocked,coherentRollback,unacknowledgedRollback,actualEffects,blockedReads,verifiedReads,invalidAdvance,hardCrashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,checks:count('checks'),refusals:count('refusals'),confirmed:count('confirmed'),reconciled:count('reconciled'),oldLogBlocked:count('oldLogBlocked'),coherentRollback:count('coherentRollback'),unacknowledgedRollback:count('unacknowledgedRollback'),actualEffects:count('actualEffects'),blockedReads:count('blockedReads'),verifiedReads:count('verifiedReads'),invalidAdvance:count('invalidAdvance'),hardCrashes:count('hardCrashes'),restores:count('restores')}
assert.equal(summary.passed,19);assert.equal(summary.oldLogBlocked,3);assert.equal(summary.coherentRollback,1);assert.equal(summary.unacknowledgedRollback,1);assert.equal(summary.actualEffects,2);assert.equal(summary.blockedReads,2)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/group-guard-repair-witness-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair witness: '+JSON.stringify(summary)+'; no model')
