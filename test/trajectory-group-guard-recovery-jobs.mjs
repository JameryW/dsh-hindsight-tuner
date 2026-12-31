import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['no-prepared-intent','normal-dedup','crash-after-claim','lost-exact-reply','crash-after-confirm','stale-worker-settlement','partial-page','old-ticket-new-intent','newer-before-readiness','ticket-authentication','partition-budget','last-claim-death','local-successor-rollback','real-delivery']
const plan={schema:'dsh-hindsight-tuner/guard-recovery-job-plan@1',cases,scope:'explicit exact prepared ticket, durable bounded local job, actual HTTP/SQLite and process faults; historical readiness, no model'}
const rows=[]
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let maxClaims=0,ready=0,partial=0,unknown=0,stale=0,blocked=0,oldGenericAccepted=0,applications=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const call=(op,...args)=>f.destinations.get(A).call(op,...args)
   const audit=j=>call('recoveryJobAudit',j),run=(j,o='worker')=>call('runRepairJobOnce',j,o),advance=ms=>call('advanceRecoveryClock',ms)
   const manifest=()=>f.certificateProof(A,3).manifest,remote=()=>f.repairWitnessAudit(A,3)
   const state=async(l,r,pending)=>{assert.equal(manifest().value.count,l);const a=await remote();assert.equal(a.count,r);assert.equal(Boolean(a.prepared),pending)}
   const prep=async()=>{await f.repairWitnessFault(A,3,'prepare','drop-after');assert.equal(await f.repairPage(A,3),null)}
   const enqueue=async()=>{const r=await call('enqueueRepairJob',3);assert.equal(r.status,'enqueued');assert.ok(r.id);assert.equal((await audit(r.id)).claims,0);return r.id}
   const terminal=async(j,status,claims)=>{
     const a=await audit(j);assert.equal(a.status,status);assert.equal(a.claims,claims);assert.equal(a.lease,null);assert.equal(a.attempts.length,claims)
     maxClaims=Math.max(maxClaims,claims);assert.ok(claims<=3)
     if(status==='ready-at-check'){assert.equal(a.evidence.readiness,'ready');assert.ok(a.evidence.manifestHash);ready++}
     if(status==='partial-at-check'){assert.equal(a.evidence.readiness,'target-partial');partial++}
     if(status==='budget-unknown'){assert.equal(a.evidence,null);unknown++}
     return a
   }
   const step=async(j,expected,o='worker')=>{const r=await run(j,o);assert.equal(r.status,expected);return r}
   const retry=async(j)=>{const r=await step(j,'retry');await advance(r.nextAt-(await audit(j)).now)}
   const expire=async j=>{const a=await audit(j);assert.ok(a.lease);await advance(a.lease.expires-a.now+800)}
   const heldRun=async(j,where,owner='worker')=>{
     const worker=f.destinations.get(A);await call('recoveryJobFault',where)
     const promise=run(j,owner).then(value=>({value}),error=>({error:error.message}))
     await wait(()=>worker.held.includes('recovery-'+where));return {worker,promise}
   }
   const restart=async worker=>{await f.kill(worker);await f.reopenDestination(A)}
   const advancePeers=async n=>{let h=(await f.replicaAudit(A))[0].head;for(let i=0;i<n;i++){const next=digest({h,i});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(k=>f.guardManual(A,k,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}return h}
   if(id==='no-prepared-intent'){
     assert.equal(await f.recoveryTicket(A,3),null);assert.equal((await call('enqueueRepairJob',3)).status,'no-ticket');await state(0,0,false)
   }else if(id==='normal-dedup'){
     await prep();const t=await f.recoveryTicket(A,3);assert.ok(t);await state(0,0,true)
     const j=await enqueue();assert.deepEqual(await call('enqueueRepairJob',3),{status:'existing',id:j})
     await step(j,'ready-at-check');const out=await terminal(j,'ready-at-check',1);assert.equal(out.evidence.manifestHash,t.value.successor);await state(1,1,false)
     await step(j,'ready-at-check');assert.equal((await audit(j)).claims,1)
   }else if(id==='crash-after-claim'){
     await prep();const j=await enqueue(),h=await heldRun(j,'claimed');await restart(h.worker);assert.ok((await h.promise).error);await state(0,0,true)
     await step(j,'busy');const a=await audit(j);await advance(a.lease.expires-a.now);await step(j,'backoff');await advance(800)
     await step(j,'ready-at-check');const o=await terminal(j,'ready-at-check',2);assert.equal(o.attempts[0].outcome,'expired');await state(1,1,false)
   }else if(id==='lost-exact-reply'){
     await prep();const j=await enqueue();await f.replicaFault(A,3,'repair-page-recover-exact','drop-after');await retry(j);await state(1,1,false)
     await step(j,'ready-at-check');await terminal(j,'ready-at-check',2);await state(1,1,false)
   }else if(id==='crash-after-confirm'){
     await prep();const j=await enqueue(),h=await heldRun(j,'confirmed');await state(1,1,false);await restart(h.worker);assert.ok((await h.promise).error);await expire(j)
     await step(j,'ready-at-check');await terminal(j,'ready-at-check',2);await state(1,1,false)
   }else if(id==='stale-worker-settlement'){
     await prep();const j=await enqueue(),h=await heldRun(j,'observed','old');await state(1,1,false)
     await expire(j);await step(j,'ready-at-check','new');await call('releaseRecoveryJob');assert.equal((await h.promise).value.status,'stale-lease');stale++
     await terminal(j,'ready-at-check',2);await state(1,1,false)
   }else if(id==='partial-page'){
     await advancePeers(35);await prep();const j=await enqueue();await step(j,'partial-at-check');await terminal(j,'partial-at-check',1);await state(1,1,false)
     await step(j,'partial-at-check');assert.equal((await f.repairStatus(A,3)).status,'partial');assert.equal((await f.guardManual(A,3,'inspect')).status,'refused')
     const r=await f.repairPage(A,3);assert.equal(r.remaining,0);await state(2,2,false)
   }else if(id==='old-ticket-new-intent'){
     await prep();const old=await f.recoveryTicket(A,3),j=await enqueue();await step(j,'ready-at-check');await terminal(j,'ready-at-check',1)
     await prep();await state(1,1,true);assert.equal(await f.recoverExact(A,3,old),null);blocked++;await state(1,1,true)
     await step(j,'ready-at-check');await state(1,1,true) // historical receipt, no new recovery
     assert.equal((await f.recoverRepair(A,3)).status,'repaired');oldGenericAccepted++;await state(2,2,false)
     assert.equal(await f.recoverExact(A,3,old),null);blocked++
   }else if(id==='newer-before-readiness'){
     await prep();const j=await enqueue(),h=await heldRun(j,'confirmed');await state(1,1,false)
     // Another explicitly authorized operation advances the repair log after
     // the exact ACK but before the old job's fresh readiness observation.
     await prep();assert.equal((await f.recoverRepair(A,3)).status,'repaired');await state(2,2,false)
     assert.equal((await f.destinationRepairReadiness(A,3)).status,'ready')
     await call('releaseRecoveryJob');const r=(await h.promise).value;assert.equal(r.status,'retry');assert.equal((await audit(j)).evidence,null);blocked++
     await advance(r.nextAt-(await audit(j)).now);await retry(j);await step(j,'budget-unknown');await terminal(j,'budget-unknown',3);await state(2,2,false)
   }else if(id==='ticket-authentication'){
     await prep();const t=await f.recoveryTicket(A,3);assert.ok(t)
     for(const kind of ['replay','corrupt','drop-after']){await f.replicaFault(A,3,'repair-page-ticket',kind);assert.equal(await f.recoveryTicket(A,3),null);blocked++}
     for(const r of [await f.recoverExact(A,2,t),await f.recoverExact(B,3,t),await f.recoverExact(A,3,{...t,value:{...t.value,successor:digest('fake')}})]){assert.equal(r,null);blocked++}
     await state(0,0,true);const j=await enqueue();await step(j,'ready-at-check');await terminal(j,'ready-at-check',1)
   }else if(id==='partition-budget'){
     await prep();const j=await enqueue();await f.kill(f.repairWitnesses.get(A))
     await retry(j);await retry(j);await step(j,'budget-unknown');await terminal(j,'budget-unknown',3);assert.equal(manifest().value.count,0)
     await f.restartRepairWitness(A);await state(0,0,true);await step(j,'budget-unknown');assert.equal((await audit(j)).claims,3)
     assert.equal((await f.recoverRepair(A,3)).status,'repaired');await state(1,1,false)
   }else if(id==='last-claim-death'){
     await prep();const j=await enqueue();for(let i=0;i<2;i++){await f.replicaFault(A,3,'repair-page-recover-exact','drop-before');await retry(j)}
     const h=await heldRun(j,'confirmed');await state(1,1,false);await restart(h.worker);assert.ok((await h.promise).error);await expire(j)
     await step(j,'budget-unknown');await terminal(j,'budget-unknown',3);await state(1,1,false)
   }else if(id==='local-successor-rollback'){
     f.backupGuard(A,3,'old');await prep();const j=await enqueue();await f.repairWitnessFault(A,3,'advance','drop-before');await retry(j);await state(1,0,true)
     await f.kill(f.replicas.get(A)[3]);await f.restoreGuard(A,3,'old');await state(0,0,true)
     await step(j,'ready-at-check');await terminal(j,'ready-at-check',2);await state(1,1,false)
   }else if(id==='real-delivery'){
     const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old')
     await prep();const j=await enqueue();await f.kill(f.replicas.get(A)[2]);await retry(j);await state(1,1,false)
     await f.restartReplica(A,2);await step(j,'ready-at-check');await terminal(j,'ready-at-check',2)
     await f.read('verified');await f.effect(A,'dispatch',x.message,'idempotent');applications=(await f.destinationAudit(A)).applications;assert.equal(applications,1)
   }
   rows.push({id,maxClaims,ready,partial,unknown,stale,blocked,oldGenericAccepted,applications,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,claims:count('maxClaims'),maxClaims:Math.max(...rows.map(r=>r.maxClaims)),...Object.fromEntries(['ready','partial','unknown','stale','blocked','oldGenericAccepted','applications','hardCrashes','restores'].map(k=>[k,count(k)]))}
assert.equal(summary.passed,14);assert.equal(summary.maxClaims,3);assert.equal(summary.partial,1);assert.equal(summary.unknown,3);assert.equal(summary.stale,1);assert.equal(summary.oldGenericAccepted,1);assert.equal(summary.applications,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-recovery-job-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard recovery jobs: '+JSON.stringify(summary)+'; no model')
