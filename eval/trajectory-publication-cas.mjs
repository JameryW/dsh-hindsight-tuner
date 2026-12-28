/** V20 isolated local transactional authority experiment. SQLite serializes
 * cooperating processes; no distributed-store, OS sandbox or production claim.
 * No model invocation or evaluation label is used by the executor. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>obj(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
const str=x=>typeof x==='string'&&x.length>0&&x.length<=128
const parse=x=>JSON.parse(x)
const schema=`
PRAGMA foreign_keys=ON;
CREATE TABLE snapshots(epoch INTEGER PRIMARY KEY, source_hash TEXT NOT NULL, source TEXT NOT NULL);
CREATE TABLE commits(id TEXT PRIMARY KEY, epoch INTEGER NOT NULL REFERENCES snapshots(epoch), session TEXT NOT NULL, request_id TEXT NOT NULL, read_id TEXT NOT NULL REFERENCES reads(id), result_hash TEXT NOT NULL, result TEXT NOT NULL, UNIQUE(session,request_id));
CREATE TABLE reads(id TEXT PRIMARY KEY, session TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('current','archive')), epoch INTEGER NOT NULL REFERENCES snapshots(epoch), source_hash TEXT NOT NULL);
CREATE TABLE authority(singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL REFERENCES snapshots(epoch), current_commit TEXT REFERENCES commits(id));
`
// Install only in explicitly initialized V21 eval stores. The enqueue and
// revocation triggers run in the same authority transaction as pointer changes.
const outboxSchema=`
CREATE TABLE outbox(commit_id TEXT PRIMARY KEY REFERENCES commits(id), epoch INTEGER NOT NULL REFERENCES snapshots(epoch), result_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','delivered','revoked','exhausted')), attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE dispatch_attempts(id TEXT PRIMARY KEY, commit_id TEXT NOT NULL REFERENCES outbox(commit_id), ordinal INTEGER NOT NULL, UNIQUE(commit_id,ordinal));
CREATE TABLE receiver_effects(commit_id TEXT PRIMARY KEY REFERENCES outbox(commit_id), epoch INTEGER NOT NULL, result_hash TEXT NOT NULL, result TEXT NOT NULL, receipt_id TEXT NOT NULL UNIQUE);
CREATE TABLE receiver_current(singleton INTEGER PRIMARY KEY CHECK(singleton=1), commit_id TEXT REFERENCES receiver_effects(commit_id));
INSERT INTO receiver_current VALUES(1,NULL);
CREATE TRIGGER enqueue_current AFTER UPDATE OF current_commit ON authority
WHEN NEW.current_commit IS NOT NULL AND NEW.current_commit IS NOT OLD.current_commit
BEGIN
 SELECT CASE WHEN (SELECT epoch FROM commits WHERE id=NEW.current_commit)<>NEW.epoch THEN RAISE(ABORT,'outbox epoch mismatch') END;
 INSERT INTO outbox(commit_id,epoch,result_hash,status) SELECT id,epoch,result_hash,'pending' FROM commits WHERE id=NEW.current_commit;
END;
CREATE TRIGGER revoke_old AFTER UPDATE OF epoch ON authority WHEN NEW.epoch<>OLD.epoch
BEGIN
 UPDATE outbox SET status='revoked' WHERE epoch<>NEW.epoch AND status<>'revoked';
 UPDATE receiver_current SET commit_id=NULL WHERE singleton=1;
END;
`
export function initializeAuthority(path,source,{enableOutbox=false}={}){
 resolveRevenue(source)
 const db=new DatabaseSync(path)
 try{db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');db.exec(schema);if(enableOutbox)db.exec(outboxSchema);db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO snapshots VALUES (1,?,?)').run(digest(source),JSON.stringify(source));db.exec('INSERT INTO authority VALUES (1,1,NULL); COMMIT')}finally{db.close()}
}
export function openAuthority(path){
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
 const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 const state=()=>db.prepare('SELECT a.epoch,a.current_commit,s.source_hash,s.source FROM authority a JOIN snapshots s ON s.epoch=a.epoch WHERE a.singleton=1').get()
 const readRow=id=>db.prepare('SELECT r.*,s.source FROM reads r JOIN snapshots s ON s.epoch=r.epoch WHERE r.id=?').get(id)
 const refusal=reason=>({status:'rejected',reason})
 function read(session,purpose='current',epoch=null){
   need(str(session)&&['current','archive'].includes(purpose),'invalid session/purpose')
   return transaction(()=>{
     const current=state(),s=purpose==='current'?current:db.prepare('SELECT epoch,source_hash,source FROM snapshots WHERE epoch=?').get(epoch)
     need(s&& (purpose==='archive'||epoch===null),'invalid read scope')
     const receipt={id:randomUUID(),session,purpose,epoch:s.epoch,sourceHash:s.source_hash}
     db.prepare('INSERT INTO reads VALUES (?,?,?,?,?)').run(receipt.id,session,purpose,s.epoch,s.source_hash)
     return {receipt,observed:parse(s.source)}
   })
 }
 function publish(source){
   resolveRevenue(source)
   return transaction(()=>{const a=state(),epoch=a.epoch+1;need(Number.isSafeInteger(epoch),'epoch exhausted')
     db.prepare('INSERT INTO snapshots VALUES (?,?,?)').run(epoch,digest(source),JSON.stringify(source))
     db.prepare('UPDATE authority SET epoch=?,current_commit=NULL WHERE singleton=1').run(epoch)
     return {epoch,sourceHash:digest(source)}
   })
 }
 function commit({session,requestId,receipt,result}){
   if(!str(session)||!str(requestId)||!exact(receipt,['id','session','purpose','epoch','sourceHash'])||!str(receipt.id)||!obj(result))return refusal('invalid-request')
   return transaction(()=>{
     const a=state(),r=readRow(receipt.id)
     if(!r||r.session!==session||receipt.session!==session||r.purpose!==receipt.purpose||r.epoch!==receipt.epoch||r.source_hash!==receipt.sourceHash)return refusal('unbound-read')
     if(r.purpose!=='current')return refusal('archive-not-current')
     if(a.epoch!==r.epoch||a.source_hash!==r.source_hash)return refusal('stale-epoch')
     const src=parse(r.source);need(digest(src)===r.source_hash,'snapshot corruption')
     if(digest(resolveRevenue(src))!==digest(result))return refusal('incorrect-result')
     const old=db.prepare('SELECT * FROM commits WHERE session=? AND request_id=?').get(session,requestId)
     if(old){
       if(old.epoch===r.epoch&&old.read_id===r.id&&old.result_hash===digest(result)&&a.current_commit===old.id)return {status:'idempotent',commitId:old.id,epoch:old.epoch}
       return refusal('idempotency-conflict')
     }
     if(a.current_commit!==null)return refusal('already-committed')
     const id=randomUUID()
     db.prepare('INSERT INTO commits VALUES (?,?,?,?,?,?,?)').run(id,r.epoch,session,requestId,r.id,digest(result),JSON.stringify(result))
     const changed=db.prepare('UPDATE authority SET current_commit=? WHERE singleton=1 AND epoch=? AND current_commit IS NULL').run(id,r.epoch)
     need(changed.changes===1,'CAS failed inside transaction')
     return {status:'committed',commitId:id,epoch:r.epoch}
   })
 }
 /** Never hand out a current permit for an archived or now obsolete commit.
  * This read is a point-in-time observation, not a future publish guarantee. */
 function current(){
   const row=db.prepare('SELECT a.epoch AS active_epoch,c.*,s.source_hash,r.source_hash AS read_hash,r.epoch AS read_epoch,r.session AS read_session,r.purpose FROM authority a JOIN commits c ON c.id=a.current_commit JOIN snapshots s ON s.epoch=a.epoch JOIN reads r ON r.id=c.read_id WHERE a.singleton=1').get()
   if(!row||row.active_epoch!==row.epoch||row.read_epoch!==row.epoch||row.read_hash!==row.source_hash||row.read_session!==row.session||row.purpose!=='current'||digest(parse(row.result))!==row.result_hash)return null
   return {commitId:row.id,epoch:row.epoch,result:parse(row.result),scope:'current'}
 }
 function archive(id){
   const row=db.prepare('SELECT id,epoch,result,result_hash FROM commits WHERE id=?').get(id)
   if(!row||digest(parse(row.result))!==row.result_hash)return null
   return {commitId:row.id,epoch:row.epoch,result:parse(row.result),scope:'archive'}
 }
 return {read,publish,commit,current,archive,close:()=>db.close()}
}
