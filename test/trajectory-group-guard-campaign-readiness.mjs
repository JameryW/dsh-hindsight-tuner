import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',cases=['real-goal','partial-ineligible']
const plan={schema:'dsh-hindsight-tuner/guard-campaign-readiness-plan@2',cases,scope:'historical V50 goal receipt, independent offline-pinned Destination readiness signing, two independently nonce-bound four-Guard read-only rounds, no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true,id==='real-goal'?true:'deferred')
 let ready=0,blocked=0,unconfirmed=0,ineligible=0,offlineRejected=0,unchanged=0,oldReady=0,observations=0,applications=0,identityRejected=0,forgedRejected=0,migrations=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   const signer=f.readinessPin(A),other=f.readinessPin(B),key=f.destinationReadinessKeyForTest(A)
   const keyOptions={readinessPin:signer,readinessKey:key}
   assert.notEqual(signer.publicKey,f.requestIdentityForTest(A).publicKey)
   assert.ok(f.destinationReadinessOpenError(A,{readinessPin:signer,readinessKey:f.destinationReadinessKeyForTest(B)}));identityRejected++
   assert.ok(f.destinationReadinessOpenError(A,{readinessPin:other,readinessKey:f.destinationReadinessKeyForTest(B)}));identityRejected++
   assert.ok(f.destinationReadinessOpenError(A,{readinessPin:signer}));identityRejected++
   assert.throws(()=>f.enrollDestinationReadiness(A,f.requestIdentityForTest(A)));identityRejected++
   assert.throws(()=>f.enrollDestinationReadiness(A,f.guardIdentityForTest(A,0)));identityRejected++
   assert.throws(()=>f.enrollDestinationReadiness(A,{...signer,publicKey:f.requestIdentityForTest(A).publicKey}));identityRejected++
   assert.throws(()=>f.enrollDestinationReadiness(A,{...signer,id:f.guardIdentityForTest(A,0).id}));identityRejected++
   if(id==='partial-ineligible'){
     const old=await f.destinationAudit(A)
     assert.ok(f.destinationReadinessOpenError(A,keyOptions));identityRejected++
     assert.equal(f.destinationReadinessDb(A,db=>db.prepare("SELECT name FROM sqlite_master WHERE name='campaign_readiness_pin'").get()),undefined)
     f.enrollDestinationReadiness(A);await f.activateReadinessForTest(A);migrations++
     assert.deepEqual(await f.destinationAudit(A),old)
   }
   assert.equal(f.destinationReadinessOpenError(A,keyOptions),null)
   assert.throws(()=>f.enrollDestinationReadiness(A,other));identityRejected++
   assert.equal(f.destinationReadinessDb(A,db=>db.prepare('SELECT COUNT(*) AS n FROM campaign_readiness_pin').get().n),1)
   f.enrollDestinationReadiness(A)

   let message,oldHead
   if(id==='real-goal'){
     oldHead=(await f.destinationAudit(A)).guardHead
     f.backupGuard(A,3,'old');f.backupDestination(A,'old')
     const {gross,net}=freezeGroupPlan()
     for(let i=0;i<17;i++){
       if(i){await f.activate(await f.prepare({...i%2?net:gross,version:'readiness-'+i,snapshotId:'readiness-snapshot-'+i,cache:null}));await f.commit(await f.makeRequest())}
       message=await f.claim(A);await f.effect(A,'dispatch',message.message,'applied')
     }
     applications=(await f.destinationAudit(A)).applications;assert.equal(applications,17)
     f.backupDestination(A,'final');await f.restoreGuard(A,3,'old')
   }else{
     let h=(await f.replicaAudit(A))[0].head
     for(let j=0;j<65;j++){const next=digest({j,h});for(const [op,s] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,s))}h=next}
   }
   assert.equal((await f.repairPage(A,3)).appended,32)
   const initial=await f.repairStatus(A,3),goal={manifestHash:initial.manifestHash,anchor:initial.anchor}
   const clockOptions={clock:'manual',leaseMs:10000},client=()=>f.fixedClient(A,'intent',{...clockOptions,readinessPin:signer})
   let c=await f.fixedClient(A,'intent',clockOptions)
   const job=await c.call('enrollCampaign',3,goal,id==='real-goal'?1:2);assert.equal(job.status,'enrolled')
   const destUrl=()=>f.destinations.get(A).url,check=()=>c.call('checkCampaignReadiness',job.id,destUrl()),advance=ms=>c.call('advanceClock',ms)
   const expect=async(status,reason=null)=>{const r=await check();assert.equal(r.status,status);if(reason)assert.equal(r.reason,reason);if(status==='ready-at-check'){ready++;observations+=r.receipt.response.value.rounds.flat().length;assert.ok(f.campaignReadinessVerify(A,r.receipt))}else if(status==='not-ready')blocked++;else if(status==='unconfirmed')unconfirmed++;else ineligible++;return r}
   await expect('ineligible')
   assert.equal((await c.call('runCampaign',job.id)).status,'page-enrolled')
   for(let i=0;i<3;i++){if(i)await advance(100*i);await f.replicaFault(A,3,'repair-page-status','drop-before');assert.equal((await c.call('runCampaign',job.id)).status,i===2?'budget-unknown':'pending')}
   await expect('ineligible')
   assert.equal((await c.call('enrollCampaignReconcile',job.id)).status,'enrolled')
   const observed=(await c.call('runCampaignReconcile',job.id)).status
   const local=()=>f.fixedClientDb('intent',db=>Object.fromEntries(['fixed_campaign','fixed_campaign_page','fixed_intent','fixed_campaign_scheduler','fixed_campaign_attempt','fixed_campaign_reconcile','fixed_campaign_reconcile_attempt'].map(table=>[table,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()])))
   const before=local()
   const remote=async()=>({guards:await f.replicaAudit(A),witness:await Promise.all([0,1,2,3].map(i=>f.repairWitnessAudit(A,i))),destination:await f.destinationAudit(A)})
   const stable=async prior=>{assert.deepEqual(local(),before);assert.deepEqual(await remote(),prior);unchanged++}
   const assertLocal=()=>assert.deepEqual(local(),before)
   if(id==='partial-ineligible'){
     assert.equal(observed,'page-observed')
     const old=await remote();await expect('ineligible');assert.equal(await c.call('campaignGoalProof',job.id),null);await stable(old)
   }else{
     assert.equal(observed,'goal-observed')
     const proof=await c.call('campaignGoalProof',job.id);assert.ok(proof)
     assert.equal((await check()).status,'readiness-disabled');identityRejected++
     await c.close()
     assert.ok(f.fixedReadinessOpenError(A,'intent',{...clockOptions,readinessPin:signer}));identityRejected++
     assert.throws(()=>f.enrollFixedReadiness(A,'intent',f.requestIdentityForTest(A)));identityRejected++
     f.enrollFixedReadiness(A);migrations++
     assert.throws(()=>f.enrollFixedReadiness(A,'intent',other));identityRejected++
     assert.ok(f.fixedReadinessOpenError(A,'intent',{...clockOptions,readinessPin:other}));identityRejected++
     c=await client();assertLocal()
     const healthy=await remote(),first=await expect('ready-at-check');await stable(healthy)
     assert.equal(first.receipt.response.value.rounds.length,2);assert.ok(first.receipt.response.value.rounds.every(x=>x.length===4))
     // Offline verifier rejects even a freshly re-signed Destination
     // envelope if its authentic Guard receipts belong to the wrong round.
     for(const edit of [x=>{x.rounds.reverse()},x=>{x.rounds[0][1]=x.rounds[0][0]},x=>{x.before.head=digest('wrong-head')} ]){
       const bad=structuredClone(first.receipt);edit(bad.response.value);bad.response=f.signCampaignReadinessForTest(A,bad.response.value)
       assert.equal(f.campaignReadinessVerify(A,bad),null);offlineRejected++
     }
     const legacyDomain=structuredClone(first.receipt)
     legacyDomain.response=f.signCampaignReadinessForTest(A,legacyDomain.response.value,false,'campaign-goal-readiness-response')
     assert.equal(f.campaignReadinessVerify(A,legacyDomain),null);forgedRejected++
     const oldRequest=f.campaignReadinessLegacyRequest(A,proof,'old-request')
     assert.equal(await f.campaignReadinessRaw(A,oldRequest),null);identityRejected++
     assert.equal((await f.campaignReadinessDirect(A,proof,null,other)).status,'unconfirmed');identityRejected++
     assert.equal(f.campaignReadinessVerify(A,first.receipt,other),null);identityRejected++
     const otherRequest=f.campaignReadinessRequest(A,proof,'different-request-nonce')
     assert.equal(f.campaignReadinessVerify(A,{request:otherRequest,response:first.receipt.response}),null);offlineRejected++
     const bad=structuredClone(proof);bad.evidence.response.signature='00'.repeat(64)
     assert.equal((await f.campaignReadinessDirect(A,bad)).status,'ineligible');ineligible++
     assert.equal((await f.campaignReadinessDirect(B,proof)).status,'ineligible');ineligible++
     assert.equal((await f.campaignReadinessDirect(A,proof,f.destinations.get(B).url)).status,'unconfirmed');unconfirmed++
     // Fresh checks cannot launder an old valid Destination envelope.
     assert.equal((await f.campaignReadinessDirect(A,proof)).status,'ready-at-check')
     await f.destinationFault(A,'replay');await expect('unconfirmed')
     await f.destinationFault(A,'corrupt');await expect('unconfirmed')
     await stable(healthy)
     await f.replicaFault(A,0,'repair-page-status','replay');await expect('not-ready','guards-unready');await stable(healthy)
     await f.replicaFault(A,1,'repair-page-status','corrupt');await expect('not-ready','guards-unready');await stable(healthy)
     await f.kill(f.replicas.get(A)[2]);let old=await remote();await expect('not-ready','guards-unready');await stable(old)
     await f.restartReplica(A,2);await expect('ready-at-check')
     // Genuine later journal tip on one peer between rounds. The paused
     // first-round receipt is still signed and live on the socket.
     f.backupGuard(A,0,'peer-final')
     const peer=f.replicas.get(A)[0];peer.held.length=0;await f.replicaFault(A,0,'repair-page-status','pause-reply')
     const checkLater=check();await until(()=>peer.held.includes('guard-reply'))
     const tip=await f.repairStatus(A,0),next=digest('later-peer-tip')
     assert.equal((await f.guardManual(A,0,'reserve',tip.tip.head,next)).status,'reserved');assert.equal((await f.guardManual(A,0,'finish',tip.tip.head,next)).status,'finished')
     assert.equal(await peer.call('releaseGuardReply'),true)
     const changed=await checkLater;assert.equal(changed.status,'not-ready');assert.equal(changed.reason,'observations-changed');blocked++;assertLocal()
     await f.restoreGuard(A,0,'peer-final');await expect('ready-at-check')
     // Actual Destination rollback, all four Guards still match exact goal.
     await f.restoreDestination(A,'old');old=await remote();assert.ok(f.campaignReadinessVerify(A,first.receipt));oldReady++
     await expect('not-ready','destination-diverged');await stable(old)
     // Caller holds the request key and eight valid Guard receipts, but lies
     // about the actual Destination head. Only the outer signature is wrong.
     const forged=await f.forgedReadinessForTest(A,proof)
     assert.ok(forged.response.value.rounds.flat().every(Boolean))
     assert.equal(f.campaignReadinessVerify(A,forged),null);forgedRejected++
     assert.ok(f.campaignReadinessVerify(A,{request:forged.request,response:f.signCampaignReadinessForTest(A,forged.response.value)}))
     await stable(old)
     await f.restoreDestination(A,'final');await expect('ready-at-check')
     // Fixture-only concurrent retained-head change during Guard probes.
     // All signed Guard receipts remain exact; Destination after-check alone refuses.
     const target=f.replicas.get(A)[3];target.held.length=0;await f.replicaFault(A,3,'repair-page-status','pause-reply')
     const late=check();await until(()=>target.held.includes('guard-reply'));f.testDestinationHead(A,oldHead)
     assert.equal(await target.call('releaseGuardReply'),true)
     const destChanged=await late;assert.equal(destChanged.status,'not-ready');assert.equal(destChanged.reason,'destination-changed');blocked++;assertLocal()
     f.testDestinationHead(A,goal.anchor.head);await expect('ready-at-check')
     // Same repaired manifest but later ordinary target tip is not the goal.
     f.backupGuard(A,3,'target-final')
     const last=await f.repairStatus(A,3),later=digest('later-target-tip')
     assert.equal((await f.guardManual(A,3,'reserve',last.tip.head,later)).status,'reserved');assert.equal((await f.guardManual(A,3,'finish',last.tip.head,later)).status,'finished')
     assert.equal((await f.repairStatus(A,3)).manifestHash,last.manifestHash)
     old=await remote();await expect('not-ready','guards-unready');await stable(old);await f.restoreGuard(A,3,'target-final')
     await c.close();c=await client();await expect('ready-at-check')
     const savedPin=f.fixedClientDb('intent',db=>db.prepare('SELECT * FROM campaign_readiness_pin').get())
     f.fixedClientDb('intent',db=>db.prepare('UPDATE campaign_readiness_pin SET pin=?').run(JSON.stringify(other)))
     assert.equal((await check()).status,'readiness-disabled');identityRejected++
     f.fixedClientDb('intent',db=>db.prepare('UPDATE campaign_readiness_pin SET pin=?').run(savedPin.pin))
     const savedDestPin=f.destinationReadinessDb(A,db=>db.prepare('SELECT * FROM campaign_readiness_pin').get())
     f.destinationReadinessDb(A,db=>db.prepare('DELETE FROM campaign_readiness_pin').run())
     assert.equal((await check()).status,'unconfirmed');identityRejected++
     f.destinationReadinessDb(A,db=>db.prepare('INSERT INTO campaign_readiness_pin VALUES(1,?,?)').run(savedDestPin.binding,savedDestPin.pin))

     const final=await remote();await f.effect(A,'dispatch',message.message,'idempotent');assert.equal((await f.destinationAudit(A)).applications,17);await stable(final)
     // A concurrently rewritten original ledger cannot be promoted by a
     // previously valid ready-at-check result. Test-only caller corruption.
     const current=f.replicas.get(A)[3];current.held.length=0;await f.replicaFault(A,3,'repair-page-status','pause-reply')
     const lateCaller=check();await until(()=>current.held.includes('guard-reply'))
     f.fixedClientDb('intent',db=>db.prepare('UPDATE fixed_campaign SET page_limit=2 WHERE id=?').run(job.id))
     assert.equal(await current.call('releaseGuardReply'),true);assert.equal((await lateCaller).status,'ineligible');ineligible++
     await expect('ineligible');f.fixedClientDb('intent',db=>db.prepare('UPDATE fixed_campaign SET page_limit=1 WHERE id=?').run(job.id));assertLocal()
   }
   rows.push({id,ready,blocked,unconfirmed,ineligible,offlineRejected,unchanged,oldReady,observations,applications,identityRejected,forgedRejected,migrations,hardCrashes:f.crashes,restores:f.restores})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const summary={passed:rows.length,total:cases.length,...Object.fromEntries(['ready','blocked','unconfirmed','ineligible','offlineRejected','unchanged','oldReady','observations','applications','identityRejected','forgedRejected','migrations','hardCrashes','restores'].map(k=>[k,rows.reduce((n,r)=>n+r[k],0)]))}
assert.equal(summary.ready,6);assert.equal(summary.blocked,7);assert.equal(summary.unconfirmed,3);assert.equal(summary.offlineRejected,4);assert.equal(summary.applications,17);assert.equal(summary.forgedRejected,2);assert.equal(summary.migrations,2);assert.equal(summary.identityRejected,27)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-campaign-readiness-result@2',planHash:digest(plan),rows,summary})}
console.log('group guard campaign readiness: '+JSON.stringify(summary)+'; no model')
