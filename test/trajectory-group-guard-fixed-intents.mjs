import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['preview-and-reopen','death-before-prepare','death-after-prepare','unconfirmed-local-successor','lost-apply-reply','same-goal-other-intent','superseded-exact-successor','foreign-and-tampered','real-delivery']
const plan={schema:'dsh-hindsight-tuner/guard-fixed-intent-plan@1',cases,scope:'one exact previewed page and independent durable caller ledger, actual HTTP SQLite hard kills; no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let confirmed=0,unknown=0,claims=0,conflicts=0,rejected=0,unchanged=0,applications=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const proof=()=>f.certificateProof(A,3),remote=()=>f.repairWitnessAudit(A,3),state=async()=>({p:proof(),w:await remote()})
   const unchangedFrom=async before=>{assert.deepEqual(await state(),before);unchanged++}
   const advance=async n=>{let h=(await f.replicaAudit(A))[0].head;for(let j=0;j<n;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}}
   let message
   if(id==='real-delivery'){
     const {gross,net}=freezeGroupPlan();f.backupGuard(A,3,'old')
     for(let i=0;i<17;i++){
       if(i){await f.activate(await f.prepare({...i%2?net:gross,version:'intent-'+i,snapshotId:'intent-snapshot-'+i,cache:null}));await f.commit(await f.makeRequest())}
       message=await f.claim(A);await f.effect(A,'dispatch',message.message,'applied')
     }
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,17);await f.restoreGuard(A,3,'old')
   }else await advance(id==='superseded-exact-successor'?65:35)
   assert.equal((await f.repairPage(A,3)).appended,32)
   const status=await f.repairStatus(A,3);assert.equal(status.status,'partial')
   const g={manifestHash:status.manifestHash,anchor:status.anchor},before=await state()
   const intent=await f.previewFixed(A,3,g);assert.ok(intent);assert.equal(intent.ticket.value.predecessor,g.manifestHash)
   await unchangedFrom(before)
   let c=await f.fixedClient(A),job=await c.call('enqueue',intent);assert.equal(job.status,'enqueued')
   const run=()=>c.call('run',job.id),audit=()=>c.call('audit',job.id)
   const reopen=async()=>{await c.close();c=await f.fixedClient(A)}
   const exact=async(n)=>{const a=await audit();assert.equal(a.status,'page-confirmed');assert.equal(a.claims,n);assert.equal(digest(proof().manifest),intent.ticket.value.successor);assert.equal((await remote()).root,proof().manifest.value.root);assert.equal((await f.repairStatus(A,3)).manifestHash,intent.ticket.value.successor);confirmed++;claims+=n}
   const exhaust=async()=>{while((await audit()).status==='pending')await run();const a=await audit();assert.equal(a.status,'budget-unknown');assert.equal(a.claims,3);assert.equal((await run()).status,'budget-unknown');unknown++;claims+=3}
   if(id==='preview-and-reopen'||id==='real-delivery'){
     await reopen();assert.equal((await c.call('enqueue',intent)).status,'existing')
     assert.equal((await run()).status,'page-confirmed');await exact(1);const after=await state()
     assert.equal((await run()).status,'page-confirmed');await unchangedFrom(after)
     if(id==='real-delivery'){
       assert.equal((await f.destinationRepairReadiness(A,3)).status,'ready');await f.kill(f.replicas.get(A)[2]);await f.read('verified');await f.restartReplica(A,2)
       await f.effect(A,'dispatch',message.message,'idempotent');assert.equal((await f.destinationAudit(A)).applications,17)
     }
   }else if(id.startsWith('death-')){
     const after=id.includes('after'),w=f.repairWitnesses.get(A)
     await f.repairWitnessFault(A,3,'prepare',after?'hold-after':'hold-before')
     const r=run().then(()=>false,()=>true)
     await until(()=>w.held.includes('repair-witness-'+(after?'after':'before')))
     assert.equal((await audit()).claims,1)
     assert.equal(Boolean((await remote()).prepared),after)
     await f.kill(c);assert.ok(await r);await f.kill(f.replicas.get(A)[3]);await f.kill(w);await f.restartRepairWitness(A)
     c=await f.fixedClient(A);assert.equal((await audit()).claims,1)
     if(after){assert.equal((await run()).status,'page-confirmed');await exact(2)}
     else{await exhaust();await unchangedFrom(before)}
   }else if(id==='unconfirmed-local-successor'){
     await f.repairWitnessFault(A,3,'advance','drop-before')
     assert.equal((await run()).status,'pending');assert.equal(digest(proof().manifest),intent.ticket.value.successor);assert.equal((await f.repairStatus(A,3)).status,'unconfirmed')
     await f.kill(c);c=await f.fixedClient(A)
     assert.equal((await run()).status,'page-confirmed');await exact(2)
   }else if(id==='lost-apply-reply'){
     await f.replicaFault(A,3,'repair-page-apply-ticket','drop-after')
     // The apply reply is lost; exact read-only status still proves completion.
     assert.equal((await run()).status,'page-confirmed');await exact(1)
   }else if(id==='same-goal-other-intent'){
     const other=await f.previewFixed(A,3,g);assert.ok(other);assert.notEqual(other.ticket.value.successor,intent.ticket.value.successor)
     assert.equal((await c.call('enqueue',other)).status,'conflict');conflicts++
     assert.equal((await f.applyFixed(A,3,other)).status,'confirmed')
     const different=await state();await exhaust();await unchangedFrom(different);assert.notEqual(digest(proof().manifest),intent.ticket.value.successor)
   }else if(id==='superseded-exact-successor'){
     assert.equal((await f.applyFixed(A,3,intent)).status,'confirmed')
     const mid=await f.repairStatus(A,3);assert.equal(mid.status,'partial')
     assert.equal((await f.continueFixed(A,3,{manifestHash:mid.manifestHash,anchor:g.anchor})).remaining,0)
     const later=await state();await exhaust();await unchangedFrom(later)
   }else if(id==='foreign-and-tampered'){
     const foreign=await f.fixedClient(B,'foreign');assert.equal((await foreign.call('enqueue',intent)).status,'rejected');rejected++
     const tampered=structuredClone(intent);tampered.ticket.value.successor=digest('tampered')
     assert.equal((await c.call('enqueue',tampered)).status,'rejected');rejected++
     assert.equal(await f.applyFixed(A,3,tampered),null);rejected++
     await unchangedFrom(before)
     assert.equal((await run()).status,'page-confirmed');await exact(1)
   }
   rows.push({id,confirmed,unknown,claims,conflicts,rejected,unchanged,applications,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const summary={passed:rows.length,total:cases.length,...Object.fromEntries(['confirmed','unknown','claims','conflicts','rejected','unchanged','applications','hardCrashes','restores'].map(k=>[k,rows.reduce((n,r)=>n+r[k],0)]))}
assert.equal(summary.confirmed,6);assert.equal(summary.unknown,3);assert.equal(summary.applications,17)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-fixed-intent-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard fixed intents: '+JSON.stringify(summary)+'; no model')
