import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',cases=['concurrent-preview-late-ticket','late-signed-status','crash-after-prepare','final-claim-expiry','final-preview-expiry','v48-pending-migration']
const plan={schema:'dsh-hindsight-tuner/guard-campaign-leases-plan@1',cases,scope:'independent caller processes sharing one retained SQLite ledger; manual persisted test clock; real signed HTTP, no model'}
const rows=[]
const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
for(const id of cases){
 const f=await effectFixture(true,true,true,true,true,true,true)
 let busy=0,backoff=0,stale=0,bypass=0,confirmed=0,unknown=0
 try{
   await f.activate(f.initial);await f.commit(await f.makeRequest())
   let h=(await f.replicaAudit(A))[0].head
   for(let j=0;j<35;j++){const next=digest({j,h});for(const [op,status] of [['reserve','reserved'],['finish','finished']]){const replies=await Promise.all([0,1,2].map(i=>f.guardManual(A,i,op,h,next)));replies.forEach(x=>assert.equal(x.status,status))}h=next}
   assert.equal((await f.repairPage(A,3)).appended,32)
   const initial=await f.repairStatus(A,3),goal={manifestHash:initial.manifestHash,anchor:initial.anchor}
   const worker=()=>f.fixedClient(A,'intent',{clock:'manual',leaseMs:10000})
   let a=await worker(),b=await worker()
   assert.notEqual(a.pid,b.pid)
   const job=await a.call('enrollCampaign',3,goal,1);assert.equal(job.status,'enrolled')
   const run=w=>w.call('runCampaign',job.id),audit=()=>b.call('auditCampaign',job.id),lease=()=>b.call('auditLease',job.id),advance=ms=>b.call('advanceClock',ms)
   const sameState=async old=>assert.deepEqual(await audit(),old)
   const expect=async(w,status)=>assert.equal((await run(w)).status,status)
   const guard=()=>f.replicas.get(A)[3],hold=async op=>{guard().held.length=0;await f.replicaFault(A,3,op,'pause-reply')}
   const release=async()=>assert.equal(await guard().call('releaseGuardReply'),true,'held reply socket already closed')
   const waitHold=()=>until(()=>guard().held.includes('guard-reply'))
   const rejectBusy=async()=>{let old=await audit();for(const w of [a,b,b]){await expect(w,'busy');busy++}await sameState(old)}
   const expire=async(n=1)=>{
     const l=await lease();assert.ok(l.lease)
     await advance(l.lease.expires-l.now)
     await expect(b,'backoff');backoff++
     const retry=await lease();assert.equal(retry.nextAt-retry.now,100*n)
     await expect(b,'backoff');backoff++
     await advance(retry.nextAt-retry.now)
   }
   const direct=async()=>{const iid=f.fixedClientDb('intent',db=>db.prepare('SELECT intent FROM fixed_campaign_page').get().intent);const old=await audit();assert.equal((await b.call('run',iid)).status,'campaign-owned');await sameState(old);bypass++}
   const preview=async()=>{await expect(a,'page-enrolled');await direct()}
   if(id==='concurrent-preview-late-ticket'){
     await hold('repair-page-preview-fixed')
     const late=run(a);await waitHold()
     await rejectBusy();assert.equal((await audit()).previewClaims,1)
     await expire();await expect(b,'page-enrolled')
     const before=await audit();await release();assert.equal((await late).status,'stale-lease');stale++;await sameState(before)
     await direct();await expect(b,'goal-confirmed')
     assert.equal((await audit()).previewClaims,2)
   }else if(id==='late-signed-status'){
     await preview();await hold('repair-page-status')
     const late=run(a);await waitHold()
     const before=await audit();assert.equal(before.pages,0);assert.equal(before.records[0].claims,1)
     const remote=await f.repairWitnessAudit(A,3);assert.ok(!remote.prepared)
     await rejectBusy();await expire();await expect(b,'goal-confirmed')
     assert.equal((await audit()).records[0].claims,2)
     const after=await audit();await release();assert.equal((await late).status,'stale-lease');stale++;await sameState(after)
   }else if(id==='crash-after-prepare'){
     await preview()
     const w=f.repairWitnesses.get(A);await f.repairWitnessFault(A,3,'prepare','hold-after')
     const crashed=run(a).then(()=>false,()=>true);await until(()=>w.held.includes('repair-witness-after'))
     await rejectBusy();await f.kill(a);assert.ok(await crashed)
     await f.kill(guard());await f.kill(w);await f.restartRepairWitness(A)
     await b.close();b=await worker();a=await worker()
     await expect(b,'busy');busy++
     await expire();await expect(b,'goal-confirmed')
     assert.equal((await audit()).records[0].claims,2)
   }else if(id==='final-claim-expiry'){
     await preview()
     await f.replicaFault(A,3,'repair-page-apply-ticket','drop-before')
     await expect(a,'pending');await expect(b,'backoff');backoff++;await advance(100)
     await expect(b,'pending');await expect(a,'backoff');backoff++;await advance(200)
     await hold('repair-page-recover-exact')
     const late=run(a);await waitHold();await rejectBusy()
     const l=await lease();await advance(l.lease.expires-l.now)
     await expect(b,'budget-unknown')
     const after=await audit();await release();assert.equal((await late).status,'stale-lease');stale++;await sameState(after)
     assert.equal(after.records[0].claims,3);assert.equal(after.pages,0)
     assert.equal((await f.repairStatus(A,3)).manifestHash,goal.manifestHash)
   }else if(id==='final-preview-expiry'){
     await hold('repair-page-preview-fixed')
     const first=run(a);await waitHold();await expire();await release()
     assert.equal((await first).status,'stale-lease');stale++
     await hold('repair-page-preview-fixed')
     const second=run(b);await waitHold();const l=await lease();await advance(l.lease.expires-l.now)
     await expect(a,'budget-unknown');const after=await audit();await release()
     assert.equal((await second).status,'stale-lease');stale++;await sameState(after)
     assert.equal(after.previewClaims,2);assert.equal(after.active,false)
   }else if(id==='v48-pending-migration'){
     await preview();await f.repairWitnessFault(A,3,'advance','drop-before');await expect(a,'pending')
     const before=await audit();assert.equal(before.records[0].claims,1)
     assert.equal(Boolean((await f.repairWitnessAudit(A,3)).prepared),true)
     await a.close();await b.close()
     // Existing V48 pending record with consumed preview and initial apply.
     f.fixedClientDb('intent',db=>db.exec('DROP TABLE fixed_campaign_attempt; DROP TABLE fixed_campaign_scheduler; DROP TABLE fixed_campaign_clock'))
     a=await worker();b=await worker();await sameState(before);await direct();await expect(b,'goal-confirmed')
     assert.equal((await audit()).records[0].claims,2)
   }
   const out=await audit(),l=await lease();assert.equal(l.lease,null)
   assert.deepEqual(out.anchor,goal.anchor);assert.ok(out.previewClaims<=2);assert.ok(out.records.every(r=>r.claims<=3))
   if(out.status==='goal-confirmed'){confirmed++;assert.deepEqual(out.expectedTip,goal.anchor);assert.equal(out.expectedManifest,(await f.repairStatus(A,3)).manifestHash)}else{assert.equal(out.status,'budget-unknown');unknown++}
   const final=await f.repairWitnessAudit(A,3)
   for(let j=0;j<3;j++)await expect(b,out.status)
   await sameState(out);assert.deepEqual(await f.repairWitnessAudit(A,3),final)
   rows.push({id,busy,backoff,stale,bypass,confirmed,unknown,previewClaims:out.previewClaims,pageClaims:out.records.reduce((n,r)=>n+r.claims,0),expired:l.attempts.filter(x=>x.outcome==='expired').length,hardCrashes:f.crashes})
   if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const summary={passed:rows.length,total:cases.length,...Object.fromEntries(['busy','backoff','stale','bypass','confirmed','unknown','previewClaims','pageClaims','expired','hardCrashes'].map(k=>[k,rows.reduce((n,r)=>n+r[k],0)]))}
assert.equal(summary.confirmed,4);assert.equal(summary.unknown,2);assert.equal(summary.stale,5)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/guard-campaign-leases-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard campaign leases: '+JSON.stringify(summary)+'; no model')
