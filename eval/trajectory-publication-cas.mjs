/** V20 isolated local transactional authority experiment. SQLite serializes
 * cooperating processes; no distributed-store, OS sandbox or production claim.
 * No model invocation or evaluation label is used by the executor. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {sign,verify,fenceBody,receiptBody} from './trajectory-remote-wire.mjs'
import {groupDispatchSchema,initializeGroupDispatch,validGroupDispatch} from './trajectory-group-dispatch-state.mjs'
import {fenceDispatchSchema,initializeFenceDispatch,validFenceDispatch} from './trajectory-group-fence-state.mjs'
import {admissionPin,verifyCommitAdmission} from './trajectory-group-admission-wire.mjs'
import {groupCheckpoint,extendsCheckpoint} from './trajectory-group-witness-wire.mjs'
import {groupSchema,groupBootstrapSchema,groupAdmissionSchema,initializeGroup,initializeGroupBootstrap,createGroup} from './trajectory-group-state.mjs'
import {dispatchSchema,createRemoteDispatch,REMOTE_LEASE_MS,validLeaseMs} from './trajectory-remote-dispatch-state.mjs'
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
// Separate opt-in V22 store; no V21 local-receiver tables or bypass publish.
const remoteSchema=`
CREATE TABLE remote_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), namespace TEXT NOT NULL, token TEXT NOT NULL);
CREATE TABLE remote_intent(singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL, token TEXT NOT NULL, source_hash TEXT NOT NULL, source TEXT NOT NULL);
CREATE TABLE remote_fences(epoch INTEGER PRIMARY KEY REFERENCES snapshots(epoch), token TEXT NOT NULL, source_hash TEXT NOT NULL, ack_hash TEXT NOT NULL);
CREATE TABLE remote_outbox(commit_id TEXT PRIMARY KEY REFERENCES commits(id), epoch INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','delivered','revoked','exhausted')), ack_hash TEXT);
CREATE TRIGGER remote_enqueue AFTER UPDATE OF current_commit ON authority
WHEN NEW.current_commit IS NOT NULL AND NEW.current_commit IS NOT OLD.current_commit
BEGIN
 INSERT INTO remote_outbox VALUES(NEW.current_commit,NEW.epoch,'pending',NULL);
END;
CREATE TRIGGER remote_revoke AFTER UPDATE OF epoch ON authority WHEN NEW.epoch<>OLD.epoch
BEGIN
 UPDATE remote_outbox SET status='revoked' WHERE epoch<>NEW.epoch AND status<>'revoked';
END;
`
export function initializeAuthority(path,source,{enableOutbox=false,remote=null,group=null}={}){
 need(!group||(!enableOutbox&&!remote&&(!group.dispatch||validGroupDispatch(group.dispatch))&&(!group.fenceDispatch||validFenceDispatch(group.fenceDispatch))&&(group.bootstrap===undefined||group.bootstrap==='managed'&&validFenceDispatch(group.fenceDispatch))),'invalid or nonexclusive group store')
 need(!remote||(!enableOutbox&&str(remote.namespace)&&str(remote.token)&&(!remote.dispatch||(['manual','wall'].includes(remote.dispatch.clock)&&validLeaseMs(remote.dispatch.leaseMs??REMOTE_LEASE_MS)))),'invalid remote scope')
 need(group?.commitAdmission===undefined||group.commitAdmission===true&&admissionPin(group.admission),'invalid commit admission configuration')
 need(group?.admission===undefined||group.bootstrap==='managed'&&admissionPin(group.admission),'invalid witness admission pin')
 resolveRevenue(source)
 const db=new DatabaseSync(path)
 const managedBootstrap=group?.bootstrap==='managed'
 try{
   db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;')
   // Fresh managed bootstrap installs schema, snapshot, intent and queue atomically.
   if(managedBootstrap)db.exec('BEGIN IMMEDIATE')
   db.exec(schema);if(enableOutbox)db.exec(outboxSchema);if(remote)db.exec(remoteSchema);if(group)db.exec(groupSchema);if(group?.dispatch)db.exec(groupDispatchSchema);if(group?.fenceDispatch)db.exec(fenceDispatchSchema);if(remote?.dispatch)db.exec(dispatchSchema);if(managedBootstrap)db.exec(groupBootstrapSchema);if(group?.admission)db.exec(groupAdmissionSchema);if(group?.commitAdmission)db.exec('CREATE TABLE group_commit_intent(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,request TEXT NOT NULL); CREATE TABLE group_commit_receipts(commit_id TEXT PRIMARY KEY REFERENCES commits(id),receipt TEXT NOT NULL,receipt_hash TEXT NOT NULL)')
   if(!managedBootstrap)db.exec('BEGIN IMMEDIATE')
   if(remote?.dispatch)db.prepare('INSERT INTO remote_dispatch_clock VALUES(1,?,?,?)').run(remote.dispatch.clock,remote.dispatch.clock==='manual'?0:Date.now(),remote.dispatch.leaseMs??REMOTE_LEASE_MS)
   if(group)initializeGroup(db,group);if(group?.dispatch)initializeGroupDispatch(db,group.dispatch);if(group?.fenceDispatch)initializeFenceDispatch(db,group.fenceDispatch);if(remote)db.prepare('INSERT INTO remote_state VALUES(1,?,?)').run(remote.namespace,remote.token)
   db.prepare('INSERT INTO snapshots VALUES (1,?,?)').run(digest(source),JSON.stringify(source));db.exec('INSERT INTO authority VALUES (1,1,NULL)')
   if(managedBootstrap)initializeGroupBootstrap(db,group,source)
   if(group?.admission)db.prepare('INSERT INTO group_admission VALUES(1,?,?)').run(group.admission.id,group.admission.publicKey)
   db.exec('COMMIT')
 }finally{db.close()}
}
export function openAuthority(path,{remoteKey=null,groupKeys=null}={}){
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
 const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 const state=()=>db.prepare('SELECT a.epoch,a.current_commit,s.source_hash,s.source FROM authority a JOIN snapshots s ON s.epoch=a.epoch WHERE a.singleton=1').get()
 const remoteEnabled=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_state'").get()
 const groupEnabled=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_state'").get()
 const managedBootstrap=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_bootstrap'").get()
 const bootstrapPending=()=>managedBootstrap&&db.prepare('SELECT activated FROM group_bootstrap WHERE singleton=1').get()?.activated!==1
 const admissionEnabled=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_admission'").get()
 const commitAdmissionEnabled=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_commit_intent'").get()
 const commitIntent=()=>commitAdmissionEnabled?db.prepare('SELECT * FROM group_commit_intent WHERE singleton=1').get():null
 const managedFence=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_fence_clock'").get()
 const managedGroup=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='group_dispatch_clock'").get()
 const managedDispatch=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_dispatch_clock'").get()
 const remoteState=()=>remoteEnabled?db.prepare('SELECT * FROM remote_state').get():null
 const pending=()=>remoteEnabled?db.prepare('SELECT * FROM remote_intent').get():groupEnabled?db.prepare('SELECT * FROM group_intent').get():null
 const readRow=id=>db.prepare('SELECT r.*,s.source FROM reads r JOIN snapshots s ON s.epoch=r.epoch WHERE r.id=?').get(id)
 const refusal=reason=>({status:'rejected',reason})
 function read(session,purpose='current',epoch=null){
   need(str(session)&&['current','archive'].includes(purpose),'invalid session/purpose')
   return transaction(()=>{
     need(!bootstrapPending(),'initial bootstrap pending');need(purpose==='archive'||!pending(),'remote publication pending');const current=state(),s=purpose==='current'?current:db.prepare('SELECT epoch,source_hash,source FROM snapshots WHERE epoch=?').get(epoch)
     need(s&& (purpose==='archive'||epoch===null),'invalid read scope')
     const receipt={id:randomUUID(),session,purpose,epoch:s.epoch,sourceHash:s.source_hash}
     db.prepare('INSERT INTO reads VALUES (?,?,?,?,?)').run(receipt.id,session,purpose,s.epoch,s.source_hash)
     return {receipt,observed:parse(s.source)}
   })
 }
 function publish(source){
   need(!remoteEnabled&&!groupEnabled,'remote publication requires receiver fence')
   resolveRevenue(source)
   return transaction(()=>{const a=state(),epoch=a.epoch+1;need(Number.isSafeInteger(epoch),'epoch exhausted')
     db.prepare('INSERT INTO snapshots VALUES (?,?,?)').run(epoch,digest(source),JSON.stringify(source))
     db.prepare('UPDATE authority SET epoch=?,current_commit=NULL WHERE singleton=1').run(epoch)
     return {epoch,sourceHash:digest(source)}
   })
 }
 function validateCommit({session,requestId,receipt,result}){
   if(!str(session)||!str(requestId)||!exact(receipt,['id','session','purpose','epoch','sourceHash'])||!str(receipt.id)||!obj(result))return refusal('invalid-request')
     if(bootstrapPending())return refusal('bootstrap-pending')
     if(pending())return refusal('publication-pending')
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
     return {status:'eligible',read:r}
 }
 function insertCommit(id,{session,requestId,receipt,result}){
   const r=readRow(receipt.id)
   db.prepare('INSERT INTO commits VALUES (?,?,?,?,?,?,?)').run(id,r.epoch,session,requestId,r.id,digest(result),JSON.stringify(result))
   need(db.prepare('UPDATE authority SET current_commit=? WHERE singleton=1 AND epoch=? AND current_commit IS NULL').run(id,r.epoch).changes===1,'CAS failed inside transaction')
   return {status:'committed',commitId:id,epoch:r.epoch}
 }
 function commit(request){
   return transaction(()=>{
     const v=validateCommit(request)
     if(v.status!=='eligible')return v
     if(commitAdmissionEnabled)return refusal('commit-admission-required')
     return insertCommit(randomUUID(),request)
   })
 }
 let commitChallenge=null
 const commitAdmissionPin=()=>commitAdmissionEnabled?{id:db.prepare('SELECT id FROM group_admission WHERE singleton=1').get().id,namespace:db.prepare('SELECT namespace FROM group_state').get().namespace}:null
 function commitCheckpoint(id,request){
   const a=state(),g=db.prepare('SELECT * FROM group_state').get()
   return {namespace:g.namespace,epoch:a.epoch,token:g.token,sourceHash:a.source_hash,membersHash:g.members_hash,commit:{commitId:id,readId:request.receipt.id,session:request.session,resultHash:digest(request.result)}}
 }
 function prepareGroupCommit(request,prior){
   return transaction(()=>{
     commitChallenge=null
     if(!commitAdmissionEnabled)return refusal('commit-admission-not-enabled')
     if(!exact(request,['session','requestId','receipt','result']))return refusal('invalid-request')
     const v=validateCommit(request);if(v.status==='idempotent')return groupCheckpoint(prior)&&digest(prior)===digest(commitCheckpoint(v.commitId,request))?v:refusal('witness-commit-conflict')
     if(v.status!=='eligible')return v
     if(!groupCheckpoint(prior))return refusal('invalid-witness-head')
     const p=commitIntent(),id=p?.id??randomUUID()
     if(p&&digest(parse(p.request))!==digest(request))return refusal('different-commit-pending')
     const next=commitCheckpoint(id,request)
     if(prior.epoch!==next.epoch||!extendsCheckpoint(prior,next)||prior.commit!==null&&(!p||digest(prior)!==digest(next)))return refusal('witness-commit-conflict')
     if(!p)db.prepare('INSERT INTO group_commit_intent VALUES(1,?,?)').run(id,JSON.stringify(request))
     commitChallenge={id:commitAdmissionPin().id,nonce:randomUUID(),priorHash:digest(prior),intentHash:digest(request),checkpoint:next}
     return {status:'prepared',request:structuredClone(commitChallenge)}
   })
 }
 function resumeGroupCommit(){return transaction(()=>{const p=commitIntent();return p?{commitId:p.id,request:parse(p.request)}:null})}
 function finishGroupCommit(receipt){
   return transaction(()=>{
     const challenge=commitChallenge;commitChallenge=null
     const p=commitIntent()
     if(!p||!challenge)return refusal('no-commit-challenge')
     const request=parse(p.request),v=validateCommit(request)
     if(v.status!=='eligible')return v
     const pin=db.prepare('SELECT id,publicKey FROM group_admission WHERE singleton=1').get()
     if(challenge.intentHash!==digest(request)||digest(challenge.checkpoint)!==digest(commitCheckpoint(p.id,request))||!verifyCommitAdmission(pin,receipt,challenge))return refusal('commit-admission-required')
     const result=insertCommit(p.id,request)
     db.prepare('INSERT INTO group_commit_receipts VALUES(?,?,?)').run(p.id,JSON.stringify(receipt),digest(receipt))
     db.exec('DELETE FROM group_commit_intent')
     return result
   })
 }
 function inspectGroupCommitAdmission(id){
   if(!commitAdmissionEnabled)return null
   return transaction(()=>{
     const row=db.prepare('SELECT w.*,c.epoch,c.read_id,c.session,c.request_id,c.result_hash,c.result,r.source_hash,r.purpose FROM group_commit_receipts w JOIN commits c ON c.id=w.commit_id JOIN reads r ON r.id=c.read_id WHERE w.commit_id=?').get(id)
     if(!row)return null
     const receipt=parse(row.receipt),q=receipt.request,cp=q?.checkpoint,pin=db.prepare('SELECT id,publicKey FROM group_admission WHERE singleton=1').get()
     const request={session:row.session,requestId:row.request_id,receipt:{id:row.read_id,session:row.session,purpose:row.purpose,epoch:row.epoch,sourceHash:row.source_hash},result:parse(row.result)}
     need(digest(receipt)===row.receipt_hash&&verifyCommitAdmission(pin,receipt,q)&&q.intentHash===digest(request)&&cp.epoch===row.epoch&&cp.sourceHash===row.source_hash&&cp.commit.commitId===id&&cp.commit.readId===row.read_id&&cp.commit.session===row.session&&cp.commit.resultHash===row.result_hash&&digest(request.result)===row.result_hash,'corrupt commit admission journal')
     return {commitId:id,epoch:row.epoch,receiptHash:row.receipt_hash,checkpointHash:digest(cp)}
   })
 }
 /** Never hand out a current permit for an archived or now obsolete commit.
  * This read is a point-in-time observation, not a future publish guarantee. */
 function current(){
   const row=db.prepare('SELECT a.epoch AS active_epoch,c.*,s.source_hash,r.source_hash AS read_hash,r.epoch AS read_epoch,r.session AS read_session,r.purpose FROM authority a JOIN commits c ON c.id=a.current_commit JOIN snapshots s ON s.epoch=a.epoch JOIN reads r ON r.id=c.read_id WHERE a.singleton=1'+(remoteEnabled?' AND NOT EXISTS (SELECT 1 FROM remote_intent)':groupEnabled?' AND NOT EXISTS (SELECT 1 FROM group_intent)':'')+(managedBootstrap?' AND EXISTS (SELECT 1 FROM group_bootstrap WHERE singleton=1 AND activated=1)':'')).get()
   if(!row||row.active_epoch!==row.epoch||row.read_epoch!==row.epoch||row.read_hash!==row.source_hash||row.read_session!==row.session||row.purpose!=='current'||digest(parse(row.result))!==row.result_hash)return null
   return {commitId:row.id,epoch:row.epoch,result:parse(row.result),scope:'current'}
 }
 function archive(id){
   const row=db.prepare('SELECT id,epoch,result,result_hash FROM commits WHERE id=?').get(id)
   if(!row||digest(parse(row.result))!==row.result_hash)return null
   return {commitId:row.id,epoch:row.epoch,result:parse(row.result),scope:'archive'}
 }
 // Persist intent before any HTTP call. Finish only with exact authenticated
 // receiver fence receipt. A lost receipt is recoverable by replaying intent.
 const remoteRequired=()=>{need(remoteEnabled,'remote authority not initialized');need(typeof remoteKey==='string'&&remoteKey.length>=32,'remote key required')}
 const fenceFor=p=>({namespace:remoteState().namespace,epoch:p.epoch,token:p.token,sourceHash:p.source_hash})
 function prepareRemote(source){
   remoteRequired();resolveRevenue(source)
   return transaction(()=>{
     let p=pending()
     if(p){need(p.source_hash===digest(source),'different publication pending')}
     else{
       const next=state().epoch+1;need(Number.isSafeInteger(next),'epoch exhausted')
       db.prepare('INSERT INTO remote_intent VALUES(1,?,?,?,?)').run(next,randomUUID(),digest(source),JSON.stringify(source));p=pending()
     }
     return sign(remoteKey,'fence',fenceFor(p))
   })
 }
 function resumeRemote(){remoteRequired();return transaction(()=>{const p=pending();return p?sign(remoteKey,'fence',fenceFor(p)):null})}
 function finishRemote(ack){
   remoteRequired()
   return transaction(()=>{
     if(!verify(remoteKey,ack,'fence-ack')||!fenceBody(ack.body))return refusal('invalid-fence-ack')
     const p=pending(),a=state(),r=remoteState()
     if(!p)return digest(ack.body)===digest({namespace:r.namespace,epoch:a.epoch,token:r.token,sourceHash:a.source_hash})?{status:'idempotent',epoch:a.epoch}:refusal('no-matching-intent')
     if(digest(ack.body)!==digest(fenceFor(p))||p.epoch!==a.epoch+1)return refusal('wrong-fence-ack')
     need(digest(parse(p.source))===p.source_hash,'intent corruption')
     db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(p.epoch,p.source_hash,p.source)
     db.prepare('INSERT INTO remote_fences VALUES(?,?,?,?)').run(p.epoch,p.token,p.source_hash,digest(ack))
     db.prepare('UPDATE authority SET epoch=?,current_commit=NULL WHERE singleton=1').run(p.epoch)
     db.prepare('UPDATE remote_state SET token=? WHERE singleton=1').run(p.token)
     db.exec('DELETE FROM remote_intent')
     return {status:'published',epoch:p.epoch}
   })
 }
 function remoteEnvelope(){
   remoteRequired();need(!managedDispatch,'managed dispatch requires lease')
   return transaction(()=>{
     const c=current();if(!c)return null
     const a=state(),r=remoteState(),row=db.prepare('SELECT * FROM commits WHERE id=?').get(c.commitId)
     return sign(remoteKey,'delivery',{namespace:r.namespace,epoch:c.epoch,token:r.token,sourceHash:a.source_hash,commitId:c.commitId,readId:row.read_id,session:row.session,resultHash:row.result_hash,result:c.result})
   })
 }
 function ackRemote(ack){
   remoteRequired();need(!managedDispatch,'managed dispatch requires lease settlement')
   return transaction(()=>{
     if(!verify(remoteKey,ack,'delivery-ack'))return refusal('invalid-delivery-ack')
     const c=current();if(!c)return refusal('not-current')
     const a=state(),r=remoteState(),row=db.prepare('SELECT * FROM commits WHERE id=?').get(c.commitId)
     const b=receiptBody({namespace:r.namespace,epoch:c.epoch,token:r.token,sourceHash:a.source_hash,commitId:c.commitId,readId:row.read_id,session:row.session,resultHash:row.result_hash})
     if(digest(b)!==digest(ack.body))return refusal('wrong-delivery-ack')
     const out=db.prepare('SELECT status,ack_hash FROM remote_outbox WHERE commit_id=?').get(c.commitId)
     need(out&&out.status!=='revoked','invalid outbox')
     need(out.status!=='delivered'||out.ack_hash===digest(ack),'ACK receipt conflict')
     db.prepare("UPDATE remote_outbox SET status='delivered',ack_hash=? WHERE commit_id=?").run(digest(ack),c.commitId)
     return {status:out.status==='delivered'?'idempotent':'delivered'}
   })
 }
 function inspectRemote(id){
   remoteRequired()
   return transaction(()=>{
     const row=db.prepare('SELECT c.*,r.source_hash AS read_hash,r.epoch AS read_epoch,r.session AS read_session,r.purpose,s.source_hash,s.source,o.status,o.ack_hash FROM commits c JOIN reads r ON r.id=c.read_id JOIN snapshots s ON s.epoch=c.epoch JOIN remote_outbox o ON o.commit_id=c.id WHERE c.id=?').get(id)
     if(!row)return null
     const source=parse(row.source),result=parse(row.result)
     need(row.read_epoch===row.epoch&&row.read_session===row.session&&row.purpose==='current'&&row.read_hash===row.source_hash&&digest(source)===row.source_hash&&digest(result)===row.result_hash,'corrupt remote journal binding')
     return {commitId:row.id,epoch:row.epoch,activeEpoch:state().epoch,sourceHash:row.source_hash,source,readId:row.read_id,session:row.session,resultHash:row.result_hash,result,status:row.status,ackHash:row.ack_hash}
   })
 }
 function remoteStatus(){remoteRequired();return transaction(()=>({epoch:state().epoch,pending:pending()?.epoch??null,fences:db.prepare('SELECT epoch,ack_hash AS ackHash FROM remote_fences ORDER BY epoch').all(),outbox:db.prepare('SELECT epoch,status,ack_hash AS ackHash FROM remote_outbox ORDER BY epoch').all()}))}
 const dispatch=createRemoteDispatch({db,transaction,current,state,remoteState,remoteRequired,remoteKey,enabled:managedDispatch})
 const group=createGroup({db,transaction,current,state,enabled:groupEnabled,keys:groupKeys,managed:managedGroup,managedFence,managedBootstrap,admissionEnabled,commitIntent})
 return {...group,...dispatch,read,publish,commit,commitAdmissionPin,prepareGroupCommit,resumeGroupCommit,finishGroupCommit,inspectGroupCommitAdmission,current,archive,prepareRemote,resumeRemote,finishRemote,remoteEnvelope,ackRemote,inspectRemote,remoteStatus,close:()=>db.close()}
}
