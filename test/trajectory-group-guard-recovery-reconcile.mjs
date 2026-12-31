import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['not-exhausted','before-apply','after-confirm','unconfirmed-local-successor','superseded','status-authentication','stale-reconciler','last-reconcile-death','partial-page','peer-partition','v44-ledger-upgrade','real-delivery']
const plan={schema:'dsh-hindsight-tuner/guard-recovery-reconcile-plan@1',cases,scope:'separate bounded read-only reconciliation of budget-unknown exact ticket; real HTTP/SQLite and subprocess faults; no model'}
const rows=[]
const wait=async fn=>{const end=Date.now()+8000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let ready=0,partial=0,unknown=0,stale=0,claims=0,recoveryClaims=0,unchanged=0,applications=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const call=(op,...args)=>f.destinations.get(A).call(op,...args)
   const audit=j=>call('recoveryJobAudit',j),ra=j=>call('recoveryReconcileAudit',j),run=(j,o='worker')=>call('runRepairJobOnce',j,o),reconcile=(j,o='observer')=>call('reconcileRepairJobOnce',j,o),advance=ms=>call('advanceRecoveryClock',ms)
   const original=async j=>{const {now,...a}=await audit(j);return a}
   // Compare actual signed certificate and independent witness state, not
   // just status labels. Read-only probes must not append/finalize a page.
   const snapshot=async()=>({local:f.certificateProof(A,3).manifest,remote:await f.repairWitnessAudit(A,3),destination:await f.destinationAudit(A)})
   const unchangedSince=async s=>{assert.deepEqual(await snapshot(),s);unchanged++}
   const state=async(l,r,pending)=>{const s=await snapshot();assert.equal(s.local.value.count,l);assert.equal(s.remote.count,r);assert.equal(Boolean(s.remote.prepared),pending);return s}
   const prep=async()=>{await f.repairWitnessFault(A,3,'prepare','drop-after');assert.equal(await f.repairPage(A,3),null);const e=await call('enqueueRepairJob',3);assert.equal(e.status,'enqueued');return e.id}
   const step=async(fn,j,want,o)=>{const r=await fn(j,o);assert.equal(r.status,want);return r}
   const expire=async(j,read)=>{const a=await read(j);assert.ok(a.lease);await advance(a.lease.expires-a.now+800)}
   const retry=async(fn,j,read)=>{const r=await step(fn,j,'retry');await advance(r.nextAt-(await read(j)).now)}
   const fault=where=>call('recoveryJobFault',where)
   const hold=async(j,where,fn,owner='worker')=>{
     const w=f.destinations.get(A);await fault(where)
     const promise=fn(j,owner).then(value=>({value}),error=>({error:error.message}))
     await wait(()=>w.held.includes('recovery-'+where));return {w,promise}
   }
   const restart=async h=>{await f.kill(h.w);await f.reopenDestination(A);assert.ok((await h.promise).error)}
   const exhaust=async(j,last)=>{
     for(let i=0;i<2;i++){await f.replicaFault(A,3,'repair-page-recover-exact','drop-before');await retry(run,j,audit)}
     if(last==='die-before'||last==='die-after'){
       const h=await hold(j,last==='die-before'?'claimed':'confirmed',run)
       await restart(h);await expire(j,audit);await step(run,j,'budget-unknown')
     }else{
       if(last==='before')await f.replicaFault(A,3,'repair-page-recover-exact','drop-before')
       if(last==='after')await f.replicaFault(A,3,'repair-page-recover-exact','drop-after')
       if(last==='unconfirmed')await f.repairWitnessFault(A,3,'advance','drop-before')
       await step(run,j,'budget-unknown')
     }
     const a=await original(j);assert.equal(a.claims,3);assert.equal(a.status,'budget-unknown');assert.equal(a.evidence,null);assert.equal(a.lease,null);recoveryClaims+=3;return a
   }
   const terminal=async(j,want,n,a,s)=>{
     const v=await ra(j);assert.equal(v.status,want);assert.equal(v.claims,n);assert.equal(v.lease,null);assert.equal(v.attempts.length,n);claims=n
     assert.deepEqual(await original(j),a);assert.equal((await run(j)).status,'budget-unknown');assert.deepEqual(await original(j),a)
     if(want==='ready-after-reconcile'){assert.equal(v.evidence.readiness,'ready');assert.equal(v.evidence.manifestHash,digest(s.local));ready++}
     if(want==='partial-after-reconcile'){assert.equal(v.evidence.readiness,'target-partial');assert.equal(v.evidence.manifestHash,digest(s.local));partial++}
     if(want==='reconcile-unknown'){assert.equal(v.evidence,null);unknown++}
     await step(reconcile,j,want);assert.equal((await ra(j)).claims,n);await unchangedSince(s)
   }
   if(id==='not-exhausted'){
     const j=await prep();await step(reconcile,j,'not-budget-unknown');assert.equal(await ra(j),null)
     await step(run,j,'ready-at-check');await step(reconcile,j,'not-budget-unknown');assert.equal(await ra(j),null)
     await step(reconcile,digest('foreign-job'),'not-budget-unknown');assert.equal((await f.destinations.get(B).call('reconcileRepairJobOnce',j,'worker')).status,'not-budget-unknown')
   }else if(id==='before-apply'||id==='after-confirm'){
     const j=await prep(),a=await exhaust(j,id==='before-apply'?'die-before':'die-after')
     const s=await state(id==='before-apply'?0:1,id==='before-apply'?0:1,id==='before-apply')
     if(id==='before-apply'){await retry(reconcile,j,ra);await unchangedSince(s);await step(reconcile,j,'reconcile-unknown');await terminal(j,'reconcile-unknown',2,a,s)}
     else{await step(reconcile,j,'ready-after-reconcile');await terminal(j,'ready-after-reconcile',1,a,s)}
   }else if(id==='unconfirmed-local-successor'){
     const j=await prep(),a=await exhaust(j,'unconfirmed'),s=await state(1,0,true)
     await retry(reconcile,j,ra);await unchangedSince(s);await step(reconcile,j,'reconcile-unknown');await terminal(j,'reconcile-unknown',2,a,s)
     // Only distinct explicitly authorized V42 recovery may finalize.
     assert.equal((await f.recoverRepair(A,3)).status,'settled');await state(1,1,false);await step(reconcile,j,'reconcile-unknown')
   }else if(id==='superseded'){
     const j=await prep(),a=await exhaust(j,'after');await state(1,1,false)
     await prep();assert.equal((await f.recoverRepair(A,3)).status,'repaired');const s=await state(2,2,false)
     assert.equal((await f.destinationRepairReadiness(A,3)).status,'ready')
     await retry(reconcile,j,ra);await step(reconcile,j,'reconcile-unknown');await terminal(j,'reconcile-unknown',2,a,s)
   }else if(id==='status-authentication'){
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     await f.repairStatus(A,3) // establish old signed reply
     await f.replicaFault(A,3,'repair-page-status','replay');await retry(reconcile,j,ra);await unchangedSince(s)
     await f.replicaFault(A,3,'repair-page-status','corrupt');await step(reconcile,j,'reconcile-unknown');await terminal(j,'reconcile-unknown',2,a,s)
   }else if(id==='stale-reconciler'){
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     const h=await hold(j,'reconcile-observed',reconcile,'old');await step(reconcile,j,'busy')
     await expire(j,ra);await step(reconcile,j,'ready-after-reconcile','new');await call('releaseRecoveryJob')
     assert.equal((await h.promise).value.status,'stale-lease');stale++
     await terminal(j,'ready-after-reconcile',2,a,s);assert.equal((await ra(j)).attempts[0].outcome,'expired')
   }else if(id==='last-reconcile-death'){
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     const h=await hold(j,'reconcile-claimed',reconcile);await restart(h);await expire(j,ra);await unchangedSince(s)
     const h2=await hold(j,'reconcile-observed',reconcile);await restart(h2);await expire(j,ra)
     await step(reconcile,j,'reconcile-unknown');await terminal(j,'reconcile-unknown',2,a,s)
   }else if(id==='partial-page'){
     let h=(await f.replicaAudit(A))[0].head
     for(let i=0;i<35;i++){const next=digest({h,i});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(k=>f.guardManual(A,k,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     await step(reconcile,j,'partial-after-reconcile');await terminal(j,'partial-after-reconcile',1,a,s);assert.equal((await f.repairStatus(A,3)).status,'partial')
   }else if(id==='peer-partition'){
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     await f.kill(f.replicas.get(A)[2]);await retry(reconcile,j,ra);await unchangedSince(s)
     await f.restartReplica(A,2);await step(reconcile,j,'ready-after-reconcile');await terminal(j,'ready-after-reconcile',2,a,s)
   }else if(id==='v44-ledger-upgrade'){
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     // Recreate the exact V44 table set in a stopped fixture; retain all
     // old recovery rows, binding and clock. Upgrade must be additive.
     await f.kill(f.destinations.get(A));f.recoveryJobDb(A,db=>db.exec('DROP TABLE recovery_reconcile_attempts; DROP TABLE recovery_reconciles'))
     await f.reopenDestination(A);assert.deepEqual(await original(j),a);assert.equal(await ra(j),null)
     await step(reconcile,j,'ready-after-reconcile');await terminal(j,'ready-after-reconcile',1,a,s)
   }else if(id==='real-delivery'){
     const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old')
     const j=await prep(),a=await exhaust(j,'after'),s=await state(1,1,false)
     await step(reconcile,j,'ready-after-reconcile');await terminal(j,'ready-after-reconcile',1,a,s)
     await f.read('verified');await f.effect(A,'dispatch',x.message,'idempotent');applications=(await f.destinationAudit(A)).applications;assert.equal(applications,1)
   }
   rows.push({id,ready,partial,unknown,stale,claims,recoveryClaims,unchanged,applications,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,...Object.fromEntries(['ready','partial','unknown','stale','claims','recoveryClaims','unchanged','applications','hardCrashes','restores'].map(k=>[k,count(k)])),maxReconcileClaims:Math.max(...rows.map(r=>r.claims))}
assert.equal(summary.passed,12);assert.equal(summary.ready,5);assert.equal(summary.partial,1);assert.equal(summary.unknown,5);assert.equal(summary.stale,1);assert.equal(summary.maxReconcileClaims,2);assert.equal(summary.applications,1);assert.equal(summary.recoveryClaims,33)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-recovery-reconcile-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard recovery reconcile: '+JSON.stringify(summary)+'; no model')
