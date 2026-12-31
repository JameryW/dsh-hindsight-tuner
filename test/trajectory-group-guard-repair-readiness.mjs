import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['healthy-no-repair','settled-lagging','settled-partial','pending-transition','peers-pending','peers-diverged','prepared-intent','durable-successor-unfinalized','finalized-old-restore','guard-replay-corrupt','witness-replay-corrupt','foreign-target','peer-partition','real-delivery','destination-diverged','legacy-mode']
const plan={schema:'dsh-hindsight-tuner/guard-repair-readiness-plan@1',cases,scope:'read-only fresh witness confirmation and signed target plus three peer tips; actual HTTP/SQLite processes; diagnostic not authority; no model'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,id!=='legacy-mode')
 let aligned=0,blocked=0,settledFalsePositive=0,readOnlyChecks=0,invalidResponses=0,applications=0,destinationBlocked=0,destinationReady=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const status=(i=3)=>f.repairStatus(A,i),readiness=()=>f.repairReadiness(A,3)
   const expect=async expected=>{
     const r=await readiness();assert.equal(r.status,expected)
     if(expected==='aligned'){assert.equal(r.observations,4);assert.ok(r.tip);aligned++}
     else{assert.deepEqual(Object.keys(r),['status']);blocked++}
     return r
   }
   const inspect=(i=3)=>f.guardManual(A,i,'inspect')
   const advance=async(n,indices=[0,1,2])=>{
     let h=(await f.replicaAudit(A))[indices[0]].head
     for(let j=0;j<n;j++){
       const next=digest({j,h})
       for(const [op,want] of [['reserve','reserved'],['finish','finished']]){
         const rs=await Promise.all(indices.map(i=>f.guardManual(A,i,op,h,next)));rs.forEach(r=>assert.equal(r?.status,want))
       }
       h=next
     }
     return h
   }
   const prepareLost=async(kind='prepare')=>{await f.repairWitnessFault(A,3,kind,kind==='prepare'?'drop-after':'drop-before');assert.equal(await f.repairPage(A,3),null)}
   const proof=()=>f.certificateProof(A,3)
   const snapshot=async()=>({local:proof(),remote:await f.repairWitnessAudit(A,3),journal:(await f.replicaAudit(A))[3]})
   const readOnly=async expected=>{const before=await snapshot();await expect(expected);assert.deepEqual(await snapshot(),before);readOnlyChecks++}
   const dest=async expected=>{const r=await f.destinationRepairReadiness(A,3);assert.equal(r.status,expected);if(expected==='ready'){assert.equal(r.tip.head,(await f.destinationAudit(A)).guardHead);destinationReady++}else{assert.deepEqual(Object.keys(r),['status']);destinationBlocked++}}
   const recover=()=>f.recoverRepair(A,3)
   const settleBlocked=async expected=>{assert.equal((await recover())?.status,'settled');await readOnly(expected);settledFalsePositive++}
   const malformed=async()=>{assert.equal(await status(),null);invalidResponses++}
   if(id==='healthy-no-repair'){
     assert.equal((await recover())?.status,'settled');await readOnly('aligned');assert.equal((await status()).status,'eligible');await dest('ready')
   }else if(id==='settled-lagging'){
     const h=await advance(1)
     await settleBlocked('target-diverged');assert.equal((await inspect()).status,'current');assert.equal((await status()).status,'eligible')
     assert.equal((await f.repairPage(A,3)).status,'repaired');assert.equal((await expect('aligned')).tip.head,h)
   }else if(id==='settled-partial'){
     const h=await advance(35);await prepareLost();assert.equal((await recover()).remaining,3)
     await settleBlocked('target-partial');const s=await status();assert.equal(s.status,'partial');assert.equal(s.tip.count+3,s.anchor.count);assert.equal((await inspect()).status,'refused')
     assert.equal((await f.repairPage(A,3)).remaining,0);assert.equal((await expect('aligned')).tip.head,h)
   }else if(id==='pending-transition'){
     const h=(await inspect()).head,next=digest('pending-target')
     assert.equal((await f.guardManual(A,3,'reserve',h,next)).status,'reserved')
     await settleBlocked('target-pending');assert.equal((await status()).pending,true)
   }else if(id==='peers-pending'){
     const h=(await inspect(0)).head;assert.equal((await f.guardManual(A,0,'reserve',h,digest('pending-peer'))).status,'reserved')
     await settleBlocked('peers-unready')
   }else if(id==='peers-diverged'){
     await advance(1,[0,1,3]);await settleBlocked('peers-diverged')
   }else if(id==='prepared-intent'){
     await prepareLost();await readOnly('target-unconfirmed')
     const s=await status();assert.equal(s.status,'unconfirmed');for(const k of ['tip','anchor','pending','manifestHash'])assert.equal(s[k],null)
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await readOnly('target-unconfirmed')
     assert.equal((await recover()).status,'repaired');await expect('aligned')
   }else if(id==='durable-successor-unfinalized'){
     await prepareLost('advance');const before=await snapshot();assert.equal(before.local.manifest.value.count,1);assert.equal(before.remote.count,0);assert.ok(before.remote.prepared)
     await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await readOnly('target-unconfirmed')
     assert.equal((await recover()).status,'settled');await readOnly('aligned');assert.equal((await snapshot()).remote.count,1)
   }else if(id==='finalized-old-restore'){
     f.backupGuard(A,3,'old');await prepareLost();assert.equal((await recover()).status,'repaired');f.backupGuard(A,3,'good')
     await f.kill(f.replicas.get(A)[3]);await f.restoreGuard(A,3,'old');await readOnly('target-unconfirmed');assert.equal(await recover(),null)
     await f.restoreGuard(A,3,'good');await readOnly('aligned')
   }else if(id==='guard-replay-corrupt'){
     await expect('aligned');assert.equal((await status()).status,'eligible')
     await f.replicaFault(A,3,'repair-page-status','replay');await malformed()
     await f.replicaFault(A,3,'repair-page-status','corrupt');await malformed()
     await f.replicaFault(A,3,'repair-page-status','drop-after');await malformed()
     await expect('aligned')
   }else if(id==='witness-replay-corrupt'){
     await expect('aligned')
     for(const kind of ['replay','corrupt','drop-before','drop-after']){
       await f.repairWitnessFault(A,3,'confirm',kind)
       // Only the status request for the chosen target consumes the fault.
       assert.equal((await status())?.status,'unconfirmed');invalidResponses++
     }
     await readOnly('aligned')
   }else if(id==='foreign-target'){
     assert.equal(await f.repairStatus(A,3,f.replicas.get(A)[2].url),null);invalidResponses++
     assert.equal(await f.repairStatus(A,3,f.replicas.get(B)[3].url),null);invalidResponses++
     // The current guard must not return the generic repair-response domain.
     assert.equal(await f.repairCall(A,3,'repair-page-status'),null);invalidResponses++
     assert.equal(await f.repairStatusWrongGroup(A,3),null);invalidResponses++
     assert.deepEqual(await f.repairReadinessDuplicate(A,3),{status:'invalid'});invalidResponses++
     await readOnly('aligned')
   }else if(id==='peer-partition'){
     await f.kill(f.replicas.get(A)[2]);await settleBlocked('peers-unready')
     await f.restartReplica(A,2);await expect('aligned')
     await f.kill(f.repairWitnesses.get(A));await expect('target-unconfirmed')
     await f.restartRepairWitness(A);await expect('aligned')
   }else if(id==='real-delivery'){
     const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old')
     // The prior target manifest is unchanged after ordinary mutations:
     // settled and eligible alone miss the lagging target.
     await settleBlocked('target-diverged')
     await prepareLost();await readOnly('target-unconfirmed');assert.equal((await recover()).status,'repaired');await expect('aligned');await dest('ready')
     await f.read('verified');await f.effect(A,'dispatch',x.message,'idempotent')
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,1)
   }else if(id==='destination-diverged'){
     // Deliberate out-of-quorum fault boundary. Ordinary transitions do
     // not advance the repair manifest, so all old Guard tips may agree.
     const x=await f.claim(A)
     for(let i=0;i<4;i++)f.backupGuard(A,i,'old')
     await f.effect(A,'dispatch',x.message,'applied');await dest('ready')
     for(let i=0;i<4;i++)f.backupGuard(A,i,'good')
     for(let i=0;i<4;i++)await f.restoreGuard(A,i,'old')
     await expect('aligned');await dest('destination-diverged')
     await f.read('blocked');assert.equal((await f.destinationAudit(A)).applications,1)
     for(let i=0;i<4;i++)await f.restoreGuard(A,i,'good')
     await dest('ready');await f.read('verified')
   }else if(id==='legacy-mode'){
     await malformed();await expect('target-unconfirmed');assert.equal(await recover(),null)
   }
   rows.push({id,aligned,blocked,settledFalsePositive,readOnlyChecks,invalidResponses,applications,destinationBlocked,destinationReady,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,...Object.fromEntries(['aligned','blocked','settledFalsePositive','readOnlyChecks','invalidResponses','applications','destinationBlocked','destinationReady','hardCrashes','restores'].map(k=>[k,count(k)]))}
assert.equal(summary.passed,16);assert.equal(summary.settledFalsePositive,7);assert.equal(summary.applications,1);assert.equal(summary.destinationBlocked,1);assert.equal(summary.destinationReady,4)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-repair-readiness-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair readiness: '+JSON.stringify(summary)+'; diagnostic only; no model')
