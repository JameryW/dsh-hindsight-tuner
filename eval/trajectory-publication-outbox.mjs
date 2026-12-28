/** V21 local transactional outbox + independently invoked fenced receiver.
 * Both authority and sink live in the same SQLite transactional domain.
 * An arbitrary remote receiver cannot be made current-safe by prechecking
 * at the sender: that requires a destination-side fence / transaction. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},exact=(x,k)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===k.slice().sort().join(',')
export const MAX_DISPATCH_ATTEMPTS=3
export function openOutbox(path){
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
 const lookup=id=>db.prepare('SELECT o.*,c.result,c.session,c.read_id,a.epoch AS active_epoch,a.current_commit,s.source_hash,s.source,r.session AS read_session,r.purpose,r.epoch AS read_epoch,r.source_hash AS read_hash FROM outbox o JOIN commits c ON c.id=o.commit_id JOIN authority a ON a.singleton=1 JOIN snapshots s ON s.epoch=o.epoch JOIN reads r ON r.id=c.read_id WHERE o.commit_id=?').get(id)
 const active=o=>!!o&&o.epoch===o.active_epoch&&o.commit_id===o.current_commit&&o.read_epoch===o.epoch&&o.read_hash===o.source_hash&&o.read_session===o.session&&o.purpose==='current'&&digest(JSON.parse(o.result))===o.result_hash
 const refusal=reason=>({status:'rejected',reason})
 const effect=id=>db.prepare('SELECT * FROM receiver_effects WHERE commit_id=?').get(id)
 function receipt(e){return {commitId:e.commit_id,epoch:e.epoch,resultHash:e.result_hash,receiptId:e.receipt_id}}
 const matches=(e,o)=>e&&e.epoch===o.epoch&&e.result_hash===o.result_hash&&digest(JSON.parse(e.result))===o.result_hash
 /** Claim is durable, but not a delivery permission: receiver rechecks. */
 function claim(commitId){
   return tx(()=>{
     const o=lookup(commitId);if(!active(o)||o.status==='revoked')return refusal('stale-or-unknown')
     if(o.status==='delivered')return {status:'delivered'}
     if(o.status==='exhausted')return refusal('attempts-exhausted')
     if(o.attempts>=MAX_DISPATCH_ATTEMPTS){
       const e=effect(commitId)
       // A crash after apply may consume all dispatch attempts. Reconcile an
       // existing immutable receiver receipt, never create a new side effect.
       if(matches(e,o))return {status:'reconcile',receipt:receipt(e)}
       db.prepare("UPDATE outbox SET status='exhausted' WHERE commit_id=?").run(commitId);return refusal('attempts-exhausted')
     }
     const token=randomUUID(),ordinal=o.attempts+1
     db.prepare('INSERT INTO dispatch_attempts VALUES(?,?,?)').run(token,commitId,ordinal)
     db.prepare('UPDATE outbox SET attempts=? WHERE commit_id=?').run(ordinal,commitId)
     return {status:'claimed',envelope:{commitId,epoch:o.epoch,resultHash:o.result_hash,attemptId:token,result:JSON.parse(o.result)}}
   })
 }
 /** Receiver-side version/receipt fence is in the same transaction as its
  * effect. Separate processes may race; duplicate token/claims do not duplicate
  * the effect. Returning a receipt is not the dispatcher acknowledgement. */
 function apply(envelope){
   if(!exact(envelope,['commitId','epoch','resultHash','attemptId','result']))return refusal('invalid-envelope')
   return tx(()=>{
     const o=lookup(envelope.commitId),t=db.prepare('SELECT * FROM dispatch_attempts WHERE id=?').get(envelope.attemptId)
     if(!o||!t||t.commit_id!==envelope.commitId||o.epoch!==envelope.epoch||o.result_hash!==envelope.resultHash||digest(envelope.result)!==o.result_hash)return refusal('unbound-envelope')
     if(!active(o)||o.status==='revoked')return refusal('stale-or-unknown')
     if(o.status==='exhausted')return refusal('attempts-exhausted')
     const e=effect(o.commit_id)
     if(e){need(matches(e,o),'receiver effect mismatch');return {status:'idempotent',receipt:receipt(e)}}
     need(o.status==='pending','invalid receiver state')
     const id=randomUUID()
     db.prepare('INSERT INTO receiver_effects VALUES(?,?,?,?,?)').run(o.commit_id,o.epoch,o.result_hash,o.result,id)
     db.prepare('UPDATE receiver_current SET commit_id=? WHERE singleton=1').run(o.commit_id)
     return {status:'applied',receipt:{commitId:o.commit_id,epoch:o.epoch,resultHash:o.result_hash,receiptId:id}}
   })
 }
 function acknowledge(r){
   if(!exact(r,['commitId','epoch','resultHash','receiptId']))return refusal('invalid-receipt')
   return tx(()=>{
     const o=lookup(r.commitId),e=effect(r.commitId)
     if(!o||!matches(e,o)||digest(receipt(e))!==digest(r))return refusal('unbound-receiver-receipt')
     if(!active(o)||o.status==='revoked')return refusal('stale-or-unknown')
     if(o.status==='delivered')return {status:'idempotent'}
     if(o.status!=='pending')return refusal('not-pending')
     db.prepare("UPDATE outbox SET status='delivered' WHERE commit_id=?").run(r.commitId)
     return {status:'acknowledged'}
   })
 }
 /** Current sink view is one point-in-time read, not a future publish permit. */
 function current(){
   const e=db.prepare('SELECT e.*,a.epoch AS active_epoch,a.current_commit,o.status,c.result_hash AS commit_hash FROM receiver_current x JOIN receiver_effects e ON e.commit_id=x.commit_id JOIN authority a ON a.singleton=1 JOIN outbox o ON o.commit_id=e.commit_id JOIN commits c ON c.id=e.commit_id WHERE x.singleton=1').get()
   if(!e||e.active_epoch!==e.epoch||e.current_commit!==e.commit_id||e.status==='revoked'||e.result_hash!==e.commit_hash||digest(JSON.parse(e.result))!==e.result_hash)return null
   return {commitId:e.commit_id,epoch:e.epoch,result:JSON.parse(e.result),scope:'current-receiver'}
 }
 function inspect(commitId){
   const o=lookup(commitId),e=effect(commitId)
   if(!o)return null
   return {commitId,epoch:o.epoch,activeEpoch:o.active_epoch,sourceHash:o.source_hash,readId:o.read_id,session:o.session,status:o.status,attempts:o.attempts,resultHash:o.result_hash,receiverEffect:!!e,receiverReceipt:e?receipt(e):null,source:JSON.parse(o.source),result:JSON.parse(o.result),current:current()}
 }
 return {claim,apply,acknowledge,current,inspect,close:()=>db.close()}
}
