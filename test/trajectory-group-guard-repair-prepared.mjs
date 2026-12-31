import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1'
const cases=['prepare-drop-before','prepare-lost-reply','kill-before-prepare','kill-after-prepare','local-abort-exact-resume','local-rollback-before-finalize','finalize-lost-ack','finalized-old-refused','partial-page-resume','different-certificate-refused','unprepared-successor-refused','bad-prepare-reply','protocol-downgrade','legacy-control','coherent-rollback-limit','real-delivery-recovery']
const plan={schema:'dsh-hindsight-tuner/guard-repair-prepared-plan@1',cases,scope:'V41 exact page pre-admission, durable witness intent before local mutation, actual SQLite HTTP process deaths/restores, matched V40 rollback control; no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+10000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('fault hold timeout')}
for(const id of cases){
 const prepared=id!=='legacy-control',f=await effectFixture(true,true,true,true,true,prepared)
 let checks=0,refusals=0,recovered=0,oldBlocked=0,oldAccepted=0,exactResume=0,actualEffects=0,blockedReads=0,verifiedReads=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const local=()=>f.certificateProof(A,3),w=()=>f.repairWitnessAudit(A,3)
  const state=async(l,r,pending)=>{const p=local(),a=await w();assert.equal(p.manifest.value.count,l);assert.equal(a.count,r);if(l===r)assert.equal(p.manifest.value.root,a.root);if(prepared)assert.equal(Boolean(a.prepared),pending);checks++;return {local:p,remote:a}}
  const inspect=()=>f.guardManual(A,3,'inspect')
  const reject=r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refusals++}
  const refuseOld=async()=>{await reject(await inspect());await reject(await f.repairCall(A,3,'repair-page-challenge'));const head=(await f.replicaAudit(A))[3].head;await reject(await f.guardManual(A,3,'reserve',head,digest('blocked')));await reject(await f.guardManual(A,3,'finish',head,digest('blocked')));const c=(await f.repairCall(A,2,'repair-page-challenge')).challenge;await reject(await f.repairCall(A,3,'repair-page-vote',c));oldBlocked++}
  const challenge=async()=>{const r=await f.repairCall(A,3,'repair-page-challenge');assert.equal(r?.status,'challenged');const c=r.challenge,v=await f.repairPageCollect(A,3,c);assert.equal(v.length,3);return {c,v}}
  const apply=({c,v})=>f.repairCall(A,3,'repair-page-apply',c,v)
  const accepted=async(c,n=0,remaining=0)=>{const r=await apply(c);assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);checks++}
  const stop=()=>f.kill(f.replicas.get(A)[3])
  const restart=()=>f.restartReplica(A,3)
  const confirm=async()=>{assert.equal((await inspect())?.status,'current');checks++}
  const advance=async n=>{let h=(await f.replicaAudit(A))[0].head;for(let j=0;j<n;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const rs=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));rs.forEach(r=>assert.equal(r?.status,status))}h=next}return h}
  await state(0,0,false)
  if(id==='prepare-drop-before'){
    const c=await challenge();await f.repairWitnessFault(A,3,'prepare','drop-before');reject(await apply(c));await state(0,0,false);await confirm()
    await accepted(c);await state(1,1,false)
  }else if(id==='prepare-lost-reply'||id==='kill-after-prepare'){
    const c=await challenge(),rw=f.repairWitnesses.get(A)
    if(id==='prepare-lost-reply'){await f.repairWitnessFault(A,3,'prepare','drop-after');reject(await apply(c))}
    else{await f.repairWitnessFault(A,3,'prepare','hold-after');const running=apply(c);await until(()=>rw.held.includes('repair-witness-after'));await state(0,0,true);await stop();reject(await running);await f.kill(rw);await f.restartRepairWitness(A)}
    await state(0,0,true);await refuseOld();if(id==='prepare-lost-reply'){await stop();await restart()}
    await accepted(c);await state(1,1,false);await confirm();exactResume++;recovered++
  }else if(id==='kill-before-prepare'){
    const c=await challenge(),rw=f.repairWitnesses.get(A);await f.repairWitnessFault(A,3,'prepare','hold-before')
    const running=apply(c);await until(()=>rw.held.includes('repair-witness-before'));await state(0,0,false);await stop();reject(await running);await restart()
    await confirm();reject(await apply(c));await accepted(await challenge());await state(1,1,false)
  }else if(id==='local-abort-exact-resume'){
    await advance(2);const c=await challenge();f.repairAnchorAbort(A,3,true);reject(await apply(c));await state(0,0,true);await refuseOld()
    f.repairAnchorAbort(A,3,false);await stop();await restart();await accepted(c,2);await state(1,1,false);exactResume++;recovered++
  }else if(id==='local-rollback-before-finalize'||id==='legacy-control'){
    f.backupGuard(A,3,'old');const c=await challenge()
    await f.repairWitnessFault(A,3,'advance','drop-before');reject(await apply(c));const before=await state(1,0,prepared)
    await stop();await f.restoreGuard(A,3,'old');await state(0,0,prepared)
    if(prepared){await refuseOld();await accepted(c);const after=await state(1,1,false);assert.deepEqual(after.local,before.local);await confirm();exactResume++;recovered++}
    else{await confirm();oldAccepted++;reject(await apply(c));await accepted(await challenge());await state(1,1,false)}
  }else if(id==='finalize-lost-ack'){
    const c=await challenge();await f.repairWitnessFault(A,3,'advance','drop-after');reject(await apply(c));await state(1,1,false)
    await stop();await restart();await confirm();reject(await apply(c));await state(1,1,false);recovered++
    const next=await challenge();await f.repairWitnessFault(A,3,'advance','drop-before');reject(await apply(next));await state(2,1,true)
    await stop();await restart();await confirm();await state(2,2,false);reject(await apply(next));recovered++
  }else if(id==='finalized-old-refused'){
    f.backupGuard(A,3,'old');const c=await challenge();await accepted(c);await state(1,1,false);f.backupGuard(A,3,'good')
    await stop();await f.restoreGuard(A,3,'old');await refuseOld();reject(await apply(c));await state(0,1,false)
    await f.restoreGuard(A,3,'good');await confirm();await state(1,1,false)
  }else if(id==='partial-page-resume'){
    const head=await advance(35),c=await challenge();await f.repairWitnessFault(A,3,'prepare','drop-after');reject(await apply(c));await state(0,0,true);await stop();await restart()
    await accepted(c,32,3);await state(1,1,false);reject(await inspect());await accepted(await challenge(),3);await state(2,2,false);assert.equal((await inspect()).head,head);exactResume++;recovered++
  }else if(id==='different-certificate-refused'){
    const one=await challenge(),two=await challenge();await f.repairWitnessFault(A,3,'prepare','drop-after');reject(await apply(two));await state(0,0,true);await stop();await restart()
    reject(await apply(one));let bad=structuredClone(two);bad.v[0].signature='0'.repeat(128);reject(await apply(bad));await refuseOld();await accepted(two);await state(1,1,false);exactResume++
  }else if(id==='unprepared-successor-refused'){
    f.backupRepairWitness(A,'old');await accepted(await challenge());const p=(await state(1,1,false)).local;f.backupRepairWitness(A,'good')
    await f.restartRepairWitness(A,'old');await state(1,0,false);reject(await inspect())
    for(const op of ['resume','advance']){assert.equal((await f.repairWitnessManual(A,3,op,p.manifest,p.record))?.status,'refused');refusals++}
    await f.restartRepairWitness(A,'good');await confirm();await state(1,1,false)
  }else if(id==='bad-prepare-reply'){
    const c=await challenge();await f.repairWitnessFault(A,3,'prepare','corrupt');reject(await apply(c));await state(0,0,true);await refuseOld()
    await f.repairWitnessFault(A,3,'resume','replay');reject(await apply(c));await state(0,0,true);await accepted(c);await state(1,1,false);exactResume++
  }else if(id==='protocol-downgrade'){
    const pin=f.certificateDb(A,3,d=>JSON.parse(d.prepare('SELECT pin FROM guard_repair_witness_config').get().pin))
    assert.match(f.repairWitnessOpenError(A,3,{pin,url:f.repairWitnesses.get(A).url}),/repair witness pin mismatch/);refusals++
    await confirm();await accepted(await challenge());await state(1,1,false)
  }else if(id==='coherent-rollback-limit'){
    f.backupGuard(A,3,'old');f.backupRepairWitness(A,'old');await accepted(await challenge());await state(1,1,false)
    await stop();await f.restoreGuard(A,3,'old');await refuseOld();await f.restartRepairWitness(A,'old');await state(0,0,false);await confirm();oldAccepted++
  }else if(id==='real-delivery-recovery'){
    const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old');const c=await challenge()
    await f.repairWitnessFault(A,3,'advance','drop-before');reject(await apply(c));await state(1,0,true);await stop();await f.restoreGuard(A,3,'old');await refuseOld()
    await f.kill(f.replicas.get(A)[2]);await f.read('blocked');blockedReads++;await accepted(c,1);await state(1,1,false);await f.read('verified');verifiedReads++
    await f.restartReplica(A,2);await f.effect(A,'dispatch',x.message,'idempotent');actualEffects=(await f.destinationAudit(A)).applications;assert.equal(actualEffects,1);exactResume++;recovered++
  }
  rows.push({id,checks,refusals,recovered,oldBlocked,oldAccepted,exactResume,actualEffects,blockedReads,verifiedReads,hardCrashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,...Object.fromEntries(['checks','refusals','recovered','oldBlocked','oldAccepted','exactResume','actualEffects','blockedReads','verifiedReads','hardCrashes','restores'].map(k=>[k,count(k)]))}
assert.equal(summary.passed,16);assert.equal(summary.oldAccepted,2);assert.equal(summary.actualEffects,1);assert.equal(summary.blockedReads,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-repair-prepared-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair prepared: '+JSON.stringify(summary)+'; no model')
