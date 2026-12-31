/** V44 explicit, durable bounded recovery of a single already-prepared page.
 * Jobs are not effect permits. Expiry and exhaustion never prove a failure
 * or undo a page. An exact ticket prevents a stale worker recovering another
 * intent. The job database must be retained independently across restarts. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {need,hash,str} from './trajectory-remote-wire.mjs'
import {quorumGuardPin,recoveryTicketTarget} from './trajectory-group-destination-guard.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {retryDelay,validLeaseMs} from './trajectory-remote-dispatch-state.mjs'
export const MAX_RECOVERY_CLAIMS=3
export const MAX_RECOVERY_RECONCILE_CLAIMS=2
// Separate, additive ledger. Original V44 terminal rows are immutable;
// a reconciliation observes rather than spends another recovery permit.
const reconcileSchema=`
 CREATE TABLE IF NOT EXISTS recovery_reconciles(job TEXT PRIMARY KEY,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 2),next_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ready-after-reconcile','partial-after-reconcile','reconcile-unknown')),evidence TEXT);
 CREATE TABLE IF NOT EXISTS recovery_reconcile_attempts(id TEXT PRIMARY KEY,job TEXT NOT NULL,ordinal INTEGER NOT NULL,owner TEXT NOT NULL,issued INTEGER NOT NULL,expires INTEGER NOT NULL,outcome TEXT NOT NULL,UNIQUE(job,ordinal));
`
export function initializeGuardRecoveryJobs(path,group,pin,{clock='manual',leaseMs=10000}={}){
 need(quorumGuardPin(group)&&admissionPin(pin)&&['manual','wall'].includes(clock)&&validLeaseMs(leaseMs),'invalid recovery job config')
 const db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
     CREATE TABLE recovery_config(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL,mode TEXT NOT NULL,highwater INTEGER NOT NULL,lease_ms INTEGER NOT NULL);
     CREATE TABLE recovery_jobs(id TEXT PRIMARY KEY,ticket TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0 CHECK(claims BETWEEN 0 AND 3),next_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ready-at-check','partial-at-check','budget-unknown')),evidence TEXT);
     CREATE TABLE recovery_attempts(id TEXT PRIMARY KEY,job TEXT NOT NULL,ordinal INTEGER NOT NULL,owner TEXT NOT NULL,issued INTEGER NOT NULL,expires INTEGER NOT NULL,outcome TEXT NOT NULL,UNIQUE(job,ordinal));
   `)
   db.prepare('INSERT INTO recovery_config VALUES(1,?,?,?,?)').run(digest({group,pin}),clock,clock==='manual'?0:Date.now(),leaseMs);db.exec('COMMIT')
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}finally{db.close()}
}
export function openGuardRecoveryJobs(path,group,pin){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
 const config=()=>db.prepare('SELECT * FROM recovery_config').get()
 try{need(config()?.binding===digest({group,pin}),'recovery job binding mismatch');db.exec('BEGIN IMMEDIATE;'+reconcileSchema+'COMMIT')}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 const row=id=>db.prepare('SELECT * FROM recovery_jobs WHERE id=?').get(id)
 const lease=id=>db.prepare('SELECT * FROM recovery_attempts WHERE id=?').get(id)
 function now(){const c=config(),t=c.mode==='manual'?c.highwater:Math.max(c.highwater,Date.now());need(Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-100000,'recovery clock overflow');if(t!==c.highwater)db.prepare('UPDATE recovery_config SET highwater=?').run(t);return t}
 function advance(ms){return tx(()=>{const c=config(),t=c.highwater+ms;need(c.mode==='manual'&&Number.isSafeInteger(ms)&&ms>=0&&Number.isSafeInteger(t)&&t<=Number.MAX_SAFE_INTEGER-100000,'invalid recovery clock advance');db.prepare('UPDATE recovery_config SET highwater=?').run(t);return t})}
 function enqueue(ticket){
   const p=recoveryTicketTarget(group,pin,ticket)
   if(!p)return {status:'rejected'}
   const id=digest(ticket)
   return tx(()=>{const q=row(id);if(q)return {status:'existing',id};db.prepare('INSERT INTO recovery_jobs(id,ticket) VALUES(?,?)').run(id,JSON.stringify(ticket));return {status:'enqueued',id}})
 }
 function release(q,l,outcome,status,next,evidence=null){
   need(db.prepare("UPDATE recovery_attempts SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'stale recovery attempt')
   need(db.prepare('UPDATE recovery_jobs SET status=?,next_at=?,lease_id=NULL,evidence=? WHERE id=? AND lease_id=?').run(status,next,evidence===null?null:JSON.stringify(evidence),q.id,l.id).changes===1,'stale recovery job')
 }
 function claim(id,owner){
   need(hash(id)&&str(owner),'invalid recovery claim')
   return tx(()=>{
     const t=now();let q=row(id);if(!q)return {status:'rejected'}
     if(q.status!=='pending')return {status:q.status}
     if(q.lease_id){const l=lease(q.lease_id);need(l?.outcome==='active'&&l.job===id,'invalid recovery lease');if(t<l.expires)return {status:'busy',nextAt:l.expires}
       release(q,l,'expired',q.claims>=MAX_RECOVERY_CLAIMS?'budget-unknown':'pending',l.expires+retryDelay(l.ordinal));q=row(id)}
     if(q.status!=='pending')return {status:q.status}
     if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
     need(q.claims<MAX_RECOVERY_CLAIMS,'recovery claim bound exceeded')
     const ticket=JSON.parse(q.ticket),p=recoveryTicketTarget(group,pin,ticket);need(p&&digest(ticket)===id,'corrupt recovery ticket')
     const l={id:randomUUID(),ordinal:q.claims+1,owner,expires:t+config().lease_ms}
     db.prepare('INSERT INTO recovery_attempts VALUES(?,?,?,?,?,?,?)').run(l.id,id,l.ordinal,owner,t,l.expires,'active')
     db.prepare('UPDATE recovery_jobs SET claims=claims+1,lease_id=? WHERE id=?').run(l.id,id)
     return {status:'claimed',ticket,lease:l}
   })
 }
 function finish(id,owner,leaseId,evidence){
   return tx(()=>{
     const t=now(),q=row(id),l=lease(leaseId)
     if(!q||q.status!=='pending'||q.lease_id!==leaseId||l?.owner!==owner||l.job!==id||l.outcome!=='active'||t>=l.expires)return {status:'stale-lease'}
     const ticket=JSON.parse(q.ticket)
     const final=evidence&&evidence.manifestHash===ticket.value.successor&&['ready','target-partial'].includes(evidence.readiness)?evidence.readiness==='ready'?'ready-at-check':'partial-at-check':null
     const status=final??(q.claims>=MAX_RECOVERY_CLAIMS?'budget-unknown':'pending'),next=final?t:t+retryDelay(l.ordinal)
     release(q,l,final??'unknown',status,next,final?evidence:null)
     return status==='pending'?{status:'retry',nextAt:next}:{status}
   })
 }
 function audit(id){return tx(()=>{const t=now(),q=row(id);if(!q)return null;const l=q.lease_id?lease(q.lease_id):null;return {status:q.status,claims:q.claims,now:t,nextAt:q.next_at,lease:l?{ordinal:l.ordinal,owner:l.owner,expires:l.expires}:null,evidence:q.evidence?JSON.parse(q.evidence):null,attempts:db.prepare('SELECT ordinal,outcome FROM recovery_attempts WHERE job=? ORDER BY ordinal').all(id)}})}
 const reconcileRow=id=>db.prepare('SELECT * FROM recovery_reconciles WHERE job=?').get(id)
 const reconcileLease=id=>db.prepare('SELECT * FROM recovery_reconcile_attempts WHERE id=?').get(id)
 function reconciliationTicket(id){
   const original=row(id)
   if(!original||original.status!=='budget-unknown'||original.claims!==MAX_RECOVERY_CLAIMS||original.lease_id!==null||original.evidence!==null)return null
   const ticket=JSON.parse(original.ticket)
   need(recoveryTicketTarget(group,pin,ticket)&&digest(ticket)===id,'corrupt reconciliation ticket')
   return ticket
 }
 function releaseReconcile(q,l,outcome,status,next,evidence=null){
   need(db.prepare("UPDATE recovery_reconcile_attempts SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'stale reconciliation attempt')
   need(db.prepare('UPDATE recovery_reconciles SET status=?,next_at=?,lease_id=NULL,evidence=? WHERE job=? AND lease_id=?').run(status,next,evidence===null?null:JSON.stringify(evidence),q.job,l.id).changes===1,'stale reconciliation job')
 }
 function claimReconcile(id,owner){
   need(hash(id)&&str(owner),'invalid reconciliation claim')
   return tx(()=>{
     const ticket=reconciliationTicket(id)
     if(!ticket)return {status:'not-budget-unknown'}
     const t=now()
     db.prepare('INSERT OR IGNORE INTO recovery_reconciles(job) VALUES(?)').run(id)
     let q=reconcileRow(id)
     if(q.status!=='pending')return {status:q.status}
     if(q.lease_id){
       const l=reconcileLease(q.lease_id);need(l?.outcome==='active'&&l.job===id,'invalid reconciliation lease')
       if(t<l.expires)return {status:'busy',nextAt:l.expires}
       releaseReconcile(q,l,'expired',q.claims>=MAX_RECOVERY_RECONCILE_CLAIMS?'reconcile-unknown':'pending',l.expires+retryDelay(l.ordinal));q=reconcileRow(id)
     }
     if(q.status!=='pending')return {status:q.status}
     if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
     need(q.claims<MAX_RECOVERY_RECONCILE_CLAIMS,'reconciliation claim bound exceeded')
     const l={id:randomUUID(),ordinal:q.claims+1,owner,expires:t+config().lease_ms}
     db.prepare('INSERT INTO recovery_reconcile_attempts VALUES(?,?,?,?,?,?,?)').run(l.id,id,l.ordinal,owner,t,l.expires,'active')
     db.prepare('UPDATE recovery_reconciles SET claims=claims+1,lease_id=? WHERE job=?').run(l.id,id)
     return {status:'claimed',ticket,lease:l}
   })
 }
 function finishReconcile(id,owner,leaseId,evidence){
   return tx(()=>{
     const t=now(),q=reconcileRow(id),l=reconcileLease(leaseId),ticket=reconciliationTicket(id)
     if(!ticket||!q||q.status!=='pending'||q.lease_id!==leaseId||l?.owner!==owner||l.job!==id||l.outcome!=='active'||t>=l.expires)return {status:'stale-lease'}
     const final=evidence&&evidence.manifestHash===ticket.value.successor&&['ready','target-partial'].includes(evidence.readiness)?evidence.readiness==='ready'?'ready-after-reconcile':'partial-after-reconcile':null
     const status=final??(q.claims>=MAX_RECOVERY_RECONCILE_CLAIMS?'reconcile-unknown':'pending'),next=final?t:t+retryDelay(l.ordinal)
     releaseReconcile(q,l,final??'unknown',status,next,final?evidence:null)
     return status==='pending'?{status:'retry',nextAt:next}:{status}
   })
 }
 function reconcileAudit(id){return tx(()=>{const t=now(),q=reconcileRow(id);if(!q)return null;const l=q.lease_id?reconcileLease(q.lease_id):null;return {status:q.status,claims:q.claims,now:t,nextAt:q.next_at,lease:l?{ordinal:l.ordinal,owner:l.owner,expires:l.expires}:null,evidence:q.evidence?JSON.parse(q.evidence):null,attempts:db.prepare('SELECT ordinal,outcome FROM recovery_reconcile_attempts WHERE job=? ORDER BY ordinal').all(id)}})}
 return {enqueue,claim,finish,audit,claimReconcile,finishReconcile,reconcileAudit,advance,close:()=>db.close()}
}
