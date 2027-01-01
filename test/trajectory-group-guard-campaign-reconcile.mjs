import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',cases=['lost-goal-status','lost-partial-status','unprepared','prepared-unconfirmed','same-manifest-later-tip','replayed-and-corrupt','late-signed-status','preview-ineligible','migration-and-corrupt-retained','read-only-crash','different-successor','last-read-expiry']
const plan={schema:'dsh-hindsight-tuner/guard-campaign-reconcile-plan@1',cases,scope:'sealed fixed campaign, separately bounded nonce-bound read-only signed observations with intact original ledger; real SQLite and HTTP processes; no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let goalObserved=0,pageObserved=0,unknown=0,ineligible=0,busy=0,backoff=0,stale=0,unchanged=0,tamper=0,claims=0,originalClaims=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   let h=(await f.replicaAudit(A))[0].head
   for(let j=0;j<(id==='lost-partial-status'?65:35);j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}
   assert.equal((await f.repairPage(A,3)).appended,32)
   const initial=await f.repairStatus(A,3),goal={manifestHash:initial.manifestHash,anchor:initial.anchor}
   const worker=()=>f.fixedClient(A,'intent',{clock:'manual',leaseMs:10000})
   let a=await worker(),b=await worker()
   const job=await a.call('enrollCampaign',3,goal,id==='lost-partial-status'?2:1);assert.equal(job.status,'enrolled')
   const run=w=>w.call('runCampaign',job.id),enroll=w=>w.call('enrollCampaignReconcile',job.id),reconcile=w=>w.call('runCampaignReconcile',job.id),audit=()=>b.call('auditCampaignReconcile',job.id),advance=ms=>b.call('advanceClock',ms)
   const original=()=>f.fixedClientDb('intent',db=>Object.fromEntries(['fixed_campaign','fixed_campaign_page','fixed_intent','fixed_campaign_scheduler','fixed_campaign_attempt'].map(table=>[table,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()])))
   const remote=async()=>({proof:f.certificateProof(A,3),witness:await f.repairWitnessAudit(A,3),dest:await f.destinationAudit(A)})
   const expect=async(w,status)=>assert.equal((await reconcile(w)).status,status)
   assert.equal((await enroll(a)).status,'ineligible')
   assert.equal((await reconcile(a)).status,'ineligible')
   if(id==='preview-ineligible'){
     const outside=await f.previewFixed(A,3,goal);assert.ok(outside)
     assert.equal((await a.call('enqueue',outside)).status,'enqueued')
     assert.equal((await run(a)).status,'pending');await advance(100)
     assert.equal((await run(a)).status,'budget-unknown')
     const before=original(),old=await remote()
     assert.equal((await enroll(a)).status,'ineligible');await expect(b,'ineligible');assert.equal(await audit(),null)
     assert.deepEqual(original(),before);assert.deepEqual(await remote(),old);unchanged++;ineligible++
   }else{
     assert.equal((await run(a)).status,'page-enrolled')
     if(id==='different-successor'){const alternate=await f.previewFixed(A,3,goal);assert.ok(alternate);assert.equal((await f.applyFixed(A,3,alternate)).status,'confirmed')}
     if(id==='unprepared')await f.replicaFault(A,3,'repair-page-apply-ticket','drop-before')
     else if(id==='prepared-unconfirmed')await f.repairWitnessFault(A,3,'advance','drop-before')
     else await f.replicaFault(A,3,'repair-page-status','drop-before')
     assert.equal((await run(a)).status,'pending')
     for(let i=1;i<=2;i++){
       await advance(100*i)
       if(id==='prepared-unconfirmed')await f.replicaFault(A,3,'repair-page-recover-exact','drop-before')
       else if(id!=='unprepared')await f.replicaFault(A,3,'repair-page-status','drop-before')
       assert.equal((await run(a)).status,i===2?'budget-unknown':'pending')
     }
     const c=await b.call('auditCampaign',job.id);assert.equal(c.pages,0);assert.equal(c.status,'budget-unknown');assert.equal(c.records[0].claims,3);originalClaims=3
     const target=await f.repairStatus(A,3)
     if(id==='unprepared')assert.equal(target.manifestHash,goal.manifestHash)
     else if(id==='prepared-unconfirmed'){assert.equal(target.status,'unconfirmed');assert.ok((await f.repairWitnessAudit(A,3)).prepared)}
     else if(id==='different-successor')assert.notEqual(target.manifestHash,c.records[0].successor)
     else assert.equal(target.manifestHash,c.records[0].successor)
     if(id==='same-manifest-later-tip'){
       const next=digest('ordinary-later-tip');assert.equal((await f.guardManual(A,3,'reserve',target.tip.head,next)).status,'reserved');assert.equal((await f.guardManual(A,3,'finish',target.tip.head,next)).status,'finished')
       const later=await f.repairStatus(A,3);assert.equal(later.manifestHash,target.manifestHash);assert.notDeepEqual(later.tip,target.tip)
     }
     const before=original(),old=await remote()
     const stable=async()=>{assert.deepEqual(original(),before);assert.deepEqual(await remote(),old);unchanged++}
     if(id==='migration-and-corrupt-retained'){
       await a.close();await b.close()
       f.fixedClientDb('intent',db=>db.exec('DROP TABLE fixed_campaign_reconcile_attempt; DROP TABLE fixed_campaign_reconcile'))
       a=await worker();b=await worker();await stable()
     }
     assert.equal((await enroll(a)).status,'enrolled');assert.equal((await enroll(b)).status,'existing')
     const guard=()=>f.replicas.get(A)[3],waitHold=()=>until(()=>guard().held.includes('guard-reply'))
     const expire=async()=>{const l=await audit();assert.ok(l.lease);await advance(l.lease.expires-l.now);await expect(b,'backoff');backoff++;await advance(100)}
     if(id==='late-signed-status'){
       await f.replicaFault(A,3,'repair-page-status','pause-reply')
       const late=reconcile(a);await waitHold();await expect(b,'busy');busy++
       assert.equal((await audit()).claims,1);await stable();await expire();await expect(b,'goal-observed')
       assert.equal(await guard().call('releaseGuardReply'),true);assert.equal((await late).status,'stale-lease');stale++
     }else if(id==='last-read-expiry'){
       await f.replicaFault(A,3,'repair-page-status','drop-before');await expect(a,'pending');await advance(100)
       await f.replicaFault(A,3,'repair-page-status','pause-reply');const late=reconcile(a);await waitHold()
       const l=await audit();assert.equal(l.claims,2);await advance(l.lease.expires-l.now);await expect(b,'reconcile-unknown')
       assert.equal(await guard().call('releaseGuardReply'),true);assert.equal((await late).status,'stale-lease');stale++
     }else if(id==='read-only-crash'){
       await f.replicaFault(A,3,'repair-page-status','pause-reply')
       const lost=reconcile(a).then(()=>false,()=>true);await waitHold()
       await f.kill(a);assert.ok(await lost);a=await worker();await expect(b,'busy');busy++
       // Release the paused read only; the original worker is dead.
       await guard().call('releaseGuardReply');await expire();await expect(b,'goal-observed')
     }else if(['unprepared','prepared-unconfirmed','same-manifest-later-tip','replayed-and-corrupt','different-successor'].includes(id)){
       if(id==='replayed-and-corrupt')await f.replicaFault(A,3,'repair-page-status','replay')
       await expect(a,'pending');await stable();await expect(b,'backoff');backoff++;await advance(100)
       if(id==='replayed-and-corrupt')await f.replicaFault(A,3,'repair-page-status','corrupt')
       await expect(b,'reconcile-unknown')
     }else await expect(a,id==='lost-partial-status'?'page-observed':'goal-observed')
     const final=await audit();claims=final.claims;assert.ok(claims<=2);assert.equal(final.lease,null)
     if(final.status==='goal-observed'){goalObserved++;assert.equal(final.evidence.response.value.manifestHash,c.records[0].successor)}
     else if(final.status==='page-observed'){pageObserved++;assert.equal(final.evidence.response.value.status,'partial')}
     else {assert.equal(final.status,'reconcile-unknown');assert.equal(final.evidence,null);unknown++}
     await stable();assert.equal((await run(a)).status,'budget-unknown');await expect(b,final.status);assert.equal((await audit()).claims,claims)
     await a.close();await b.close();a=await worker();b=await worker();assert.deepEqual(await audit(),final);await stable()
     if(id==='migration-and-corrupt-retained'){
       f.fixedClientDb('intent',db=>{const r=db.prepare('SELECT evidence FROM fixed_campaign_reconcile WHERE campaign=?').get(job.id),e=JSON.parse(r.evidence);e.response.signature='00'.repeat(64);db.prepare('UPDATE fixed_campaign_reconcile SET evidence=? WHERE campaign=?').run(JSON.stringify(e),job.id)})
       await assert.rejects(a.call('auditCampaignReconcile',job.id),/invalid retained reconciliation evidence/);tamper++
       await assert.rejects(b.call('runCampaignReconcile',job.id),/invalid retained reconciliation evidence/);tamper++
       await stable()
       // Any original-ledger rewrite invalidates the frozen identity; no RPC.
       f.fixedClientDb('intent',db=>db.prepare('UPDATE fixed_campaign SET page_limit=2 WHERE id=?').run(job.id))
       assert.deepEqual(await audit(),{status:'ineligible'});await expect(b,'ineligible');tamper++
       f.fixedClientDb('intent',db=>db.prepare('UPDATE fixed_campaign SET page_limit=1 WHERE id=?').run(job.id))
       await stable()
     }
   }
   rows.push({id,goalObserved,pageObserved,unknown,ineligible,busy,backoff,stale,unchanged,tamper,claims,originalClaims,hardCrashes:f.crashes})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const summary={passed:rows.length,total:cases.length,...Object.fromEntries(['goalObserved','pageObserved','unknown','ineligible','busy','backoff','stale','unchanged','tamper','claims','originalClaims','hardCrashes'].map(k=>[k,rows.reduce((n,r)=>n+r[k],0)]))}
assert.equal(summary.goalObserved,4);assert.equal(summary.pageObserved,1);assert.equal(summary.unknown,6);assert.equal(summary.ineligible,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-campaign-reconcile-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard campaign reconcile: '+JSON.stringify(summary)+'; no model')
