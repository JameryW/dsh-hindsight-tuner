import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',N=32,cases=['not-partial','fixed-three-pages','extended-goal-matched','wrong-goal-and-binding','stale-challenge-restart','lost-prepare-exact-job','local-successor-unconfirmed','old-snapshot','witness-wrong-predecessor','real-multi-epoch-delivery']
const plan={schema:'dsh-hindsight-tuner/guard-fixed-page-plan@1',cases,scope:'explicit fixed continuation of already witnessed partial goal; actual HTTP/SQLite independent target/peer/Witness; matched generic extension and real multi-epoch delivery; no model'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let fixedPages=0,fixedRows=0,blocked=0,genericExtended=0,witnessRefusals=0,unchanged=0,recovered=0,applications=0,verifiedReads=0,blockedReads=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const proof=()=>f.certificateProof(A,3),remote=()=>f.repairWitnessAudit(A,3)
   const state=async(l,r,pending)=>{const p=proof(),w=await remote();assert.equal(p.manifest.value.count,l);assert.equal(w.count,r);assert.equal(Boolean(w.prepared),pending);if(l===r)assert.equal(p.manifest.value.root,w.root);return {p,w}}
   const stable=async before=>{assert.deepEqual({p:proof(),w:await remote()},before);unchanged++}
   const reject=r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));blocked++}
   const advance=async n=>{let h=(await f.replicaAudit(A))[0].head;for(let j=0;j<n;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}return h}
   const startPartial=async n=>{await advance(n);const r=await f.repairPage(A,3);assert.equal(r?.appended,N);assert.equal(r.remaining,n-N);await state(1,1,false);return (await goal())}
   const goal=async()=>{const s=await f.repairStatus(A,3);assert.equal(s.status,'partial');assert.ok(s.anchor&&s.manifestHash===digest(proof().manifest));return {manifestHash:s.manifestHash,anchor:s.anchor}}
   const begin=async g=>{const r=await f.repairCall(A,3,'repair-page-challenge-fixed',g);assert.equal(r?.status,'challenged');assert.equal(r.challenge.value.fixedManifest,g.manifestHash);assert.deepEqual(r.challenge.value.anchor,g.anchor);return r.challenge}
   const votes=async c=>{const v=await f.repairPageCollect(A,3,c);assert.equal(v.length,3);return v}
   const apply=(c,v)=>f.repairCall(A,3,'repair-page-apply',c,v)
   const step=g=>f.continueFixed(A,3,g)
   const accept=async(r,n,remaining,g)=>{assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);assert.equal(r.complete,remaining===0);assert.deepEqual(proof().manifest.value.anchor,g.anchor);fixedPages++;fixedRows+=n}
   if(id==='not-partial'){
     const p=await state(0,0,false),s=await f.repairStatus(A,3),fake={manifestHash:s.manifestHash,anchor:s.tip}
     reject(await step(fake));await stable(p)
     await advance(2);assert.equal((await f.repairPage(A,3)).remaining,0)
     const complete=await state(1,1,false),v=await f.repairStatus(A,3);reject(await step({manifestHash:v.manifestHash,anchor:v.anchor}));await stable(complete)
   }else if(id==='fixed-three-pages'){
     const first=await startPartial(65),g=first
     await accept(await step(g),32,1,g);await state(2,2,false)
     const mid=await goal();assert.deepEqual(mid.anchor,g.anchor);assert.notEqual(mid.manifestHash,g.manifestHash)
     const before=await state(2,2,false);reject(await step(g));await stable(before)
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3)
     await accept(await step(mid),1,0,mid);await state(3,3,false)
     assert.equal((await f.repairStatus(A,3)).status,'eligible')
     const final=await state(3,3,false);reject(await step(mid));await stable(final)
     // Startup validates fixed signed predecessor binding across all pages.
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await state(3,3,false)
   }else if(id==='extended-goal-matched'){
     const g=await startPartial(35),c=await begin(g)
     await advance(1);const v=await votes(c);assert.ok(v.every(x=>x.value.tip.count===g.anchor.count+1))
     const before=await state(1,1,false);reject(await apply(c,v));await stable(before)
     // Even a valid target-signed successor with three genuine extended
     // votes cannot make the independent Witness accept this fixed goal.
     const forged=f.testSignRepairSuccessor(A,3,c,v,v[0].value.tip)
     assert.equal((await f.repairWitnessManual(A,3,'prepare',forged.manifest,forged.record))?.status,'refused');witnessRefusals++;await stable(before)
     // V45 generic continuation intentionally allows anchor extension.
     const generic=await f.repairPage(A,3);assert.equal(generic?.status,'repaired');assert.equal(generic.appended,4);assert.equal(proof().manifest.value.anchor.count,g.anchor.count+1);genericExtended++
     const after=await state(2,2,false);reject(await step(g));await stable(after)
   }else if(id==='wrong-goal-and-binding'){
     const g=await startPartial(35),before=await state(1,1,false)
     for(const wrong of [{...g,manifestHash:digest('wrong')},{...g,anchor:{...g.anchor,root:digest('fork')}},{...g,anchor:{...g.anchor,count:g.anchor.count+1}}])reject(await step(wrong))
     reject(await f.continueFixed(A,2,g));reject(await f.continueFixed(B,3,g));await stable(before)
     await accept(await step(g),3,0,g);await state(2,2,false)
   }else if(id==='stale-challenge-restart'){
     const g=await startPartial(35),c=await begin(g),v=await votes(c),before=await state(1,1,false)
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);reject(await apply(c,v));await stable(before)
     // An exact fixed challenge is consumed even if prepare is not persisted.
     const fresh=await begin(g),fv=await votes(fresh);await f.repairWitnessFault(A,3,'prepare','drop-before');reject(await apply(fresh,fv));await stable(before)
     reject(await apply(fresh,fv));await stable(before)
     await accept(await step(g),3,0,g);await state(2,2,false)
   }else if(id==='lost-prepare-exact-job'){
     const g=await startPartial(35),c=await begin(g),v=await votes(c)
     await f.repairWitnessFault(A,3,'prepare','drop-after');reject(await apply(c,v));const pending=await state(1,1,true)
     reject(await step(g));reject(await apply(c,v));await stable(pending)
     const ticket=await f.recoveryTicket(A,3);assert.equal(ticket.value.predecessor,g.manifestHash)
     const call=(op,...args)=>f.destinations.get(A).call(op,...args)
     const job=await call('enqueueRepairJob',3);assert.equal(job.status,'enqueued')
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3)
     // Lose two requests then the confirmed reply; V45 must never reapply.
     for(let i=0;i<3;i++){
       await f.replicaFault(A,3,'repair-page-recover-exact',i<2?'drop-before':'drop-after')
       const r=await call('runRepairJobOnce',job.id,'worker'),a=await call('recoveryJobAudit',job.id)
       assert.equal(r.status,i<2?'retry':'budget-unknown');assert.equal(a.claims,i+1)
       if(i<2)await call('advanceRecoveryClock',r.nextAt-a.now)
     }
     // Manual peer chain is not a retained Destination head, so group
     // readiness must not be reported even though exact page is confirmed.
     const final=await state(2,2,false);assert.deepEqual(final.p.manifest.value.anchor,g.anchor);assert.equal(digest(final.p.manifest),ticket.value.successor)
     const o=await call('reconcileRepairJobOnce',job.id,'observer');assert.equal(o.status,'retry');const a=await call('recoveryReconcileAudit',job.id);assert.equal(a.evidence,null)
     await call('advanceRecoveryClock',o.nextAt-a.now);assert.equal((await call('reconcileRepairJobOnce',job.id,'observer')).status,'reconcile-unknown');await stable(final);recovered++
   }else if(id==='local-successor-unconfirmed'){
     const g=await startPartial(35)
     await f.repairWitnessFault(A,3,'advance','drop-before');reject(await step(g));const pending=await state(2,1,true)
     const s=await f.repairStatus(A,3);assert.equal(s.status,'unconfirmed');reject(await step(g));reject(await step({manifestHash:digest(pending.p.manifest),anchor:g.anchor}));await stable(pending)
     assert.equal((await f.recoverRepair(A,3)).status,'settled');await state(2,2,false);recovered++
   }else if(id==='old-snapshot'){
     const g=await startPartial(35);f.backupGuard(A,3,'partial')
     await accept(await step(g),3,0,g);await state(2,2,false);f.backupGuard(A,3,'completed')
     await f.restoreGuard(A,3,'partial');const old=await state(1,2,false);reject(await step(g));await stable(old)
     await f.restoreGuard(A,3,'completed');await state(2,2,false);assert.equal((await f.repairStatus(A,3)).status,'eligible')
   }else if(id==='witness-wrong-predecessor'){
     const g=await startPartial(35),c=await begin(g),before=await state(1,1,false)
     const bad=f.testSignFixedChallenge(A,3,{...c.value,fixedManifest:digest('different predecessor')}),v=await votes(bad)
     const forged=f.testSignRepairSuccessor(A,3,bad,v,g.anchor)
     assert.equal((await f.repairWitnessManual(A,3,'prepare',forged.manifest,forged.record))?.status,'refused');witnessRefusals++;await stable(before)
     reject(await apply(bad,v));await stable(before);await accept(await step(g),3,0,g);await state(2,2,false)
   }else if(id==='real-multi-epoch-delivery'){
     const {gross,net}=freezeGroupPlan();f.backupGuard(A,3,'old')
     let x
     for(let i=0;i<17;i++){
       if(i){const source=i%2?net:gross;await f.activate(await f.prepare({...source,version:'fixed-'+i,snapshotId:'fixed-snapshot-'+i,cache:null}));await f.commit(await f.makeRequest())}
       x=await f.claim(A);await f.effect(A,'dispatch',x.message,'applied')
     }
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,17)
     await f.restoreGuard(A,3,'old')
     const r=await f.repairPage(A,3);assert.equal(r.appended,32);assert.equal(r.remaining,1)
     const g=await goal();await f.kill(f.replicas.get(A)[2]);await f.read('blocked');blockedReads++
     reject(await step(g));await f.restartReplica(A,2)
     await accept(await step(g),1,0,g);await state(2,2,false)
     assert.equal((await f.destinationRepairReadiness(A,3)).status,'ready')
     await f.kill(f.replicas.get(A)[2]);await f.read('verified');verifiedReads++
     await f.restartReplica(A,2);await f.effect(A,'dispatch',x.message,'idempotent');assert.equal((await f.destinationAudit(A)).applications,17)
   }
   rows.push({id,fixedPages,fixedRows,blocked,genericExtended,witnessRefusals,unchanged,recovered,applications,verifiedReads,blockedReads,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,...Object.fromEntries(['fixedPages','fixedRows','blocked','genericExtended','witnessRefusals','unchanged','recovered','applications','verifiedReads','blockedReads','hardCrashes','restores'].map(k=>[k,count(k)]))}
assert.equal(summary.passed,10);assert.equal(summary.genericExtended,1);assert.equal(summary.witnessRefusals,2);assert.equal(summary.applications,17);assert.equal(summary.verifiedReads,1);assert.equal(summary.recovered,2)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-fixed-page-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard fixed page: '+JSON.stringify(summary)+'; no model')
