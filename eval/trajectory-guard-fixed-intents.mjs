// V47 explicit one-page caller ledger. One initial apply, at most two exact
// recovery claims. A consumed claim is never refunded after a crash.
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {need,hash,exact} from './trajectory-remote-wire.mjs'
import {quorumGuardPin,GUARD_REPAIR_PAGE_ROWS} from './trajectory-guard-repair-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {fixedIntentTarget,applyFixedGuardIntent,recoverExactGuardTicket,guardRepairStatus,previewFixedGuardIntent} from './trajectory-group-destination-guard.mjs'

import {tipShape} from './trajectory-guard-prefix-index.mjs'
export const MAX_FIXED_CAMPAIGN_PAGES=8
const MAX_PREVIEW_CLAIMS=2
const same=(a,b)=>digest(a)===digest(b)
const validUrls=urls=>Array.isArray(urls)&&urls.length===4&&new Set(urls.filter(Boolean)).size===urls.filter(Boolean).length
const goalShape=g=>exact(g,['manifestHash','anchor'])&&hash(g.manifestHash)&&tipShape(g.anchor)
export function openFixedGuardIntents(path,group,pin){
 need(quorumGuardPin(group)&&admissionPin(pin),'invalid fixed intent binding')
 const db=new DatabaseSync(path)
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
   tx(()=>{
     db.exec(`CREATE TABLE IF NOT EXISTS fixed_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS fixed_intent(id TEXT PRIMARY KEY,target TEXT NOT NULL,predecessor TEXT NOT NULL,intent TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 3),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','page-confirmed','budget-unknown')),UNIQUE(target,predecessor));
     CREATE TABLE IF NOT EXISTS fixed_campaign(id TEXT PRIMARY KEY,target TEXT NOT NULL,start_manifest TEXT NOT NULL,start_tip TEXT NOT NULL,anchor TEXT NOT NULL,expected_manifest TEXT NOT NULL,expected_tip TEXT NOT NULL,page_limit INTEGER NOT NULL CHECK(page_limit BETWEEN 1 AND 8),pages INTEGER NOT NULL DEFAULT 0 CHECK(pages BETWEEN 0 AND 8),previews INTEGER NOT NULL DEFAULT 0 CHECK(previews BETWEEN 0 AND 2),preview_total INTEGER NOT NULL DEFAULT 0 CHECK(preview_total BETWEEN 0 AND 16),active_intent TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','goal-confirmed','budget-unknown')),UNIQUE(target,start_manifest));
     CREATE TABLE IF NOT EXISTS fixed_campaign_page(campaign TEXT NOT NULL,ordinal INTEGER NOT NULL,intent TEXT NOT NULL UNIQUE,PRIMARY KEY(campaign,ordinal));`)
     db.prepare('INSERT OR IGNORE INTO fixed_binding VALUES(1,?)').run(digest({group,pin}))
     need(db.prepare('SELECT binding FROM fixed_binding WHERE singleton=1').get()?.binding===digest({group,pin}),'fixed intent binding mismatch')
   })
 }catch(e){db.close();throw e}
 const campaign=id=>db.prepare('SELECT * FROM fixed_campaign WHERE id=?').get(id)
 const linked=id=>db.prepare('SELECT campaign,ordinal FROM fixed_campaign_page WHERE intent=?').get(id)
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
 function claim(id){
   return tx(()=>{
     const q=row(id)
     if(!q)return {status:'rejected'}
     const intent=checked(q)
     if(q.status!=='pending')return {status:q.status}
     if(q.claims===3){db.prepare("UPDATE fixed_intent SET status='budget-unknown' WHERE id=?").run(id);settleCampaign(id,false);return {status:'budget-unknown'}}
     const ordinal=q.claims+1
     db.prepare('UPDATE fixed_intent SET claims=? WHERE id=?').run(ordinal,id)
     return {status:'claimed',ordinal,intent}
   })
 }
 function settle(id,ordinal,observation){
   return tx(()=>{
     const q=row(id)
     if(!q||q.status!=='pending'||q.claims!==ordinal)return {status:'stale-claim'}
     const intent=checked(q),t=intent.ticket.value,link=linked(id),end=intent.votes[0].value.pageEnd
     const confirmed=observation?.manifestHash===t.successor&&same(observation.anchor,intent.challenge.value.anchor)&&['partial','eligible','pending'].includes(observation.status)&&(!link||same(observation.tip,end))
     const status=confirmed?'page-confirmed':ordinal===3?'budget-unknown':'pending'
     db.prepare('UPDATE fixed_intent SET status=? WHERE id=?').run(status,id)
     if(status!=='pending')settleCampaign(id,confirmed)
     return {status}
   })
 }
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
   return tx(()=>{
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
   })
 }
 function registerPage(id,claim,intent){
   return tx(()=>{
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
   })
 }
 // Explicit bounded step: one preview or one existing-page attempt. No
 // mutation in a preview invocation. No automatic loop or fresh goal adoption.
 async function runCampaign(id,urls,key){
   if(!validUrls(urls))return {status:'rejected'}
   const c=previewClaim(id)
   if(c.status==='page'){
     await run(c.intentId,urls,key)
     return {status:campaign(id).status}
   }
   if(c.status!=='preview')return c
   const target=group.replicas.findIndex(p=>p.id===c.target)
   const intent=await previewFixedGuardIntent(urls,group,pin,key,target,c.goal)
   return registerPage(id,c,intent)
 }
 function auditCampaign(id){
   return tx(()=>{
     const c=campaign(id)
     if(!c)return null
     const rows=db.prepare('SELECT ordinal,intent FROM fixed_campaign_page WHERE campaign=? ORDER BY ordinal').all(id)
     const records=rows.map(r=>({ordinal:r.ordinal,...audit(r.intent)}))
     return {status:c.status,target:c.target,startManifest:c.start_manifest,anchor:JSON.parse(c.anchor),expectedManifest:c.expected_manifest,expectedTip:JSON.parse(c.expected_tip),pageLimit:c.page_limit,pages:c.pages,previews:c.previews,previewClaims:c.preview_total,active:Boolean(c.active_intent),records}
   })
 }
 return {enqueue,run,audit,enrollCampaign,runCampaign,auditCampaign,close:()=>db.close()}
}
