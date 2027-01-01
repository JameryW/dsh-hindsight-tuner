// V47 explicit one-page caller ledger. One initial apply, at most two exact
// recovery claims. A consumed claim is never refunded after a crash.
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
import {quorumGuardPin} from './trajectory-guard-repair-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {fixedIntentTarget,applyFixedGuardIntent,recoverExactGuardTicket,guardRepairStatus} from './trajectory-group-destination-guard.mjs'

export function openFixedGuardIntents(path,group,pin){
 need(quorumGuardPin(group)&&admissionPin(pin),'invalid fixed intent binding')
 const db=new DatabaseSync(path)
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
   tx(()=>{
     db.exec(`CREATE TABLE IF NOT EXISTS fixed_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS fixed_intent(id TEXT PRIMARY KEY,target TEXT NOT NULL,predecessor TEXT NOT NULL,intent TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 3),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','page-confirmed','budget-unknown')),UNIQUE(target,predecessor));`)
     db.prepare('INSERT OR IGNORE INTO fixed_binding VALUES(1,?)').run(digest({group,pin}))
     need(db.prepare('SELECT binding FROM fixed_binding WHERE singleton=1').get()?.binding===digest({group,pin}),'fixed intent binding mismatch')
   })
 }catch(e){db.close();throw e}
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
     if(q.claims===3){db.prepare("UPDATE fixed_intent SET status='budget-unknown' WHERE id=?").run(id);return {status:'budget-unknown'}}
     const ordinal=q.claims+1
     db.prepare('UPDATE fixed_intent SET claims=? WHERE id=?').run(ordinal,id)
     return {status:'claimed',ordinal,intent}
   })
 }
 function settle(id,ordinal,confirmed){
   return tx(()=>{
     const q=row(id)
     if(!q||q.status!=='pending'||q.claims!==ordinal)return {status:'stale-claim'}
     const status=confirmed?'page-confirmed':ordinal===3?'budget-unknown':'pending'
     db.prepare('UPDATE fixed_intent SET status=? WHERE id=?').run(status,id)
     return {status}
   })
 }
 async function run(id,urls,key){
   if(!Array.isArray(urls)||urls.length!==4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return {status:'rejected'}
   const c=claim(id)
   if(c.status!=='claimed')return c
   const {intent,ordinal}=c,t=intent.ticket.value,i=group.replicas.findIndex(p=>p.id===t.targetId)
   if(ordinal===1)await applyFixedGuardIntent(urls[i],group,pin,key,intent)
   else await recoverExactGuardTicket(urls[i],group,pin,key,intent.ticket)
   // A response can be lost after the effect or after Witness confirmation.
   // Read-only fresh status must name the exact successor, not a later tip.
   const s=await guardRepairStatus(urls[i],group,pin,key,i)
   const confirmed=s?.manifestHash===t.successor&&digest(s.anchor)===digest(intent.challenge.value.anchor)&&['partial','eligible','pending'].includes(s.status)
   return settle(id,ordinal,confirmed)
 }
 function audit(id){const q=row(id);if(!q)return null;const t=checked(q).ticket.value;return {status:q.status,claims:q.claims,predecessor:t.predecessor,successor:t.successor,target:t.targetId}}
 return {enqueue,run,audit,close:()=>db.close()}
}
