import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['two-pages-reopen','preview-death','prepare-before-death','prepare-after-death','settlement-lost','extended-goal-between-pages','competing-job','competing-successor','same-manifest-later-tip','budget-and-binding','real-delivery']
const plan={schema:'dsh-hindsight-tuner/guard-fixed-campaign-plan@1',cases,scope:'explicit bounded fixed-anchor campaign; actual HTTP/SQLite independent processes; no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let confirmations=0,unknown=0,pages=0,previews=0,claims=0,unchanged=0,conflicts=0,rejections=0,applications=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const proof=()=>f.certificateProof(A,3),remote=()=>f.repairWitnessAudit(A,3),state=async()=>({p:proof(),w:await remote()})
   const stable=async old=>{assert.deepEqual(await state(),old);unchanged++}
   const advance=async n=>{let h=(await f.replicaAudit(A))[0].head;for(let j=0;j<n;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}}
   let message
   if(id==='real-delivery'){
     const {gross,net}=freezeGroupPlan();f.backupGuard(A,3,'old')
     for(let i=0;i<17;i++){
       if(i){await f.activate(await f.prepare({...i%2?net:gross,version:'campaign-'+i,snapshotId:'campaign-snapshot-'+i,cache:null}));await f.commit(await f.makeRequest())}
       message=await f.claim(A);await f.effect(A,'dispatch',message.message,'applied')
     }
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,17);await f.restoreGuard(A,3,'old')
   }else await advance(['two-pages-reopen','extended-goal-between-pages','budget-and-binding'].includes(id)?65:35)
   assert.equal((await f.repairPage(A,3)).appended,32)
   const initial=await f.repairStatus(A,3),g={manifestHash:initial.manifestHash,anchor:initial.anchor},before=await state()
   const client=()=>f.fixedClient(A,'intent',id==='real-delivery'?undefined:{clock:'manual',leaseMs:10000})
   let c=await client()
   const enroll=(target=3,goal=g,limit=2)=>c.call('enrollCampaign',target,goal,limit)
   if(id==='budget-and-binding'){
     for(const limit of [0,1,9]){assert.equal((await enroll(3,g,limit)).status,'rejected');rejections++}
     for(const goal of [{...g,manifestHash:digest('wrong')},{...g,anchor:{...g.anchor,root:digest('wrong')}}]){assert.equal((await enroll(3,goal)).status,'rejected');rejections++}
     assert.equal((await enroll(2)).status,'rejected');rejections++
     const foreign=await f.fixedClient(B,'foreign');assert.equal((await foreign.call('enrollCampaign',3,g,2)).status,'rejected');rejections++
     // Simulate an older V47 ledger: remove only the new empty tables.
     await c.close();f.fixedClientDb('intent',db=>db.exec('DROP TABLE fixed_campaign_attempt; DROP TABLE fixed_campaign_scheduler; DROP TABLE fixed_campaign_clock; DROP TABLE fixed_campaign_page; DROP TABLE fixed_campaign'));c=await client()
   }
   const job=await enroll();assert.equal(job.status,'enrolled');await stable(before)
   const audit=()=>c.call('auditCampaign',job.id),run=async()=>{if(id!=='real-delivery')await c.call('advanceClock',11000);return c.call('runCampaign',job.id)}
   const reopen=async()=>{await c.close();c=await client()}
   const step=async status=>assert.equal((await run()).status,status)
   const preview=async()=>{const old=await state();await step('page-enrolled');await stable(old);assert.equal((await audit()).active,true)}
   const finish=async status=>{for(let n=0;n<10&&(await audit()).status==='pending';n++)await run();const a=await audit();assert.equal(a.status,status);return a}
   if(id==='two-pages-reopen'||id==='budget-and-binding'){
     assert.equal((await enroll()).status,'existing')
     assert.equal((await enroll(3,g,3)).status,'conflict');conflicts++
     await preview();await f.kill(c);c=await client()
     await step('pending');let mid=await audit();assert.equal(mid.pages,1);assert.equal(mid.expectedTip.count,initial.tip.count+32);assert.equal(mid.expectedManifest,digest(proof().manifest))
     assert.deepEqual(mid.anchor,g.anchor);await reopen()
     const current=await f.repairStatus(A,3)
     assert.equal((await enroll(3,{manifestHash:current.manifestHash,anchor:current.anchor})).status,'conflict');conflicts++
     await preview();await step('goal-confirmed')
   }else if(id==='preview-death'){
     const w=f.repairWitnesses.get(A);await f.repairWitnessFault(A,3,'confirm','hold-before')
     const r=run().then(()=>false,()=>true);await until(()=>w.held.includes('repair-witness-before'))
     assert.equal((await audit()).previewClaims,1)
     await f.kill(c);assert.ok(await r);await f.kill(f.replicas.get(A)[3]);await f.kill(w);await f.restartRepairWitness(A)
     c=await client();await stable(before);await preview();await step('goal-confirmed')
   }else if(id.startsWith('prepare-')||id==='settlement-lost'){
     await preview()
     const after=id!=='prepare-before-death',w=f.repairWitnesses.get(A),op=id==='settlement-lost'?'advance':'prepare'
     await f.repairWitnessFault(A,3,op,after?'hold-after':'hold-before')
     const r=run().then(()=>false,()=>true);await until(()=>w.held.includes('repair-witness-'+(after?'after':'before')))
     let a=await audit();assert.equal(a.pages,0);assert.equal(a.records[0].claims,1)
     if(id==='settlement-lost'){assert.equal(Boolean((await remote()).prepared),false);assert.notEqual(digest(proof().manifest),g.manifestHash)}
     else assert.equal(Boolean((await remote()).prepared),after)
     await f.kill(c);assert.ok(await r);await f.kill(f.replicas.get(A)[3]);await f.kill(w);await f.restartRepairWitness(A)
     c=await client();a=await audit();assert.equal(a.pages,0);assert.equal(a.records[0].claims,1)
     if(after)await step('goal-confirmed')
     else{await finish('budget-unknown');await stable(before)}
   }else if(id==='extended-goal-between-pages'){
     await preview();await step('pending');const mid=await audit();assert.equal(mid.pages,1)
     await advance(1);let old=await state();await step('pending');await step('budget-unknown');await stable(old)
     assert.equal((await audit()).expectedManifest,mid.expectedManifest)
     // A separately authorized generic repair can still extend; the sealed
     // campaign must not adopt the newer result or restart after budget.
     assert.equal((await f.repairPage(A,3)).remaining,0);old=await state();await step('budget-unknown');await stable(old)
   }else if(id==='competing-job'){
     const outside=await f.previewFixed(A,3,g);assert.ok(outside)
     const registered=await c.call('enqueue',outside);assert.equal(registered.status,'enqueued')
     await step('pending');await step('budget-unknown');await stable(before)
     assert.equal((await c.call('audit',registered.id)).claims,0)
   }else if(id==='competing-successor'){
     await preview()
     const alternate=await f.previewFixed(A,3,g);assert.ok(alternate)
     assert.equal((await f.applyFixed(A,3,alternate)).status,'confirmed')
     const other=await state();await finish('budget-unknown');await stable(other)
     assert.notEqual((await audit()).records[0].successor,digest(proof().manifest))
   }else if(id==='same-manifest-later-tip'){
     await preview()
     // Test-only retrieval of the exact retained ticket: an independent
     // caller applies the same page, then the Guard journal advances while
     // its last repair manifest is unchanged. The campaign cannot call
     // that later tip the exact page-end observation.
     const intent=f.fixedClientDb('intent',db=>JSON.parse(db.prepare('SELECT intent FROM fixed_intent').get().intent))
     assert.equal((await f.applyFixed(A,3,intent)).status,'confirmed')
     const tip=await f.repairStatus(A,3),next=digest('later-tip')
     assert.equal(tip.manifestHash,intent.ticket.value.successor)
     assert.equal((await f.guardManual(A,3,'reserve',tip.tip.head,next)).status,'reserved')
     assert.equal((await f.guardManual(A,3,'finish',tip.tip.head,next)).status,'finished')
     const later=await f.repairStatus(A,3)
     assert.equal(later.manifestHash,intent.ticket.value.successor);assert.notDeepEqual(later.tip,tip.tip)
     const old=await state();await finish('budget-unknown');await stable(old)
   }else if(id==='real-delivery'){
     await preview();await step('goal-confirmed');assert.equal((await f.destinationRepairReadiness(A,3)).status,'ready')
     await f.kill(f.replicas.get(A)[2]);await f.read('verified');await f.restartReplica(A,2)
     await f.effect(A,'dispatch',message.message,'idempotent');assert.equal((await f.destinationAudit(A)).applications,17)
   }
   const a=await audit();assert.deepEqual(a.anchor,g.anchor);assert.ok(a.previewClaims<=2*a.pageLimit);assert.ok(a.records.every(r=>r.claims<=3))
   pages=a.pages;previews=a.previewClaims;claims=a.records.reduce((n,r)=>n+r.claims,0)
   if(a.status==='goal-confirmed'){
     confirmations++;assert.deepEqual(a.expectedTip,g.anchor);assert.equal(a.expectedManifest,digest(proof().manifest));assert.ok(a.records.every(r=>r.status==='page-confirmed'))
   }else{assert.equal(a.status,'budget-unknown');unknown++}
   const final=await state();await reopen();assert.deepEqual(await audit(),a);await step(a.status);await stable(final)
   rows.push({id,confirmations,unknown,pages,previews,claims,unchanged,conflicts,rejections,applications,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const summary={passed:rows.length,total:cases.length,...Object.fromEntries(['confirmations','unknown','pages','previews','claims','unchanged','conflicts','rejections','applications','hardCrashes','restores'].map(k=>[k,rows.reduce((n,r)=>n+r[k],0)]))}
assert.equal(summary.confirmations,6);assert.equal(summary.unknown,5);assert.equal(summary.applications,17)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-fixed-campaign-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard fixed campaign: '+JSON.stringify(summary)+'; no model')
