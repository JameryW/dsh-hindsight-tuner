/** Independent durable receiver bound to one member incarnation.
 * A fresh member serves nothing; only authenticated source permits can
 * install an effect after a fence. Retirement is irreversible in this DB. */
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {sign,verify,str,need,exact} from './trajectory-remote-wire.mjs'
import {identity,keyHash,groupFence,groupDelivery,groupBinding,binding,groupReadChallenge} from './trajectory-group-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {fromGroupBinding} from './trajectory-group-witness-wire.mjs'
import {verifyEffect} from './trajectory-group-effect-wire.mjs'
import {verifyDestination,validDestinationApplied,destinationId} from './trajectory-group-destination.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
import {MAX_REMOTE_ATTEMPTS} from './trajectory-remote-dispatch-state.mjs'
export function initializeGroupReceiver(path,{namespace,member,key,managed=false,effectAdmission=null,destinationPin=null,destinationGuarded=false}){
 need(str(namespace)&&identity(member),'invalid receiver identity')
 need(effectAdmission===null||managed&&admissionPin(effectAdmission),'invalid effect admission pin')
 need(!destinationGuarded||destinationPin,'guarded read requires destination pin')
 need(destinationPin===null||effectAdmission&&admissionPin(destinationPin),'invalid destination pin')
 const kh=keyHash(key),db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
   CREATE TABLE effects(commit_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL UNIQUE,envelope_hash TEXT NOT NULL,body TEXT NOT NULL,ack TEXT NOT NULL);
   CREATE TABLE state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),namespace TEXT NOT NULL,member TEXT NOT NULL,key_hash TEXT NOT NULL,epoch INTEGER NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('fresh','prepared','serving','retired')),fence TEXT,current_commit TEXT REFERENCES effects(commit_id));`)
   if(managed)db.exec(`CREATE TABLE group_seals(epoch INTEGER PRIMARY KEY,commit_id TEXT NOT NULL UNIQUE,binding_hash TEXT NOT NULL,ack TEXT NOT NULL);`)
   if(effectAdmission){db.exec('CREATE TABLE effect_admission(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,publicKey TEXT NOT NULL); CREATE TABLE effect_receipts(commit_id TEXT PRIMARY KEY REFERENCES effects(commit_id),receipt_hash TEXT NOT NULL,receipt TEXT NOT NULL)');db.prepare('INSERT INTO effect_admission VALUES(1,?,?)').run(effectAdmission.id,effectAdmission.publicKey)}
   if(destinationPin){db.exec('CREATE TABLE destination_pin(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,publicKey TEXT NOT NULL); CREATE TABLE destination_receipts(commit_id TEXT PRIMARY KEY REFERENCES effects(commit_id),receipt TEXT NOT NULL)');db.prepare('INSERT INTO destination_pin VALUES(1,?,?)').run(destinationPin.id,destinationPin.publicKey)}
   if(destinationGuarded)db.exec('CREATE TABLE destination_guarded(singleton INTEGER PRIMARY KEY CHECK(singleton=1)); INSERT INTO destination_guarded VALUES(1)')
   db.prepare("INSERT INTO state VALUES(1,?,?,?,0,'fresh',NULL,NULL)").run(namespace,member,kh)
 }finally{db.close()}
}
export function openGroupReceiver(path,key,{witnessUrl=null,witnessAdapter=null,destinationUrl=null,destinationTimeout=5000}={}){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
 const state=()=>db.prepare('SELECT * FROM state').get()
 try{need(state()?.key_hash===keyHash(key),'receiver key mismatch')}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
 const managed=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_seals'").get()
 const admitted=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='effect_admission'").get()
 const destination=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='destination_pin'").get()
 const destinationGuarded=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='destination_guarded'").get()
 const destPin=()=>db.prepare('SELECT id,publicKey FROM destination_pin WHERE singleton=1').get()
 const destinationCall=async q=>{
   let r;try{r=await remoteHttp(destinationUrl,'destinationExecute',q,{timeout:destinationTimeout})}catch{return null}
   return verifyDestination(destPin(),r,digest(q))?r:null
 }
 const pin=()=>db.prepare('SELECT id,publicKey FROM effect_admission WHERE singleton=1').get()
 const authorize=async(operation,msg,b,apply)=>{
   const p=pin(),request={id:p.id,nonce:randomUUID(),operation,messageHash:digest(msg),member:b.member,checkpoint:fromGroupBinding(b)}
   let result
   try{result=witnessAdapter?await witnessAdapter.authorizeEffect(request):await remoteHttp(witnessUrl,'authorizeEffect',request)}catch{return reject('witness-unavailable')}
   if(result?.status!=='authorized'||!verifyEffect(p,result.receipt,request))return reject('witness-effect-refused')
   // No network inside receiver transaction. Recheck the exact local fence
   // after the live observation; an advancing fence prevents a delayed write.
   return apply(result.receipt)
 }
 const reject=reason=>({status:'rejected',reason})
 function localFence(msg){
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
 function fence(msg){
   if(!destination)return localFence(msg)
   msg=structuredClone(msg)
   if(!verify(key,msg,'group-fence')||!groupFence(msg.body))return reject('invalid-fence')
   const b=msg.body,s=state()
   if(s.member!==b.member||s.namespace!==b.namespace)return reject('wrong-member')
   // Persist the fence at the actual destination before acknowledging it.
   return destinationCall({operation:'fence',message:msg,authorization:null,nonce:randomUUID()}).then(r=>r?.outcome.status==='fenced'&&r.outcome.fenceHash===digest(b)?localFence(msg):reject('destination-fence-refused'))
 }
 const matches=(s,b)=>{const f=s.fence?JSON.parse(s.fence):null;return f&&s.phase!=='retired'&&s.phase!=='fresh'&&['namespace','member','epoch','token','sourceHash','membersHash'].every(k=>b[k]===f[k])}
 const validEffectReceipt=b=>{
   if(!admitted)return true
   const row=db.prepare('SELECT * FROM effect_receipts WHERE commit_id=?').get(b.commitId)
   if(!row)return false
   try{
     if(destination){
       const proof=db.prepare('SELECT receipt FROM destination_receipts WHERE commit_id=?').get(b.commitId)
       const effect=db.prepare('SELECT body FROM effects WHERE commit_id=?').get(b.commitId)
       if(!proof||!effect||!validDestinationApplied(destPin(),key,pin(),JSON.parse(proof.receipt),JSON.parse(effect.body)))return false
     }
     const r=JSON.parse(row.receipt),q=r.request;return digest(r)===row.receipt_hash&&verifyEffect(pin(),r,q)&&q.operation==='dispatch'&&q.member===b.member&&digest(q.checkpoint)===digest(fromGroupBinding(b))}catch{return false}
 }
 const sealFor=e=>managed?db.prepare('SELECT * FROM group_seals WHERE epoch=?').get(e):null
 function applyBody(b,receipt=null,destReceipt=null){
   return tx(()=>{
     const s=state();if(!matches(s,b))return reject('member-or-fence-mismatch')
     if(sealFor(b.epoch))return reject('epoch-sealed')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior&&!validEffectReceipt(b))return reject('missing-effect-receipt')
     if(prior)return prior.envelope_hash===digest(b)&&s.current_commit===b.commitId?{status:'idempotent',ack:JSON.parse(prior.ack)}:reject('effect-conflict')
     if(s.current_commit!==null)return reject('epoch-already-has-effect')
     if(destination&&!validDestinationApplied(destPin(),key,pin(),destReceipt,b))return reject('missing-destination-receipt')
     const ack=sign(key,'group-delivery-ack',binding(b))
     db.prepare('INSERT INTO effects VALUES(?,?,?,?,?)').run(b.commitId,b.epoch,digest(b),JSON.stringify(b),JSON.stringify(ack))
     if(admitted){need(receipt,'missing effect receipt');db.prepare('INSERT INTO effect_receipts VALUES(?,?,?)').run(b.commitId,digest(receipt),JSON.stringify(receipt))}
     if(destination)db.prepare('INSERT INTO destination_receipts VALUES(?,?)').run(b.commitId,JSON.stringify(destReceipt))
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
   if(admitted)msg=structuredClone(msg)
   if(!managed||!verify(key,msg,'group-dispatch-delivery')||!exact(msg.body,['delivery','attemptId','ordinal'])||!groupDelivery(msg.body.delivery)||!str(msg.body.attemptId)||!Number.isSafeInteger(msg.body.ordinal)||msg.body.ordinal<1||msg.body.ordinal>MAX_REMOTE_ATTEMPTS)return reject('invalid-group-dispatch')
   const b=msg.body.delivery
   if(destination)return authorize('dispatch',msg,binding(b),receipt=>projectDestination('dispatch',msg,binding(b),receipt))
   return admitted?authorize('dispatch',msg,binding(b),hash=>applyBody(b,hash)):applyBody(b)
 }
 async function projectDestination(op,msg,b,receipt){
   if(!matches(state(),b))return reject('member-or-fence-mismatch')
   const r=await destinationCall({operation:op,message:msg,authorization:receipt,nonce:randomUUID()})
   if(!r)return reject('destination-unavailable')
   const o=r.outcome
   if(o.status==='rejected')return reject(typeof o.reason==='string'?o.reason:'destination-refused')
   if(o.effectId!==destinationId(b))return reject('destination-refused')
   if(o.status==='applied'){
     if(!validDestinationApplied(destPin(),key,pin(),r,o.delivery)||digest(binding(o.delivery))!==digest(b))return reject('invalid-destination-receipt')
     const result=applyBody(o.delivery,o.original.authorization,r)
     return op!=='dispatch'&&result.ack?{status:'existing',ack:result.ack}:result
   }
   return tx(()=>{
     const s=state();if(!matches(s,b))return reject('member-or-fence-mismatch')
     if(s.current_commit!==null||db.prepare('SELECT 1 FROM effects WHERE commit_id=?').get(b.commitId))return reject('destination-projection-conflict')
     const closed=sealFor(b.epoch)
     if(o.status==='absent')return !closed&&op==='lookup'?{status:'absent',ack:sign(key,'group-dispatch-absent',b)}:reject('destination-absence-conflict')
     if(o.status!=='sealed'||op==='dispatch')return reject('destination-refused')
     if(closed)return closed.commit_id===b.commitId&&closed.binding_hash===digest(b)?{status:'sealed',ack:JSON.parse(closed.ack)}:reject('seal-conflict')
     const ack=sign(key,'group-dispatch-exhausted',b)
     db.prepare('INSERT INTO group_seals VALUES(?,?,?,?)').run(b.epoch,b.commitId,digest(b),JSON.stringify(ack))
     return {status:'sealed',ack}
   })
 }
 function lookupOrSeal(msg,seal){
   if(admitted)msg=structuredClone(msg)
   if(!managed||!verify(key,msg,seal?'group-dispatch-seal':'group-dispatch-lookup')||!exact(msg.body,['binding','attemptId'])||!str(msg.body.attemptId)||!groupBinding(msg.body.binding))return reject('invalid-group-reconciliation')
   const b=msg.body.binding
   const apply=()=>tx(()=>{
     const s=state();if(!matches(s,b))return reject('member-or-fence-mismatch')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior&&!validEffectReceipt(b))return reject('missing-effect-receipt')
     if(prior){const ack=JSON.parse(prior.ack);return verify(key,ack,'group-delivery-ack')&&digest(ack.body)===digest(b)&&s.current_commit===b.commitId?{status:'existing',ack}:reject('receipt-conflict')}
     const closed=sealFor(b.epoch)
     if(closed)return closed.commit_id===b.commitId&&closed.binding_hash===digest(b)?{status:'sealed',ack:JSON.parse(closed.ack)}:reject('seal-conflict')
     if(s.current_commit!==null)return reject('epoch-already-has-effect')
     if(!seal)return {status:'absent',ack:sign(key,'group-dispatch-absent',b)}
     const ack=sign(key,'group-dispatch-exhausted',b)
     db.prepare('INSERT INTO group_seals VALUES(?,?,?,?)').run(b.epoch,b.commitId,digest(b),JSON.stringify(ack))
     return {status:'sealed',ack}
   })
   if(destination)return authorize(seal?'seal':'lookup',msg,b,receipt=>projectDestination(seal?'seal':'lookup',msg,b,receipt))
   return admitted?authorize(seal?'seal':'lookup',msg,b,apply):apply()
 }
 const lookup=msg=>lookupOrSeal(msg,false),seal=msg=>lookupOrSeal(msg,true)
 // Read-only observation, not a delivery ACK or freshness guarantee.
 function localRead(challenge){
   if(!groupReadChallenge(challenge))return reject('invalid-read-challenge')
   return tx(()=>{
     const s=state();if(s.member!==challenge.member)return reject('wrong-member')
     if(s.phase!=='serving'||!s.current_commit)return {status:'unavailable',reason:'no-receiver-current'}
     const row=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(s.current_commit)
     if(!row)return reject('missing-effect')
     const delivery=JSON.parse(row.body),ack=JSON.parse(row.ack)
     if(!groupDelivery(delivery)||!validEffectReceipt(delivery)||!matches(s,delivery)||row.epoch!==s.epoch||row.envelope_hash!==digest(delivery)||!verify(key,ack,'group-delivery-ack')||digest(ack.body)!==digest(binding(delivery))||sealFor(s.epoch))return reject('corrupt-effect')
     return {status:'observed',proof:sign(key,'group-read-proof',{nonce:challenge.nonce,delivery})}
   })
 }
 function readCurrent(challenge){
   if(!destinationGuarded)return localRead(challenge)
   challenge=structuredClone(challenge)
   const prior=localRead(challenge)
   if(prior.status!=='observed')return prior
   const delivery=prior.proof.body.delivery
   const q={operation:'read',message:sign(key,'group-destination-read',binding(delivery)),authorization:null,nonce:randomUUID()}
   return destinationCall(q).then(r=>{
     if(!r||!validDestinationApplied(destPin(),key,pin(),r,delivery))return reject('destination-current-unconfirmed')
     const current=localRead(challenge)
     return digest(current)===digest(prior)?current:reject('receiver-current-changed')
   })
 }
 function audit(){return tx(()=>{
   const s=state(),row=s.phase==='serving'&&s.current_commit?db.prepare('SELECT body FROM effects WHERE commit_id=?').get(s.current_commit):null
   return {member:s.member,epoch:s.epoch,phase:s.phase,current:row?JSON.parse(row.body):null,effects:db.prepare('SELECT count(*) AS n FROM effects').get().n,duplicateEffects:db.prepare('SELECT count(*) AS n FROM (SELECT epoch FROM effects GROUP BY epoch HAVING count(*)>1)').get().n,...(admitted?{effectReceipts:db.prepare('SELECT count(*) AS n FROM effect_receipts').get().n}:{}),...(destination?{destinationReceipts:db.prepare('SELECT count(*) AS n FROM destination_receipts').get().n}:{}),...(managed?{seals:db.prepare('SELECT count(*) AS n FROM group_seals').get().n}:{})}
 })}
 return {fence,deliver,dispatch,lookup,seal,readCurrent,audit,close:()=>db.close()}
}
