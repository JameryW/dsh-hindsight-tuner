/** Separate trusted durability domain. Never auto-create/reset a witness on
 * open; provision once and pin its identity outside restored source files.
 * This is a cooperative fixture, not a rollback-resistant hardware device. */
import {createPrivateKey,createPublicKey} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {openSync,closeSync,statSync} from 'node:fs'
import {digest} from './trajectory.mjs'
import {exact,str,need} from './trajectory-remote-wire.mjs'
import {groupCheckpoint,extendsCheckpoint} from './trajectory-group-witness-wire.mjs'
import {admissionPin,admissionRequest,signAdmission,commitAdmissionRequest,signCommitAdmission} from './trajectory-group-admission-wire.mjs'
import {effectRequest,signEffect} from './trajectory-group-effect-wire.mjs'
const config=c=>exact(c,['id','namespace'])&&str(c.id)&&str(c.namespace)
export function initializeGroupWitness(path,c,{admissionPublicKey=null,commitAdmission=false}={}){
 need(typeof commitAdmission==='boolean'&&(!commitAdmission||admissionPublicKey!==null)&&config(c)&&(admissionPublicKey===null||admissionPin({id:c.id,publicKey:admissionPublicKey})),'invalid witness identity or admission key')
 const fd=openSync(path,'wx',0o600);closeSync(fd)
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE witness(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,namespace TEXT NOT NULL,checkpoint TEXT);')
   db.prepare('INSERT INTO witness VALUES(1,?,?,NULL)').run(c.id,c.namespace)
   if(admissionPublicKey!==null){db.exec('CREATE TABLE witness_admission(singleton INTEGER PRIMARY KEY CHECK(singleton=1),publicKey TEXT NOT NULL)');db.prepare('INSERT INTO witness_admission VALUES(1,?)').run(admissionPublicKey)}
   if(commitAdmission)db.exec('CREATE TABLE witness_commit_admission(singleton INTEGER PRIMARY KEY CHECK(singleton=1)); INSERT INTO witness_commit_admission VALUES(1)')
   db.exec('COMMIT')
 }finally{db.close()}
}
export function openGroupWitness(path,c,{admissionPrivateKey=null}={}){
 need(config(c)&&statSync(path).isFile(),'missing or invalid witness')
 need(admissionPrivateKey===null||createPrivateKey(admissionPrivateKey).asymmetricKeyType==='ed25519','invalid witness admission key')
 const db=new DatabaseSync(path)
 const row=()=>db.prepare('SELECT * FROM witness WHERE singleton=1').get()
 const checked=()=>{const r=row();need(r&&r.id===c.id&&r.namespace===c.namespace,'witness identity mismatch');const h=r.checkpoint===null?null:JSON.parse(r.checkpoint);need(h===null||groupCheckpoint(h)&&h.namespace===c.namespace,'witness checkpoint corruption');return h}
 let admission=false,commitAdmission=false
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');checked()
   admission=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='witness_admission'").get()
   commitAdmission=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='witness_commit_admission'").get()
   need(!commitAdmission||admission,'commit admission requires epoch admission')
   if(admission){
     const key=db.prepare('SELECT publicKey FROM witness_admission WHERE singleton=1').get()?.publicKey
     need(admissionPrivateKey!==null&&admissionPin({id:c.id,publicKey:key})&&createPublicKey(admissionPrivateKey).export({type:'spki',format:'pem'})===key,'witness admission key mismatch')
   }else need(admissionPrivateKey===null,'witness not provisioned for admission')
 }catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 const head=()=>tx(()=>({id:c.id,namespace:c.namespace,checkpoint:checked()}))
 function record(expected,next){
   return tx(()=>{
     const old=checked()
     if(expected!==null&&!groupCheckpoint(expected)||!groupCheckpoint(next)||next.namespace!==c.namespace)return {status:'rejected',reason:'invalid-checkpoint'}
     if(digest(old)!==digest(expected))return {status:'conflict',reason:'witness-changed'}
     if(admission&&(old===null||old.epoch!==next.epoch))return {status:'rejected',reason:'epoch-requires-reservation'}
     if(!extendsCheckpoint(old,next))return {status:'rejected',reason:'checkpoint-regression'}
     if(digest(old)===digest(next))return {status:'idempotent',checkpoint:old}
     if(commitAdmission)return {status:'rejected',reason:'commit-requires-reservation'}
     need(db.prepare('UPDATE witness SET checkpoint=? WHERE singleton=1').run(JSON.stringify(next)).changes===1,'witness update conflict')
     return {status:'recorded',checkpoint:next}
   })
 }
 // Sign only after the reservation transaction has committed. A lost reply
 // requires a new source challenge, not a rollback of the witness.
 function reserve(expected,request){
   if(!admission||!admissionPrivateKey||!admissionRequest(request)||request.id!==c.id||digest(expected)!==request.priorHash||request.checkpoint.namespace!==c.namespace)return {status:'rejected',reason:'invalid-reservation'}
   const next=request.checkpoint
   const r=tx(()=>{
     const old=checked()
     if(digest(old)!==digest(expected))return {status:'conflict',reason:'witness-changed'}
     if(digest(old)===digest(next))return {status:'idempotent'}
     if(next.epoch!==(old?.epoch??0)+1)return {status:'rejected',reason:'reservation-not-successor'}
     need(db.prepare('UPDATE witness SET checkpoint=? WHERE singleton=1').run(JSON.stringify(next)).changes===1,'witness reservation conflict')
     return {status:'reserved'}
   })
   return ['reserved','idempotent'].includes(r.status)?{...r,receipt:signAdmission(admissionPrivateKey,request)}:r
 }
 function reserveCommit(expected,request){
   if(!commitAdmission||!commitAdmissionRequest(request)||request.id!==c.id||digest(expected)!==request.priorHash||request.checkpoint.namespace!==c.namespace)return {status:'rejected',reason:'invalid-commit-reservation'}
   const next=request.checkpoint,r=tx(()=>{
     const old=checked()
     if(digest(old)!==digest(expected))return {status:'conflict',reason:'witness-changed'}
     if(digest(old)===digest(next))return {status:'idempotent'}
     if(!old||old.epoch!==next.epoch||old.commit!==null||!extendsCheckpoint(old,next))return {status:'rejected',reason:'commit-reservation-conflict'}
     need(db.prepare('UPDATE witness SET checkpoint=? WHERE singleton=1').run(JSON.stringify(next)).changes===1,'witness commit reservation conflict')
     return {status:'reserved'}
   })
   return ['reserved','idempotent'].includes(r.status)?{...r,receipt:signCommitAdmission(admissionPrivateKey,request)}:r
 }
 function authorizeEffect(request){
   if(!commitAdmission||!effectRequest(request)||request.id!==c.id||request.checkpoint.namespace!==c.namespace)return {status:'rejected',reason:'invalid-effect-request'}
   return tx(()=>{
     const old=checked()
     if(digest(old)!==digest(request.checkpoint))return {status:'rejected',reason:'witness-not-current'}
     return {status:'authorized',receipt:signEffect(admissionPrivateKey,request)}
   })
 }
 return {head,record,reserve,reserveCommit,authorizeEffect,close:()=>db.close()}
}
