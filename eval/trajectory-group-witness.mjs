/** Separate trusted durability domain. Never auto-create/reset a witness on
 * open; provision once and pin its identity outside restored source files.
 * This is a cooperative fixture, not a rollback-resistant hardware device. */
import {DatabaseSync} from 'node:sqlite'
import {openSync,closeSync,statSync} from 'node:fs'
import {digest} from './trajectory.mjs'
import {exact,str,need} from './trajectory-remote-wire.mjs'
import {groupCheckpoint,extendsCheckpoint} from './trajectory-group-witness-wire.mjs'
const config=c=>exact(c,['id','namespace'])&&str(c.id)&&str(c.namespace)
export function initializeGroupWitness(path,c){
 need(config(c),'invalid witness identity')
 const fd=openSync(path,'wx',0o600);closeSync(fd)
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE witness(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,namespace TEXT NOT NULL,checkpoint TEXT);')
   db.prepare('INSERT INTO witness VALUES(1,?,?,NULL)').run(c.id,c.namespace)
   db.exec('COMMIT')
 }finally{db.close()}
}
export function openGroupWitness(path,c){
 need(config(c)&&statSync(path).isFile(),'missing or invalid witness')
 const db=new DatabaseSync(path)
 const row=()=>db.prepare('SELECT * FROM witness WHERE singleton=1').get()
 const checked=()=>{const r=row();need(r&&r.id===c.id&&r.namespace===c.namespace,'witness identity mismatch');const h=r.checkpoint===null?null:JSON.parse(r.checkpoint);need(h===null||groupCheckpoint(h)&&h.namespace===c.namespace,'witness checkpoint corruption');return h}
 try{db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');checked()}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 const head=()=>tx(()=>({id:c.id,namespace:c.namespace,checkpoint:checked()}))
 function record(expected,next){
   return tx(()=>{
     const old=checked()
     if(expected!==null&&!groupCheckpoint(expected)||!groupCheckpoint(next)||next.namespace!==c.namespace)return {status:'rejected',reason:'invalid-checkpoint'}
     if(digest(old)!==digest(expected))return {status:'conflict',reason:'witness-changed'}
     if(!extendsCheckpoint(old,next))return {status:'rejected',reason:'checkpoint-regression'}
     if(digest(old)===digest(next))return {status:'idempotent',checkpoint:old}
     need(db.prepare('UPDATE witness SET checkpoint=? WHERE singleton=1').run(JSON.stringify(next)).changes===1,'witness update conflict')
     return {status:'recorded',checkpoint:next}
   })
 }
 return {head,record,close:()=>db.close()}
}
