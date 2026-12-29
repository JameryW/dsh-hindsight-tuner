/** Independent durable receiver bound to one member incarnation.
 * A fresh member serves nothing; only authenticated source permits can
 * install an effect after a fence. Retirement is irreversible in this DB. */
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {sign,verify,str,need} from './trajectory-remote-wire.mjs'
import {identity,keyHash,groupFence,groupDelivery,binding} from './trajectory-group-wire.mjs'
export function initializeGroupReceiver(path,{namespace,member,key}){
 need(str(namespace)&&identity(member),'invalid receiver identity')
 const kh=keyHash(key),db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
   CREATE TABLE effects(commit_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL UNIQUE,envelope_hash TEXT NOT NULL,body TEXT NOT NULL,ack TEXT NOT NULL);
   CREATE TABLE state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),namespace TEXT NOT NULL,member TEXT NOT NULL,key_hash TEXT NOT NULL,epoch INTEGER NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('fresh','prepared','serving','retired')),fence TEXT,current_commit TEXT REFERENCES effects(commit_id));`)
   db.prepare("INSERT INTO state VALUES(1,?,?,?,0,'fresh',NULL,NULL)").run(namespace,member,kh)
 }finally{db.close()}
}
export function openGroupReceiver(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
 const state=()=>db.prepare('SELECT * FROM state').get()
 try{need(state()?.key_hash===keyHash(key),'receiver key mismatch')}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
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
 function deliver(msg){
   if(!verify(key,msg,'group-delivery')||!groupDelivery(msg.body))return reject('invalid-delivery')
   const b=msg.body
   return tx(()=>{
     const s=state(),f=s.fence?JSON.parse(s.fence):null
     if(!f||s.phase==='retired'||s.phase==='fresh'||['namespace','member','epoch','token','sourceHash','membersHash'].some(k=>b[k]!==f[k]))return reject('member-or-fence-mismatch')
     const prior=db.prepare('SELECT * FROM effects WHERE commit_id=?').get(b.commitId)
     if(prior)return prior.envelope_hash===digest(b)&&s.current_commit===b.commitId?{status:'idempotent',ack:JSON.parse(prior.ack)}:reject('effect-conflict')
     if(s.current_commit!==null)return reject('epoch-already-has-effect')
     const ack=sign(key,'group-delivery-ack',binding(b))
     db.prepare('INSERT INTO effects VALUES(?,?,?,?,?)').run(b.commitId,b.epoch,digest(b),JSON.stringify(b),JSON.stringify(ack))
     db.prepare("UPDATE state SET phase='serving',current_commit=?").run(b.commitId)
     return {status:'applied',ack}
   })
 }
 function audit(){return tx(()=>{
   const s=state(),row=s.phase==='serving'&&s.current_commit?db.prepare('SELECT body FROM effects WHERE commit_id=?').get(s.current_commit):null
   return {member:s.member,epoch:s.epoch,phase:s.phase,current:row?JSON.parse(row.body):null,effects:db.prepare('SELECT count(*) AS n FROM effects').get().n,duplicateEffects:db.prepare('SELECT count(*) AS n FROM (SELECT epoch FROM effects GROUP BY epoch HAVING count(*)>1)').get().n}
 })}
 return {fence,deliver,audit,close:()=>db.close()}
}
