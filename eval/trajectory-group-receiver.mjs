/** Independent durable receiver bound to one member incarnation.
 * A fresh member serves nothing; only authenticated source permits can
 * install an effect after a fence. Retirement is irreversible in this DB. */
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {sign,verify,str,need,exact} from './trajectory-remote-wire.mjs'
import {identity,keyHash,groupFence,groupDelivery,groupBinding,binding,groupReadChallenge} from './trajectory-group-wire.mjs'
import {MAX_REMOTE_ATTEMPTS} from './trajectory-remote-dispatch-state.mjs'
export function initializeGroupReceiver(path,{namespace,member,key,managed=false}){
 need(str(namespace)&&identity(member),'invalid receiver identity')
 const kh=keyHash(key),db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
   CREATE TABLE effects(commit_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL UNIQUE,envelope_hash TEXT NOT NULL,body TEXT NOT NULL,ack TEXT NOT NULL);
   CREATE TABLE state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),namespace TEXT NOT NULL,member TEXT NOT NULL,key_hash TEXT NOT NULL,epoch INTEGER NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('fresh','prepared','serving','retired')),fence TEXT,current_commit TEXT REFERENCES effects(commit_id));`)
   if(managed)db.exec(`CREATE TABLE group_seals(epoch INTEGER PRIMARY KEY,commit_id TEXT NOT NULL UNIQUE,binding_hash TEXT NOT NULL,ack TEXT NOT NULL);`)
   db.prepare("INSERT INTO state VALUES(1,?,?,?,0,'fresh',NULL,NULL)").run(namespace,member,kh)
 }finally{db.close()}
}
export function openGroupReceiver(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
 const state=()=>db.prepare('SELECT * FROM state').get()
 try{need(state()?.key_hash===keyHash(key),'receiver key mismatch')}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
 const managed=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_seals'").get()
 const reject=reason=>({status:'rejected',reason})
 function fence(msg){
   if(!verify(key,msg,'group-fence')||!groupFence(msg.body))return reject('invalid-fence')
   const b=msg.body
   return tx(()=>{
     const s=state()
     if(s.namespace!==b.namespace||s.member!==b.member)return reject('wrong-member')
     if(b.epoch===s.epoch&&s.fence&&digest(JSON.parse(s.fence))===digest(b))return {status:'idempotent',ack:sign(key,'group-fence-ack',b)}
     if(s.phase==='retired')return reject('retired')
     if(s.phase==='fresh'?(b.action!=='join'):(b.action==='join'||b.epoch!==s.epoch+1))return reject('fence-sequence')
     db.prepare('UPDATE state SET epoch=?,phase=?,fence=?,current_commit=NULL').run(b.epoch,b.action==='retire'?'retired':'prepared',JSON.stringify(b))
     return {status:'fenced',ack:sign(key,'group-fence-ack',b)}
   })
 }
 const matches=(s,b)=>{const f=s.fence?JSON.parse(s.fence):null;return f&&s.phase!=='retired'&&s.phase!=='fresh'&&['namespace','member','epoch','token','sourceHash','membersHash'].every(k=>b[k]===f[k])}
 const sealFor=e=>managed?db.prepare('SELECT * FROM group_seals WHERE epoch=?').get(e):null
 function applyBody(b){
   return tx(()=>{
     const s=state();if(!matches(s,b))return reject('member-or-fence-mismatch')
     if(sealFor(b.epoch))return reject('epoch-sealed')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior)return prior.envelope_hash===digest(b)&&s.current_commit===b.commitId?{status:'idempotent',ack:JSON.parse(prior.ack)}:reject('effect-conflict')
     if(s.current_commit!==null)return reject('epoch-already-has-effect')
     const ack=sign(key,'group-delivery-ack',binding(b))
     db.prepare('INSERT INTO effects VALUES(?,?,?,?,?)').run(b.commitId,b.epoch,digest(b),JSON.stringify(b),JSON.stringify(ack))
     db.prepare("UPDATE state SET phase='serving',current_commit=?").run(b.commitId)
     return {status:'applied',ack}
   })
 }
 function deliver(msg){
   if(managed)return reject('managed-group-delivery-required')
   if(!verify(key,msg,'group-delivery')||!groupDelivery(msg.body))return reject('invalid-delivery')
   return applyBody(msg.body)
 }
 function dispatch(msg){
   if(!managed||!verify(key,msg,'group-dispatch-delivery')||!exact(msg.body,['delivery','attemptId','ordinal'])||!groupDelivery(msg.body.delivery)||!str(msg.body.attemptId)||!Number.isSafeInteger(msg.body.ordinal)||msg.body.ordinal<1||msg.body.ordinal>MAX_REMOTE_ATTEMPTS)return reject('invalid-group-dispatch')
   return applyBody(msg.body.delivery)
 }
 function lookupOrSeal(msg,seal){
   if(!managed||!verify(key,msg,seal?'group-dispatch-seal':'group-dispatch-lookup')||!exact(msg.body,['binding','attemptId'])||!str(msg.body.attemptId)||!groupBinding(msg.body.binding))return reject('invalid-group-reconciliation')
   const b=msg.body.binding
   return tx(()=>{
     const s=state();if(!matches(s,b))return reject('member-or-fence-mismatch')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior){const ack=JSON.parse(prior.ack);return verify(key,ack,'group-delivery-ack')&&digest(ack.body)===digest(b)&&s.current_commit===b.commitId?{status:'existing',ack}:reject('receipt-conflict')}
     const closed=sealFor(b.epoch)
     if(closed)return closed.commit_id===b.commitId&&closed.binding_hash===digest(b)?{status:'sealed',ack:JSON.parse(closed.ack)}:reject('seal-conflict')
     if(s.current_commit!==null)return reject('epoch-already-has-effect')
     if(!seal)return {status:'absent',ack:sign(key,'group-dispatch-absent',b)}
     const ack=sign(key,'group-dispatch-exhausted',b)
     db.prepare('INSERT INTO group_seals VALUES(?,?,?,?)').run(b.epoch,b.commitId,digest(b),JSON.stringify(ack))
     return {status:'sealed',ack}
   })
 }
 const lookup=msg=>lookupOrSeal(msg,false),seal=msg=>lookupOrSeal(msg,true)
 // Read-only observation, not a delivery ACK or freshness guarantee.
 function readCurrent(challenge){
   if(!groupReadChallenge(challenge))return reject('invalid-read-challenge')
   return tx(()=>{
     const s=state();if(s.member!==challenge.member)return reject('wrong-member')
     if(s.phase!=='serving'||!s.current_commit)return {status:'unavailable',reason:'no-receiver-current'}
     const row=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(s.current_commit)
     if(!row)return reject('missing-effect')
     const delivery=JSON.parse(row.body),ack=JSON.parse(row.ack)
     if(!groupDelivery(delivery)||!matches(s,delivery)||row.epoch!==s.epoch||row.envelope_hash!==digest(delivery)||!verify(key,ack,'group-delivery-ack')||digest(ack.body)!==digest(binding(delivery))||sealFor(s.epoch))return reject('corrupt-effect')
     return {status:'observed',proof:sign(key,'group-read-proof',{nonce:challenge.nonce,delivery})}
   })
 }
 function audit(){return tx(()=>{
   const s=state(),row=s.phase==='serving'&&s.current_commit?db.prepare('SELECT body FROM effects WHERE commit_id=?').get(s.current_commit):null
   return {member:s.member,epoch:s.epoch,phase:s.phase,current:row?JSON.parse(row.body):null,effects:db.prepare('SELECT count(*) AS n FROM effects').get().n,duplicateEffects:db.prepare('SELECT count(*) AS n FROM (SELECT epoch FROM effects GROUP BY epoch HAVING count(*)>1)').get().n,...(managed?{seals:db.prepare('SELECT count(*) AS n FROM group_seals').get().n}:{})}
 })}
 return {fence,deliver,dispatch,lookup,seal,readCurrent,audit,close:()=>db.close()}
}
