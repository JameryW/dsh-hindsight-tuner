// V47 explicit one-page caller ledger. One initial apply, at most two exact
// recovery claims. A consumed claim is never refunded after a crash.
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {need,hash,exact} from './trajectory-remote-wire.mjs'
import {quorumGuardPin,GUARD_REPAIR_PAGE_ROWS} from './trajectory-guard-repair-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {fixedIntentTarget,applyFixedGuardIntent,recoverExactGuardTicket,guardRepairStatus,previewFixedGuardIntent,guardRepairStatusReceipt,verifiedGuardRepairStatusReceipt} from './trajectory-group-destination-guard.mjs'

import {campaignReadinessCall,installReadinessPin,retainedReadinessPin} from './trajectory-campaign-readiness.mjs'
import {tipShape} from './trajectory-guard-prefix-index.mjs'
export const MAX_FIXED_CAMPAIGN_PAGES=8
const MAX_PREVIEW_CLAIMS=2
const same=(a,b)=>digest(a)===digest(b)
const validUrls=urls=>Array.isArray(urls)&&urls.length===4&&new Set(urls.filter(Boolean)).size===urls.filter(Boolean).length
const goalShape=g=>exact(g,['manifestHash','anchor'])&&hash(g.manifestHash)&&tipShape(g.anchor)
const retryDelay=attempt=>100*attempt
// Explicit offline trust provisioning, never part of open or a repair RPC.
export function enrollFixedReadinessPin(path,group,pin,signer){
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
   try{
     need(db.prepare('SELECT binding FROM fixed_binding WHERE singleton=1').get()?.binding===digest({group,pin}),'fixed readiness binding mismatch')
     installReadinessPin(db,group,pin,signer);db.exec('COMMIT')
   }catch(e){db.exec('ROLLBACK');throw e}
 }finally{db.close()}
}
export function openFixedGuardIntents(path,group,pin,{clock='wall',leaseMs=30000,readinessPin=null}={}){
 need(['wall','manual'].includes(clock)&&Number.isInteger(leaseMs)&&leaseMs>=100&&leaseMs<=60000,'invalid fixed campaign clock')
 const owner=randomUUID()
 need(quorumGuardPin(group)&&admissionPin(pin),'invalid fixed intent binding')
 const db=new DatabaseSync(path)
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
   tx(()=>{
     db.exec(`CREATE TABLE IF NOT EXISTS fixed_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS fixed_intent(id TEXT PRIMARY KEY,target TEXT NOT NULL,predecessor TEXT NOT NULL,intent TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 3),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','page-confirmed','budget-unknown')),UNIQUE(target,predecessor));
     CREATE TABLE IF NOT EXISTS fixed_campaign(id TEXT PRIMARY KEY,target TEXT NOT NULL,start_manifest TEXT NOT NULL,start_tip TEXT NOT NULL,anchor TEXT NOT NULL,expected_manifest TEXT NOT NULL,expected_tip TEXT NOT NULL,page_limit INTEGER NOT NULL CHECK(page_limit BETWEEN 1 AND 8),pages INTEGER NOT NULL DEFAULT 0 CHECK(pages BETWEEN 0 AND 8),previews INTEGER NOT NULL DEFAULT 0 CHECK(previews BETWEEN 0 AND 2),preview_total INTEGER NOT NULL DEFAULT 0 CHECK(preview_total BETWEEN 0 AND 16),active_intent TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','goal-confirmed','budget-unknown')),UNIQUE(target,start_manifest));
     CREATE TABLE IF NOT EXISTS fixed_campaign_page(campaign TEXT NOT NULL,ordinal INTEGER NOT NULL,intent TEXT NOT NULL UNIQUE,PRIMARY KEY(campaign,ordinal));
     CREATE TABLE IF NOT EXISTS fixed_campaign_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL,lease_ms INTEGER NOT NULL,highwater INTEGER NOT NULL);
     CREATE TABLE IF NOT EXISTS fixed_campaign_scheduler(campaign TEXT PRIMARY KEY,lease_id TEXT,next_at INTEGER NOT NULL DEFAULT 0);
     CREATE TABLE IF NOT EXISTS fixed_campaign_attempt(id TEXT PRIMARY KEY,campaign TEXT NOT NULL,owner TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('preview','page')),ordinal INTEGER NOT NULL,attempt INTEGER NOT NULL,expires INTEGER NOT NULL,outcome TEXT NOT NULL DEFAULT 'active' CHECK(outcome IN ('active','expired','confirmed','unknown')),UNIQUE(campaign,phase,ordinal,attempt));
     CREATE TABLE IF NOT EXISTS fixed_campaign_reconcile(campaign TEXT PRIMARY KEY,intent TEXT NOT NULL,original_hash TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 2),lease_id TEXT,next_at INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','page-observed','goal-observed','reconcile-unknown')),evidence TEXT,accepted_attempt TEXT);
     CREATE TABLE IF NOT EXISTS fixed_campaign_reconcile_attempt(id TEXT PRIMARY KEY,campaign TEXT NOT NULL,owner TEXT NOT NULL,ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 2),expires INTEGER NOT NULL,outcome TEXT NOT NULL DEFAULT 'active' CHECK(outcome IN ('active','expired','confirmed','unknown')),UNIQUE(campaign,ordinal));`)
     db.prepare('INSERT OR IGNORE INTO fixed_campaign_clock VALUES(1,?,?,?)').run(clock,leaseMs,clock==='manual'?0:Date.now())
     const cfg=db.prepare('SELECT * FROM fixed_campaign_clock WHERE singleton=1').get()
     need(cfg.mode===clock&&cfg.lease_ms===leaseMs,'fixed campaign clock mismatch')
     db.prepare('INSERT OR IGNORE INTO fixed_binding VALUES(1,?)').run(digest({group,pin}))
     need(db.prepare('SELECT binding FROM fixed_binding WHERE singleton=1').get()?.binding===digest({group,pin}),'fixed intent binding mismatch')
     if(readinessPin!==null)need(retainedReadinessPin(db,group,pin,readinessPin),'fixed readiness pin mismatch')
   })
 }catch(e){db.close();throw e}
 const campaign=id=>db.prepare('SELECT * FROM fixed_campaign WHERE id=?').get(id)
 const linked=id=>db.prepare('SELECT campaign,ordinal FROM fixed_campaign_page WHERE intent=?').get(id)
 const config=()=>db.prepare('SELECT * FROM fixed_campaign_clock WHERE singleton=1').get()
 const scheduler=id=>db.prepare('SELECT * FROM fixed_campaign_scheduler WHERE campaign=?').get(id)
 const attempt=id=>db.prepare('SELECT * FROM fixed_campaign_attempt WHERE id=?').get(id)
 function now(){
   const c=config(),t=c.mode==='manual'?c.highwater:Math.max(c.highwater,Date.now())
   need(Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-100000,'fixed campaign clock overflow')
   if(t!==c.highwater)db.prepare('UPDATE fixed_campaign_clock SET highwater=?').run(t)
   return t
 }
 function advanceClock(ms){return tx(()=>{
   const c=config(),t=c.highwater+ms
   need(c.mode==='manual'&&Number.isSafeInteger(ms)&&ms>=0&&Number.isSafeInteger(t)&&t<=Number.MAX_SAFE_INTEGER-100000,'invalid fixed campaign clock advance')
   db.prepare('UPDATE fixed_campaign_clock SET highwater=?').run(t);return t
 })}
 function activeLease(l,t){
   const a=attempt(l.id),q=scheduler(l.campaign)
   return q?.lease_id===l.id&&a?.owner===owner&&a.campaign===l.campaign&&a.phase===l.phase&&a.ordinal===l.ordinal&&a.attempt===l.attempt&&a.expires===l.expires&&a.outcome==='active'&&t<a.expires
 }
 function release(l,outcome,next){
   need(db.prepare("UPDATE fixed_campaign_attempt SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'stale campaign attempt')
   need(db.prepare('UPDATE fixed_campaign_scheduler SET lease_id=NULL,next_at=? WHERE campaign=? AND lease_id=?').run(next,l.campaign,l.id).changes===1,'stale campaign lease')
 }
 const row=id=>db.prepare('SELECT * FROM fixed_intent WHERE id=?').get(id)
 function checked(q){
   const intent=JSON.parse(q.intent),p=fixedIntentTarget(group,pin,intent)
   need(p?.id===q.target&&intent.ticket.value.predecessor===q.predecessor&&digest(intent)===q.id,'corrupt fixed intent')
   return intent
 }
 function enqueue(intent){
   const p=fixedIntentTarget(group,pin,intent)
   if(!p)return {status:'rejected'}
   const id=digest(intent),prior=intent.ticket.value.predecessor
   return tx(()=>{
     const old=db.prepare('SELECT * FROM fixed_intent WHERE target=? AND predecessor=?').get(p.id,prior)
     if(old){checked(old);return old.id===id?{status:'existing',id}:{status:'conflict'}}
     db.prepare('INSERT INTO fixed_intent(id,target,predecessor,intent) VALUES(?,?,?,?)').run(id,p.id,prior,JSON.stringify(intent))
     return {status:'enqueued',id}
   })
 }
 // This is an explicit operator call, not a scheduled campaign. A caller
 // may die after durable claim and before I/O; the next claim only recovers.
 function claimInside(id){
     const q=row(id)
     if(!q)return {status:'rejected'}
     const intent=checked(q)
     if(q.status!=='pending')return {status:q.status}
     if(q.claims===3){db.prepare("UPDATE fixed_intent SET status='budget-unknown' WHERE id=?").run(id);settleCampaign(id,false);return {status:'budget-unknown'}}
     const ordinal=q.claims+1
     db.prepare('UPDATE fixed_intent SET claims=? WHERE id=?').run(ordinal,id)
     return {status:'claimed',ordinal,intent}
 }
 function claim(id){return tx(()=>linked(id)?{status:'campaign-owned'}:claimInside(id))}
 function settleInside(id,ordinal,observation){
     const q=row(id)
     if(!q||q.status!=='pending'||q.claims!==ordinal)return {status:'stale-claim'}
     const intent=checked(q),t=intent.ticket.value,link=linked(id),end=intent.votes[0].value.pageEnd
     const confirmed=observation?.manifestHash===t.successor&&same(observation.anchor,intent.challenge.value.anchor)&&['partial','eligible','pending'].includes(observation.status)&&(!link||same(observation.tip,end))
     const status=confirmed?'page-confirmed':ordinal===3?'budget-unknown':'pending'
     db.prepare('UPDATE fixed_intent SET status=? WHERE id=?').run(status,id)
     if(status!=='pending')settleCampaign(id,confirmed)
     return {status}
 }
 function settle(id,ordinal,observation){return tx(()=>linked(id)?{status:'campaign-owned'}:settleInside(id,ordinal,observation))}
 // Page terminal state and campaign advancement share the caller transaction.
 // Only the exact signed certificate pageEnd, observed at the exact successor,
 // can move the campaign cursor. A later page or journal tip is not equivalent.
 function settleCampaign(id,confirmed){
   const l=linked(id)
   if(!l)return
   const c=campaign(l.campaign),q=row(id),intent=checked(q),t=intent.ticket.value,end=intent.votes[0].value.pageEnd
   need(c?.status==='pending'&&c.active_intent===id&&l.ordinal===c.pages+1&&c.expected_manifest===t.predecessor&&same(JSON.parse(c.expected_tip),intent.challenge.value.prefix)&&same(JSON.parse(c.anchor),intent.challenge.value.anchor),'fixed campaign link mismatch')
   if(!confirmed){db.prepare("UPDATE fixed_campaign SET status='budget-unknown' WHERE id=?").run(c.id);return}
   const done=same(end,JSON.parse(c.anchor)),pages=c.pages+1
   need(pages<=c.page_limit&&end.count>JSON.parse(c.expected_tip).count,'fixed campaign page bound')
   const status=done?'goal-confirmed':pages===c.page_limit?'budget-unknown':'pending'
   db.prepare('UPDATE fixed_campaign SET expected_manifest=?,expected_tip=?,pages=?,previews=0,active_intent=NULL,status=? WHERE id=?').run(t.successor,JSON.stringify(end),pages,status,c.id)
 }
 async function run(id,urls,key){
   if(!validUrls(urls))return {status:'rejected'}
   const c=claim(id)
   if(c.status!=='claimed')return c
   const {intent,ordinal}=c,t=intent.ticket.value,i=group.replicas.findIndex(p=>p.id===t.targetId)
   if(ordinal===1)await applyFixedGuardIntent(urls[i],group,pin,key,intent)
   else await recoverExactGuardTicket(urls[i],group,pin,key,intent.ticket)
   // A response can be lost after the effect or after Witness confirmation.
   // Read-only fresh status must name the exact successor, not a later tip.
   const s=await guardRepairStatus(urls[i],group,pin,key,i)
   return settle(id,ordinal,s)
 }
 function audit(id){const q=row(id);if(!q)return null;const t=checked(q).ticket.value;return {status:q.status,claims:q.claims,predecessor:t.predecessor,successor:t.successor,target:t.targetId}}
 // Enrollment is read-only remotely. Pin the caller's explicitly selected
 // witnessed start and anchor, and reject insufficient or excessive budgets.
 async function enrollCampaign(urls,key,target,goal,pageLimit){
   if(!validUrls(urls)||!Number.isInteger(target)||target<0||target>=4||!goalShape(goal)||!Number.isInteger(pageLimit)||pageLimit<1||pageLimit>MAX_FIXED_CAMPAIGN_PAGES)return {status:'rejected'}
   const targetId=group.replicas[target].id,id=digest({group,pin,targetId,goal,pageLimit})
   const old=campaign(id)
   if(old)return {status:'existing',id}
   const status=await guardRepairStatus(urls[target],group,pin,key,target)
   if(status?.status!=='partial'||status.manifestHash!==goal.manifestHash||!same(status.anchor,goal.anchor)||Math.ceil((goal.anchor.count-status.tip.count)/GUARD_REPAIR_PAGE_ROWS)>pageLimit)return {status:'rejected'}
   return tx(()=>{
     if(campaign(id))return {status:'existing',id}
     if(db.prepare("SELECT id FROM fixed_campaign WHERE target=? AND (start_manifest=? OR status='pending')").get(targetId,goal.manifestHash))return {status:'conflict'}
     db.prepare('INSERT INTO fixed_campaign(id,target,start_manifest,start_tip,anchor,expected_manifest,expected_tip,page_limit) VALUES(?,?,?,?,?,?,?,?)').run(id,targetId,goal.manifestHash,JSON.stringify(status.tip),JSON.stringify(goal.anchor),goal.manifestHash,JSON.stringify(status.tip),pageLimit)
     return {status:'enrolled',id}
   })
 }
 function previewClaim(id){
     const c=campaign(id)
     if(!c)return {status:'rejected'}
     if(c.status!=='pending')return {status:c.status}
     if(c.active_intent)return {status:'page',intentId:c.active_intent}
     if(c.previews===MAX_PREVIEW_CLAIMS||c.pages===c.page_limit){
       db.prepare("UPDATE fixed_campaign SET status='budget-unknown' WHERE id=?").run(id)
       return {status:'budget-unknown'}
     }
     need(c.pages<c.page_limit&&c.preview_total<2*c.page_limit,'fixed preview bound exceeded')
     db.prepare('UPDATE fixed_campaign SET previews=previews+1,preview_total=preview_total+1 WHERE id=?').run(id)
     return {status:'preview',ordinal:c.pages+1,attempt:c.previews+1,target:c.target,goal:{manifestHash:c.expected_manifest,anchor:JSON.parse(c.anchor)},prefix:JSON.parse(c.expected_tip)}
 }
 function registerPage(id,claim,intent){
     const c=campaign(id)
     if(!c||c.status!=='pending'||c.active_intent||c.pages+1!==claim.ordinal||c.previews!==claim.attempt||c.expected_manifest!==claim.goal.manifestHash)return {status:'stale-claim'}
     const p=fixedIntentTarget(group,pin,intent)
     const fail=()=>{const status=c.previews===MAX_PREVIEW_CLAIMS?'budget-unknown':'pending';db.prepare('UPDATE fixed_campaign SET status=? WHERE id=?').run(status,id);return {status}}
     if(!p||p.id!==c.target||intent.ticket.value.predecessor!==c.expected_manifest||!same(intent.challenge.value.prefix,JSON.parse(c.expected_tip))||!same(intent.challenge.value.anchor,JSON.parse(c.anchor)))return fail()
     const iid=digest(intent)
     // Never adopt a preexisting V47 job, even when the predecessor matches.
     if(db.prepare('SELECT id FROM fixed_intent WHERE target=? AND predecessor=?').get(c.target,c.expected_manifest))return fail()
     db.prepare('INSERT INTO fixed_intent(id,target,predecessor,intent) VALUES(?,?,?,?)').run(iid,c.target,c.expected_manifest,JSON.stringify(intent))
     db.prepare('INSERT INTO fixed_campaign_page(campaign,ordinal,intent) VALUES(?,?,?)').run(id,claim.ordinal,iid)
     db.prepare('UPDATE fixed_campaign SET active_intent=? WHERE id=?').run(iid,id)
     return {status:'page-enrolled'}
 }
 // Explicit bounded step: one preview or one existing-page attempt. No
 // mutation in a preview invocation. No automatic loop or fresh goal adoption.
 function claimCampaign(id){return tx(()=>{
   const c=campaign(id)
   if(!c)return {status:'rejected'}
   if(c.status!=='pending')return {status:c.status}
   const t=now()
   db.prepare('INSERT OR IGNORE INTO fixed_campaign_scheduler(campaign) VALUES(?)').run(id)
   let q=scheduler(id)
   if(q.lease_id){
     const l=attempt(q.lease_id)
     need(l?.campaign===id&&l.outcome==='active'&&l.ordinal===c.pages+1&&(l.phase==='preview'?!c.active_intent&&c.previews===l.attempt:!!c.active_intent&&row(c.active_intent)?.claims===l.attempt),'invalid campaign lease')
     if(t<l.expires)return {status:'busy',nextAt:l.expires}
     release(l,'expired',l.expires+retryDelay(l.attempt))
     // Expiration never refunds a claim or makes an initial apply repeatable.
     if(l.phase==='page'&&row(c.active_intent)?.claims===3){
       db.prepare("UPDATE fixed_intent SET status='budget-unknown' WHERE id=?").run(c.active_intent)
       settleCampaign(c.active_intent,false);return {status:'budget-unknown'}
     }
     if(l.phase==='preview'&&c.previews===MAX_PREVIEW_CLAIMS){
       db.prepare("UPDATE fixed_campaign SET status='budget-unknown' WHERE id=?").run(id)
       return {status:'budget-unknown'}
     }
     q=scheduler(id)
   }
   if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
   const step=previewClaim(id)
   if(!['preview','page'].includes(step.status))return step
   const p=step.status==='page'?claimInside(step.intentId):null
   if(p&&p.status!=='claimed')return p
   const l={id:randomUUID(),campaign:id,phase:step.status,ordinal:c.pages+1,attempt:p?p.ordinal:step.attempt,expires:t+config().lease_ms}
   db.prepare('INSERT INTO fixed_campaign_attempt(id,campaign,owner,phase,ordinal,attempt,expires) VALUES(?,?,?,?,?,?,?)').run(l.id,id,owner,l.phase,l.ordinal,l.attempt,l.expires)
   db.prepare('UPDATE fixed_campaign_scheduler SET lease_id=? WHERE campaign=?').run(l.id,id)
   return {status:'claimed',step,page:p,lease:l}
 })}
 function finishCampaign(id,l,step,observation){return tx(()=>{
   const t=now()
   if(!activeLease(l,t))return {status:'stale-lease'}
   const result=l.phase==='preview'?registerPage(id,step,observation):settleInside(step.intentId,l.attempt,observation)
   need(result.status!=='stale-claim','campaign lease/claim mismatch')
   const confirmed=['page-enrolled','page-confirmed'].includes(result.status)
   release(l,confirmed?'confirmed':'unknown',confirmed?0:t+retryDelay(l.attempt))
   return {status:l.phase==='preview'?result.status:campaign(id).status}
 })}
 async function runCampaign(id,urls,key){
   if(!validUrls(urls))return {status:'rejected'}
   const c=claimCampaign(id)
   if(c.status!=='claimed')return c
   const {step,page,lease:l}=c
   // This fence is on local claims and settlements, not a remote RPC
   // cancellation mechanism. An in-flight exact intent may still complete.
   if(!tx(()=>activeLease(l,now())))return {status:'stale-lease'}
   if(page){
     const {intent,ordinal}=page,t=intent.ticket.value,i=group.replicas.findIndex(p=>p.id===t.targetId)
     if(ordinal===1)await applyFixedGuardIntent(urls[i],group,pin,key,intent)
     else await recoverExactGuardTicket(urls[i],group,pin,key,intent.ticket)
     if(!tx(()=>activeLease(l,now())))return {status:'stale-lease'}
     return finishCampaign(id,l,step,await guardRepairStatus(urls[i],group,pin,key,i))
   }
   const target=group.replicas.findIndex(p=>p.id===step.target)
   return finishCampaign(id,l,step,await previewFixedGuardIntent(urls,group,pin,key,target,step.goal))
 }
 function auditLease(id){return tx(()=>{
   if(!campaign(id))return null
   const t=now(),q=scheduler(id),l=q?.lease_id?attempt(q.lease_id):null
   return {now:t,nextAt:q?.next_at??0,lease:l?{phase:l.phase,ordinal:l.ordinal,attempt:l.attempt,expires:l.expires}:null,attempts:db.prepare("SELECT phase,ordinal,attempt,outcome FROM fixed_campaign_attempt WHERE campaign=? ORDER BY ordinal,CASE phase WHEN 'preview' THEN 0 ELSE 1 END,attempt").all(id)}
 })}
 function auditCampaign(id){
   return tx(()=>{
     const c=campaign(id)
     if(!c)return null
     const rows=db.prepare('SELECT ordinal,intent FROM fixed_campaign_page WHERE campaign=? ORDER BY ordinal').all(id)
     const records=rows.map(r=>({ordinal:r.ordinal,...audit(r.intent)}))
     return {status:c.status,target:c.target,startManifest:c.start_manifest,anchor:JSON.parse(c.anchor),expectedManifest:c.expected_manifest,expectedTip:JSON.parse(c.expected_tip),pageLimit:c.page_limit,pages:c.pages,previews:c.previews,previewClaims:c.preview_total,active:Boolean(c.active_intent),records}
   })
 }
 // V50: the original terminal campaign remains sealed. Reconciliation
 // pins its entire retained page/claim ledger, then records only fresh
 // signed observations in separate bounded tables.
 const reconcileRow=id=>db.prepare('SELECT * FROM fixed_campaign_reconcile WHERE campaign=?').get(id)
 const reconcileAttempt=id=>db.prepare('SELECT * FROM fixed_campaign_reconcile_attempt WHERE id=?').get(id)
 function exhaustedCampaign(id){
   const c=campaign(id),sch=scheduler(id)
   if(!c||c.status!=='budget-unknown'||!c.active_intent||sch?.lease_id)return null
   const q=row(c.active_intent),link=linked(c.active_intent)
   if(!q||q.status!=='budget-unknown'||q.claims!==3||link?.campaign!==id||link.ordinal!==c.pages+1)return null
   const intent=checked(q),t=intent.ticket.value,end=intent.votes[0].value.pageEnd
   if(q.target!==c.target||t.predecessor!==c.expected_manifest||!same(intent.challenge.value.prefix,JSON.parse(c.expected_tip))||!same(intent.challenge.value.anchor,JSON.parse(c.anchor))||end.count<=JSON.parse(c.expected_tip).count||c.pages>=c.page_limit)return null
   const records=db.prepare('SELECT p.ordinal,j.* FROM fixed_campaign_page p JOIN fixed_intent j ON j.id=p.intent WHERE p.campaign=? ORDER BY p.ordinal').all(id)
   if(records.length!==c.pages+1||records.some((r,i)=>r.ordinal!==i+1||(i<c.pages?r.status!=='page-confirmed':r.id!==q.id))||records.some(r=>!checked(r)))return null
   const attempts=db.prepare('SELECT * FROM fixed_campaign_attempt WHERE campaign=? ORDER BY ordinal,phase,attempt').all(id)
   if(attempts.some(a=>a.outcome==='active'))return null
   return {intent,iid:q.id,originalHash:digest({campaign:c,scheduler:sch??null,records,attempts}),end,target:group.replicas.findIndex(p=>p.id===c.target),anchor:JSON.parse(c.anchor)}
 }
 function reconcileBinding(id,q){
   const e=exhaustedCampaign(id)
   return e&&q?.intent===e.iid&&q.original_hash===e.originalHash?e:null
 }
 function enrollCampaignReconcile(id){return tx(()=>{
   const e=exhaustedCampaign(id)
   if(!e)return {status:'ineligible'}
   const q=reconcileRow(id)
   if(q){const bound=reconcileBinding(id,q);if(!bound)return {status:'ineligible'};retainedReconcileEvidence(q,bound);return {status:'existing'}}
   db.prepare('INSERT INTO fixed_campaign_reconcile(campaign,intent,original_hash) VALUES(?,?,?)').run(id,e.iid,e.originalHash)
   return {status:'enrolled'}
 })}
 function releaseReconcile(q,l,outcome,status,next,evidence=null){
   need(db.prepare("UPDATE fixed_campaign_reconcile_attempt SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'stale reconcile attempt')
   need(db.prepare('UPDATE fixed_campaign_reconcile SET lease_id=NULL,status=?,next_at=?,evidence=?,accepted_attempt=? WHERE campaign=? AND lease_id=?').run(status,next,evidence?JSON.stringify(evidence):null,evidence?l.id:null,q.campaign,l.id).changes===1,'stale reconcile lease')
 }
 function claimReconcile(id){return tx(()=>{
   let q=reconcileRow(id)
   const e=reconcileBinding(id,q)
   if(!e)return {status:'ineligible'}
   retainedReconcileEvidence(q,e)
   if(q.status!=='pending')return {status:q.status}
   const t=now()
   if(q.lease_id){
     const l=reconcileAttempt(q.lease_id)
     need(l?.campaign===id&&l.outcome==='active'&&l.ordinal===q.claims,'invalid reconcile lease')
     if(t<l.expires)return {status:'busy',nextAt:l.expires}
     releaseReconcile(q,l,'expired',q.claims===2?'reconcile-unknown':'pending',l.expires+retryDelay(l.ordinal));q=reconcileRow(id)
   }
   if(q.status!=='pending')return {status:q.status}
   if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
   need(q.claims<2,'reconcile budget exceeded')
   const l={id:randomUUID(),campaign:id,ordinal:q.claims+1,expires:t+config().lease_ms}
   db.prepare('INSERT INTO fixed_campaign_reconcile_attempt(id,campaign,owner,ordinal,expires) VALUES(?,?,?,?,?)').run(l.id,id,owner,l.ordinal,l.expires)
   db.prepare('UPDATE fixed_campaign_reconcile SET claims=claims+1,lease_id=? WHERE campaign=?').run(l.id,id)
   return {status:'claimed',lease:l,target:e.target}
 })}
 function reconcileObservation(e,receipt,nonce){
   const v=verifiedGuardRepairStatusReceipt(group,pin,e.target,receipt,nonce)
   if(!v||v.manifestHash!==e.intent.ticket.value.successor||!same(v.tip,e.end)||!same(v.anchor,e.anchor)||!['partial','eligible','pending'].includes(v.status))return null
   return same(e.end,e.anchor)?'goal-observed':'page-observed'
 }
 function settleReconcile(id,l,receipt){return tx(()=>{
   const q=reconcileRow(id),a=reconcileAttempt(l.id),t=now(),e=reconcileBinding(id,q)
   if(!e||q.status!=='pending'||q.lease_id!==l.id||q.claims!==l.ordinal||a?.campaign!==id||a.owner!==owner||a.ordinal!==l.ordinal||a.expires!==l.expires||a.outcome!=='active'||t>=a.expires)return {status:'stale-lease'}
   const observed=reconcileObservation(e,receipt,l.id),status=observed??(q.claims===2?'reconcile-unknown':'pending')
   releaseReconcile(q,l,observed?'confirmed':'unknown',status,observed?0:t+retryDelay(l.ordinal),observed?receipt:null)
   return {status}
 })}
 async function runCampaignReconcile(id,urls,key){
   if(!validUrls(urls))return {status:'rejected'}
   const c=claimReconcile(id)
   if(c.status!=='claimed')return c
   // Only this signed read-only status RPC is used, even if the remote
   // Witness has a prepared but unconfirmed intent. Never recover/apply.
   return settleReconcile(id,c.lease,await guardRepairStatusReceipt(urls[c.target],group,pin,key,c.target,c.lease.id))
 }
 function retainedReconcileEvidence(q,e){
   const evidence=q.evidence?JSON.parse(q.evidence):null,accepted=q.accepted_attempt?reconcileAttempt(q.accepted_attempt):null
   if(['page-observed','goal-observed'].includes(q.status)){
     need(!q.lease_id&&accepted?.campaign===q.campaign&&accepted.outcome==='confirmed'&&accepted.ordinal===q.claims&&reconcileObservation(e,evidence,accepted.id)===q.status,'invalid retained reconciliation evidence')
   }else need(q.evidence===null&&q.accepted_attempt===null&&(q.status!=='reconcile-unknown'||q.claims===2&&!q.lease_id),'unexpected reconciliation evidence')
   return evidence
 }
 function auditCampaignReconcile(id){return tx(()=>{
   const q=reconcileRow(id)
   if(!q)return null
   const e=reconcileBinding(id,q)
   if(!e)return {status:'ineligible'}
   const t=now(),l=q.lease_id?reconcileAttempt(q.lease_id):null,evidence=retainedReconcileEvidence(q,e)
   return {status:q.status,originalHash:q.original_hash,intent:q.intent,claims:q.claims,now:t,nextAt:q.next_at,lease:l?{ordinal:l.ordinal,expires:l.expires}:null,evidence,attempts:db.prepare('SELECT ordinal,outcome FROM fixed_campaign_reconcile_attempt WHERE campaign=? ORDER BY ordinal').all(id)}
 })}
 // Only an intact V50 goal-observed row may request V51 readiness.
 // Neither export nor check modifies original or reconciliation claims.
 function campaignGoalProof(id){return tx(()=>{
   const q=reconcileRow(id),e=reconcileBinding(id,q)
   if(!e||q.status!=='goal-observed')return null
   return {campaign:id,originalHash:q.original_hash,intent:e.intent,evidence:retainedReconcileEvidence(q,e)}
 })}
 async function checkCampaignReadiness(id,url,key){
   const proof=campaignGoalProof(id)
   if(!proof)return {status:'ineligible'}
   if(!retainedReadinessPin(db,group,pin,readinessPin))return {status:'readiness-disabled'}
   const r=await campaignReadinessCall(url,group,pin,readinessPin,key,proof)
   // Recheck original immutable binding and the same verified historical
   // receipt after the remote diagnostic, without promoting any local row.
   const after=campaignGoalProof(id)
   return after&&same(proof,after)&&retainedReadinessPin(db,group,pin,readinessPin)?r:{status:'ineligible'}
 }
 return {enqueue,run,audit,enrollCampaign,runCampaign,auditCampaign,auditLease,advanceClock,enrollCampaignReconcile,runCampaignReconcile,auditCampaignReconcile,campaignGoalProof,checkCampaignReadiness,close:()=>db.close()}
}
