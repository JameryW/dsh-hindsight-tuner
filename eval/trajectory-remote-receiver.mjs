/** Separate SQLite receiver. Fence + current visibility change are one local
 * transaction; immutable effects are historical, never a current permission.
 * Weak modes are explicitly negative-control receivers, not deployment modes. */
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {sign,verify,fenceBody,deliveryBody,receiptBody,bindingBody,exact,str,need} from './trajectory-remote-wire.mjs'
import {MAX_REMOTE_ATTEMPTS} from './trajectory-remote-dispatch-state.mjs'
export function initializeRemoteReceiver(path,bootstrap,{mode='coordinated',managed=false}={}){
 need((!managed||mode==='coordinated')&&fenceBody(bootstrap)&&bootstrap.epoch===1&&['coordinated','async-watermark','idempotency-only'].includes(mode),'invalid bootstrap')
 const db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL, namespace TEXT NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL, source_hash TEXT NOT NULL, current_commit TEXT REFERENCES effects(commit_id));
    CREATE TABLE effects(commit_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, envelope_hash TEXT NOT NULL, body TEXT NOT NULL, ack TEXT NOT NULL);`)
   db.prepare('INSERT INTO state VALUES(1,?,?,?,?,?,NULL)').run(mode,bootstrap.namespace,bootstrap.epoch,bootstrap.token,bootstrap.sourceHash)
   if(managed)db.exec(`CREATE TABLE dispatch_seals(epoch INTEGER PRIMARY KEY, commit_id TEXT NOT NULL UNIQUE, binding_hash TEXT NOT NULL, ack TEXT NOT NULL);`)
 }finally{db.close()}
}
export function openRemoteReceiver(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
 const managed=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dispatch_seals'").get()
 const state=()=>db.prepare('SELECT * FROM state').get()
 const refuse=reason=>({status:'rejected',reason})
 function fence(msg){
   if(!verify(key,msg,'fence')||!fenceBody(msg.body))return refuse('invalid-fence')
   const b=msg.body
   return tx(()=>{
     const s=state()
     if(b.namespace!==s.namespace)return refuse('wrong-namespace')
     if(b.epoch<s.epoch)return refuse('old-fence')
     if(b.epoch===s.epoch){
       if(b.token!==s.token||b.sourceHash!==s.source_hash)return refuse('fence-conflict')
       return {status:'idempotent',ack:sign(key,'fence-ack',b)}
     }
     if(b.epoch!==s.epoch+1)return refuse('fence-gap')
     // Weak idempotency control ignores invalidation by design; async mode
     // advances only when its independently delayed message actually arrives.
     db.prepare('UPDATE state SET epoch=?,token=?,source_hash=?,current_commit=CASE WHEN mode=\'idempotency-only\' THEN current_commit ELSE NULL END').run(b.epoch,b.token,b.sourceHash)
     return {status:'fenced',ack:sign(key,'fence-ack',b)}
   })
 }
 // All managed operations check the installed epoch before consulting either
 // historical receipts or a no-effect seal. The seal shares the effect txn.
 const matches=(s,b)=>b.namespace===s.namespace&&b.epoch===s.epoch&&b.token===s.token&&b.sourceHash===s.source_hash
 const sealFor=e=>managed?db.prepare('SELECT * FROM dispatch_seals WHERE epoch=?').get(e):null
 function applyBody(b){
   return tx(()=>{
     const s=state()
     if(b.namespace!==s.namespace)return refuse('wrong-namespace')
     if(s.mode!=='idempotency-only'&&!matches(s,b))return refuse('epoch-or-fence-mismatch')
     if(sealFor(b.epoch))return refuse('epoch-sealed')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior)return prior.envelope_hash===digest(b)?{status:'idempotent',ack:JSON.parse(prior.ack)}:refuse('idempotency-conflict')
     if(s.mode!=='idempotency-only'&&s.current_commit!==null)return refuse('epoch-already-has-effect')
     const ack=sign(key,'delivery-ack',receiptBody(b))
     db.prepare('INSERT INTO effects VALUES(?,?,?,?,?)').run(b.commitId,b.epoch,digest(b),JSON.stringify(b),JSON.stringify(ack))
     db.prepare('UPDATE state SET current_commit=?').run(b.commitId)
     return {status:'applied',ack}
   })
 }
 function deliver(msg){
   if(managed)return refuse('managed-delivery-required')
   if(!verify(key,msg,'delivery')||!deliveryBody(msg.body))return refuse('invalid-delivery')
   return applyBody(msg.body)
 }
 function dispatch(msg){
   if(!managed||!verify(key,msg,'dispatch-delivery')||!exact(msg.body,['delivery','attemptId','ordinal'])||!deliveryBody(msg.body.delivery)||!str(msg.body.attemptId)||!Number.isSafeInteger(msg.body.ordinal)||msg.body.ordinal<1||msg.body.ordinal>MAX_REMOTE_ATTEMPTS)return refuse('invalid-dispatch')
   return applyBody(msg.body.delivery)
 }
 function lookupOrSeal(msg,seal){
   if(!managed||!verify(key,msg,seal?'dispatch-seal':'dispatch-lookup')||!exact(msg.body,['binding','attemptId'])||!str(msg.body.attemptId)||!bindingBody(msg.body.binding))return refuse('invalid-reconciliation')
   const b=msg.body.binding
   return tx(()=>{
     const s=state();if(!matches(s,b))return refuse('epoch-or-fence-mismatch')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior){
       const ack=JSON.parse(prior.ack)
       return verify(key,ack,'delivery-ack')&&digest(ack.body)===digest(b)&&s.current_commit===b.commitId?{status:'existing',ack}:refuse('receipt-conflict')
     }
     const closed=sealFor(b.epoch)
     if(closed)return closed.commit_id===b.commitId&&closed.binding_hash===digest(b)?{status:'sealed',ack:JSON.parse(closed.ack)}:refuse('seal-conflict')
     if(s.current_commit!==null)return refuse('epoch-already-has-effect')
     if(!seal)return {status:'absent',ack:sign(key,'dispatch-absent',b)}
     const ack=sign(key,'dispatch-exhausted',b)
     db.prepare('INSERT INTO dispatch_seals VALUES(?,?,?,?)').run(b.epoch,b.commitId,digest(b),JSON.stringify(ack))
     return {status:'sealed',ack}
   })
 }
 const lookup=msg=>lookupOrSeal(msg,false),seal=msg=>lookupOrSeal(msg,true)
 function audit(){return tx(()=>{
   const s=state(),row=s.current_commit&&db.prepare('SELECT body FROM effects WHERE commit_id=?').get(s.current_commit)
   return {epoch:s.epoch,current:row?JSON.parse(row.body):null,effects:db.prepare('SELECT count(*) AS n FROM effects').get().n,...(managed?{seals:db.prepare('SELECT count(*) AS n FROM dispatch_seals').get().n}: {})}
 })}
 return {fence,deliver,dispatch,lookup,seal,audit,close:()=>db.close()}
}
