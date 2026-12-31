import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1'
const cases=['lost-prepare-reply','local-rollback-before-finalize','no-pending','retrieve-corrupt-replay','resume-refused','different-live-prestate','finalized-old-refused','local-successor-settled','concurrent-recovery','foreign-target-denied','partial-page-recovery','real-delivery-recovery','witness-partition','local-atomic-abort','legacy-mode-refused']
const plan={schema:'dsh-hindsight-tuner/guard-repair-recovered-plan@1',cases,scope:'prepared witness exact predecessor retrieval; no caller-held challenge/votes on recovery, actual HTTP/SQLite process deaths and backup restore, no model'}
const rows=[]
for(const id of cases){
 const prepared=id!=='legacy-mode-refused',f=await effectFixture(true,true,true,true,true,prepared)
 let checks=0,refusals=0,retrieved=0,recovered=0,settled=0,prestateBlocked=0,foreignDenied=0,applications=0,blockedReads=0,verifiedReads=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const local=(i=3,m=A)=>f.certificateProof(m,i),w=(i=3,m=A)=>f.repairWitnessAudit(m,i)
   const state=async(l,r,pending)=>{const p=local(),a=await w();assert.equal(p.manifest.value.count,l);assert.equal(a.count,r);if(l===r)assert.equal(p.manifest.value.root,a.root);if(prepared)assert.equal(Boolean(a.prepared),pending);checks++;return {local:p,remote:a}}
   const recover=()=>f.recoverRepair(A,3),inspect=()=>f.guardManual(A,3,'inspect')
   const reject=r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refusals++}
   const accept=async(n=0,remaining=0)=>{const r=await recover();assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);assert.ok(!Object.hasOwn(r,'proof')&&!Object.hasOwn(r,'record')&&!Object.hasOwn(r,'certificate'));recovered++;return r}
   const settle=async()=>{const r=await recover();assert.equal(r?.status,'settled');assert.ok(!Object.hasOwn(r,'head')&&!Object.hasOwn(r,'proof'));settled++}
   const stop=()=>f.kill(f.replicas.get(A)[3]),restart=()=>f.restartReplica(A,3)
   const prepareLost=async()=>{await f.repairWitnessFault(A,3,'prepare','drop-after');reject(await f.repairPage(A,3));await state(0,0,true)}
   const expectProof=async()=>{const p=await f.retrieveRepairIntent(A,3,local().manifest);assert.ok(p);assert.equal(p.manifest.value.root,(await w()).prepared);retrieved++;return p}
   const advance=async(n,indices=[0,1,2])=>{let h=(await f.replicaAudit(A))[indices[0]].head;for(let j=0;j<n;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const rs=await Promise.all(indices.map(i=>f.guardManual(A,i,op,h,next)));rs.forEach(r=>assert.equal(r?.status,status))}h=next}return h}
   await state(0,0,false)
   if(id==='lost-prepare-reply'){
     await prepareLost();const proof=await expectProof();await stop();await f.kill(f.repairWitnesses.get(A));await f.restartRepairWitness(A)
     reject(await inspect());await accept();const after=await state(1,1,false);assert.deepEqual(after.local,proof);await settle();await state(1,1,false)
   }else if(id==='local-rollback-before-finalize'){
     f.backupGuard(A,3,'old');await f.repairWitnessFault(A,3,'advance','drop-before');reject(await f.repairPage(A,3));const before=await state(1,0,true)
     await stop();await f.restoreGuard(A,3,'old');await state(0,0,true);reject(await inspect());await accept();const after=await state(1,1,false);assert.deepEqual(before.local,after.local)
   }else if(id==='no-pending'){
     await f.repairWitnessFault(A,3,'prepare','drop-before');reject(await f.repairPage(A,3));await state(0,0,false);assert.equal(await f.retrieveRepairIntent(A,3,local().manifest),null)
     await stop();await restart();await settle();await state(0,0,false)
   }else if(id==='retrieve-corrupt-replay'){
     await prepareLost();await expectProof();await f.repairWitnessFault(A,3,'retrieve','replay');assert.equal(await f.retrieveRepairIntent(A,3,local().manifest),null);refusals++
     await f.repairWitnessFault(A,3,'retrieve','replay');reject(await recover());await state(0,0,true)
     await f.repairWitnessFault(A,3,'retrieve','corrupt');reject(await recover());await state(0,0,true);await accept();await state(1,1,false)
   }else if(id==='resume-refused'){
     await prepareLost();await f.repairWitnessFault(A,3,'resume','drop-before');reject(await recover());await state(0,0,true)
     await f.repairWitnessFault(A,3,'resume','drop-after');reject(await recover());await state(0,0,true);await accept();await state(1,1,false)
   }else if(id==='different-live-prestate'){
     // Same manifest even after ordinary transitions, but different prefix.
     f.backupGuard(A,3,'old');await advance(1,[0,1,2,3]);f.backupGuard(A,3,'matching');await prepareLost()
     const p=await expectProof();await stop();await f.restoreGuard(A,3,'old');assert.equal((await expectProof()).manifest.value.root,p.manifest.value.root)
     reject(await recover());prestateBlocked++;await state(0,0,true);reject(await inspect())
     await f.restoreGuard(A,3,'matching');await accept();await state(1,1,false)
   }else if(id==='finalized-old-refused'){
     f.backupGuard(A,3,'old');await prepareLost();await accept();await state(1,1,false);f.backupGuard(A,3,'good')
     await stop();await f.restoreGuard(A,3,'old');reject(await recover());reject(await inspect());await state(0,1,false)
     await f.restoreGuard(A,3,'good');await settle();await state(1,1,false)
   }else if(id==='local-successor-settled'){
     await f.repairWitnessFault(A,3,'advance','drop-before');reject(await f.repairPage(A,3));await state(1,0,true)
     await stop();await restart();await settle();await state(1,1,false);await settle();await state(1,1,false)
   }else if(id==='concurrent-recovery'){
     await prepareLost();const rs=await Promise.all([recover(),recover()]);assert.equal(rs.filter(r=>r?.status==='repaired').length,1);assert.equal(rs.filter(r=>r?.status==='settled').length,1);recovered++;settled++;await state(1,1,false)
   }else if(id==='foreign-target-denied'){
     await prepareLost();const target=local().manifest,other=local(2).manifest,foreign=local(3,B).manifest,targetPin=f.certificateDb(A,3,d=>JSON.parse(d.prepare('SELECT guard_pin FROM guard_state').get().guard_pin))
     for(const r of [await f.retrieveRepairIntent(A,2,target),await f.retrieveRepairIntent(A,3,other),await f.retrieveRepairIntent(A,3,foreign),await f.retrieveRepairIntent(B,3,target),await f.retrieveRepairIntent(A,2,target,targetPin)]){assert.equal(r,null);foreignDenied++}
     await expectProof();await accept();await state(1,1,false);assert.equal(await f.retrieveRepairIntent(A,3,target),null);foreignDenied++
   }else if(id==='partial-page-recovery'){
     const head=await advance(35);await prepareLost();await stop();await restart();await accept(32,3);await state(1,1,false);reject(await inspect())
     await settle();reject(await inspect());const r=await f.repairPage(A,3);assert.equal(r?.status,'repaired');assert.equal(r.appended,3);await state(2,2,false);assert.equal((await inspect()).head,head)
   }else if(id==='real-delivery-recovery'){
     const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old')
     await prepareLost();await stop();await f.restoreGuard(A,3,'old');await f.kill(f.replicas.get(A)[2]);await f.read('blocked');blockedReads++
     await accept(1);await state(1,1,false);await f.read('verified');verifiedReads++;await f.restartReplica(A,2);await f.effect(A,'dispatch',x.message,'idempotent')
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,1)
   }else if(id==='witness-partition'){
     await prepareLost();await f.kill(f.repairWitnesses.get(A));reject(await recover());reject(await inspect());assert.equal(local().manifest.value.count,0)
     await f.restartRepairWitness(A);await accept();await state(1,1,false)
   }else if(id==='local-atomic-abort'){
     await advance(2);await prepareLost();f.repairAnchorAbort(A,3,true);reject(await recover());await state(0,0,true)
     f.repairAnchorAbort(A,3,false);await stop();await restart();await accept(2);await state(1,1,false)
   }else if(id==='legacy-mode-refused'){
     reject(await recover());await state(0,0,false);const r=await f.repairPage(A,3);assert.equal(r?.status,'repaired');await state(1,1,false);reject(await recover())
   }
   rows.push({id,checks,refusals,retrieved,recovered,settled,prestateBlocked,foreignDenied,applications,blockedReads,verifiedReads,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,...Object.fromEntries(['checks','refusals','retrieved','recovered','settled','prestateBlocked','foreignDenied','applications','blockedReads','verifiedReads','hardCrashes','restores'].map(k=>[k,count(k)]))}
assert.equal(summary.passed,15);assert.equal(summary.prestateBlocked,1);assert.equal(summary.foreignDenied,6);assert.equal(summary.applications,1);assert.equal(summary.blockedReads,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-repair-recovered-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair recovered: '+JSON.stringify(summary)+'; no model')
