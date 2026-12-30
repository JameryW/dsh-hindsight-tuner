/** V24: one trusted source, immutable membership intent, per-member fences
 * and outbox. All source mutation is inside the existing CAS transaction.
 * No network calls inside transactions. V25 adds opt-in managed dispatch. */
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {sign,verify,need,str,exact} from './trajectory-remote-wire.mjs'
import {members,memberName,generation,membershipHash,keyHash,groupFence,groupBinding,binding,groupReadChallenge,groupReadProof} from './trajectory-group-wire.mjs'
import {admissionPin,verifyAdmission} from './trajectory-group-admission-wire.mjs'
import {groupCheckpoint,extendsCheckpoint} from './trajectory-group-witness-wire.mjs'
import {createGroupDispatch} from './trajectory-group-dispatch-state.mjs'
import {createFenceDispatch,intentBinding,sameIntent} from './trajectory-group-fence-state.mjs'
export const groupSchema=`
CREATE TABLE group_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),namespace TEXT NOT NULL,token TEXT NOT NULL,members_hash TEXT NOT NULL);
CREATE TABLE group_members(member TEXT PRIMARY KEY,key_hash TEXT NOT NULL UNIQUE,status TEXT NOT NULL CHECK(status IN ('active','retired')));
CREATE TABLE group_intent(singleton INTEGER PRIMARY KEY CHECK(singleton=1),epoch INTEGER NOT NULL,token TEXT NOT NULL,source_hash TEXT NOT NULL,source TEXT NOT NULL,members TEXT NOT NULL,members_hash TEXT NOT NULL);
CREATE TABLE group_requirements(epoch INTEGER NOT NULL,member TEXT NOT NULL,key_hash TEXT NOT NULL,body TEXT NOT NULL,ack_hash TEXT,PRIMARY KEY(epoch,member));
CREATE TABLE group_outbox(commit_id TEXT NOT NULL REFERENCES commits(id),member TEXT NOT NULL REFERENCES group_members(member),epoch INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','delivered','revoked','exhausted')),ack_hash TEXT,PRIMARY KEY(commit_id,member));
CREATE TRIGGER group_enqueue AFTER UPDATE OF current_commit ON authority
WHEN NEW.current_commit IS NOT NULL AND NEW.current_commit IS NOT OLD.current_commit
BEGIN
 INSERT INTO group_outbox SELECT NEW.current_commit,member,NEW.epoch,'pending',NULL FROM group_members WHERE status='active';
END;
CREATE TRIGGER group_revoke AFTER UPDATE OF epoch ON authority WHEN NEW.epoch<>OLD.epoch
BEGIN
 UPDATE group_outbox SET status='revoked' WHERE epoch<>NEW.epoch AND status<>'revoked';
END;`
// V27 fresh opt-in only. The immutable initial intent uses the V26 queue.
export const groupBootstrapSchema=`
CREATE TABLE group_bootstrap(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding_hash TEXT NOT NULL,activated INTEGER NOT NULL CHECK(activated IN (0,1)));
`
export const groupAdmissionSchema=`
CREATE TABLE group_admission(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,publicKey TEXT NOT NULL);
`
const parse=JSON.parse
const rejected=reason=>({status:'rejected',reason})
function lookupKey(keys,id,fingerprint=null){
 need(keys&&Object.hasOwn(keys,id),'missing member key')
 const k=keys[id],h=keyHash(k);need(fingerprint===null||h===fingerprint,'member key mismatch');return k
}
export function initializeGroup(db,config){
 need(str(config.namespace)&&str(config.token),'invalid group bootstrap')
 const xs=members(config.members)
 const hashes=xs.map(id=>keyHash(lookupKey(config.keys,id)))
 need(new Set(hashes).size===xs.length,'member keys must be distinct')
 db.prepare('INSERT INTO group_state VALUES(1,?,?,?)').run(config.namespace,config.token,membershipHash(xs))
 for(let i=0;i<xs.length;i++)db.prepare("INSERT INTO group_members VALUES(?,?,'active')").run(xs[i],hashes[i])
}
export function initializeGroupBootstrap(db,config,source){
 const xs=members(config.members),sourceHash=digest(source),h=membershipHash(xs)
 const p={epoch:1,token:config.token,source_hash:sourceHash,members_hash:h}
 db.prepare('INSERT INTO group_bootstrap VALUES(1,?,0)').run(digest(intentBinding(p)))
 db.prepare('INSERT INTO group_intent VALUES(1,?,?,?,?,?,?)').run(1,p.token,sourceHash,JSON.stringify(source),JSON.stringify(xs),h)
 for(const id of xs){
   const body={namespace:config.namespace,epoch:1,token:p.token,sourceHash,membersHash:h,member:id,action:'join'}
   db.prepare('INSERT INTO group_requirements VALUES(?,?,?,?,NULL)').run(1,id,keyHash(lookupKey(config.keys,id)),JSON.stringify(body))
 }
}
export function createGroup({db,transaction,state,current,enabled,keys,managed=false,managedFence=false,managedBootstrap=false,admissionEnabled=false,commitIntent=()=>null}){
 const required=()=>need(enabled,'group authority not initialized')
 const gs=()=>db.prepare('SELECT * FROM group_state').get()
 const intent=()=>db.prepare('SELECT * FROM group_intent').get()
 const boot=()=>managedBootstrap?db.prepare('SELECT * FROM group_bootstrap WHERE singleton=1').get():null
 const bootPending=()=>managedBootstrap&&boot()?.activated!==1
 const all=()=>db.prepare('SELECT * FROM group_members ORDER BY member').all()
 const active=()=>all().filter(r=>r.status==='active').map(r=>r.member)
 const reqs=e=>db.prepare('SELECT * FROM group_requirements WHERE epoch=? ORDER BY member').all(e)
 const signed=r=>sign(lookupKey(keys,r.member,r.key_hash),'group-fence',parse(r.body))
 const pendingView=p=>p?{intent:intentBinding(p),missing:reqs(p.epoch).filter(r=>!r.ack_hash).map(r=>r.member)}:null
 const base=(s,g)=>({namespace:g.namespace,epoch:s.epoch,token:g.token,sourceHash:s.source_hash,membersHash:g.members_hash})
 function bootstrapGroup(){
   required();return transaction(()=>{
     if(managedBootstrap)return bootPending()?pendingView(intent()):null
     const a=state(),g=gs();need(a.epoch===1,'bootstrap closed')
     return all().map(r=>sign(lookupKey(keys,r.member,r.key_hash),'group-fence',{...base(a,g),member:r.member,action:'join'}))
   })
 }
 function prepareGroup(source,nextMembers=null){
   required();resolveRevenue(source)
   return transaction(()=>{
     need(!bootPending(),'initial bootstrap pending');need(!commitIntent(),'commit admission pending')
     const a=state(),g=gs(),old=active(),next=members(nextMembers??old),h=membershipHash(next),sourceHash=digest(source),p=intent()
     if(p){
       need(p.source_hash===sourceHash&&p.members_hash===h,'different group publication pending')
       return managedFence?pendingView(p):reqs(p.epoch).filter(r=>!r.ack_hash).map(signed)
     }
     const histories=all(),byId=new Map(histories.map(r=>[r.member,r])),used=new Set(histories.map(r=>r.key_hash))
     for(const id of next){
       const known=byId.get(id)
       if(known){need(known.status==='active','retired identity cannot rejoin');lookupKey(keys,id,known.key_hash);continue}
       const prior=histories.filter(r=>memberName(r.member)===memberName(id))
       need(!old.some(x=>memberName(x)===memberName(id))&&generation(id)>Math.max(0,...prior.map(r=>generation(r.member))),'retire old generation before rejoin')
       const kh=keyHash(lookupKey(keys,id));need(!used.has(kh),'member keys must be distinct');used.add(kh)
     }
     const e=a.epoch+1;need(Number.isSafeInteger(e),'epoch exhausted')
     const token=randomUUID(),b={namespace:g.namespace,epoch:e,token,sourceHash,membersHash:h}
     db.prepare('INSERT INTO group_intent VALUES(1,?,?,?,?,?,?)').run(e,token,sourceHash,JSON.stringify(source),JSON.stringify(next),h)
     for(const id of [...new Set([...old,...next])].sort()){
       const kh=keyHash(lookupKey(keys,id,byId.get(id)?.key_hash??null)),action=old.includes(id)?(next.includes(id)?'keep':'retire'):'join'
       db.prepare('INSERT INTO group_requirements VALUES(?,?,?,?,NULL)').run(e,id,kh,JSON.stringify({...b,member:id,action}))
     }
     return managedFence?pendingView(intent()):reqs(e).map(signed)
   })
 }
 function resumeGroup(){
   required();return transaction(()=>{const p=intent();return managedFence?pendingView(p):p?reqs(p.epoch).filter(r=>!r.ack_hash).map(signed):[]})
 }
 function ackGroupFence(ack){
   required();need(!managedFence,'managed fence requires lease settlement');return transaction(()=>{
     const p=intent(),b=ack?.body;if(!p||!groupFence(b)||b.epoch!==p.epoch)return rejected('no-matching-intent')
     const row=reqs(p.epoch).find(r=>r.member===b.member)
     if(!row||!verify(lookupKey(keys,row.member,row.key_hash),ack,'group-fence-ack')||digest(b)!==digest(parse(row.body)))return rejected('wrong-member-fence-ack')
     const h=digest(ack)
     if(row.ack_hash)return row.ack_hash===h?{status:'idempotent'}:rejected('fence-ack-conflict')
     db.prepare('UPDATE group_requirements SET ack_hash=? WHERE epoch=? AND member=?').run(h,p.epoch,row.member)
     return {status:'recorded'}
   })
 }
 // One fresh challenge per open authority handle; never persisted in a
 // backup. After uncertainty, ask the live witness for a new receipt.
 let challenge=null
 const pin=()=>db.prepare('SELECT id,publicKey FROM group_admission WHERE singleton=1').get()
 const candidate=p=>({namespace:gs().namespace,epoch:p.epoch,token:p.token,sourceHash:p.source_hash,membersHash:p.members_hash,commit:null})
 function prepareGroupAdmission(expected,prior){
   required();return transaction(()=>{
     challenge=null
     if(!admissionEnabled)return rejected('admission-not-enabled')
     const p=intent(),a=state(),identity=pin()
     if(!sameIntent(p,expected)||!admissionPin(identity))return rejected('no-matching-admission-intent')
     const next=candidate(p),rows=reqs(p.epoch)
     if(!groupCheckpoint(next)||!rows.length||rows.some(r=>!r.ack_hash))return rejected('admission-fences-pending')
     if(p.epoch!==(bootPending()?1:a.epoch+1)||digest(parse(p.source))!==p.source_hash||membershipHash(members(parse(p.members)))!==p.members_hash||rows.some(r=>{const b=parse(r.body);return !groupFence(b)||b.member!==r.member||['namespace','epoch','token','sourceHash','membersHash'].some(k=>b[k]!==next[k])})||db.prepare('SELECT count(*) AS n FROM group_fence_queue WHERE epoch=? AND lease_id IS NULL').get(p.epoch).n!==rows.length)return rejected('invalid-admission-intent')
     if(prior!==null&&!groupCheckpoint(prior))return rejected('invalid-witness-head')
     const replay=digest(prior)===digest(next)
     if(bootPending()){
       if(!replay&&prior!==null)return rejected('witness-head-mismatch')
     }else if(!replay){
       if(prior===null||prior.epoch!==a.epoch||!ancestry(prior,true)||p.epoch!==a.epoch+1)return rejected('witness-head-mismatch')
     }
     challenge={id:identity.id,nonce:randomUUID(),priorHash:digest(prior),checkpoint:next}
     return {status:'prepared',request:structuredClone(challenge)}
   })
 }
 function admitted(p,receipt){
   if(!admissionEnabled)return true
   const request=challenge;challenge=null
   return request!==null&&digest(request.checkpoint)===digest(candidate(p))&&verifyAdmission(pin(),receipt,request)
 }
 function finishGroup(expected=null,receipt=null){
   required();return transaction(()=>{
     const p=intent(),a=state();
     if(bootPending()){
       if(!sameIntent(p,expected))return rejected('no-matching-bootstrap')
       const b=boot(),g=gs(),rows=reqs(1),missing=rows.filter(r=>!r.ack_hash).map(r=>r.member),xs=members(parse(p.members))
       need(b&&p.epoch===1&&a.epoch===1&&a.current_commit===null&&digest(intentBinding(p))===b.binding_hash&&digest(parse(p.source))===p.source_hash&&a.source_hash===p.source_hash&&g.token===p.token&&g.members_hash===p.members_hash&&membershipHash(xs)===p.members_hash&&digest(active())===digest(xs)&&digest(rows.map(r=>r.member))===digest(xs),'bootstrap intent corruption')
       for(const r of rows){
         const expectedBody={...base(a,g),member:r.member,action:'join'}
         need(digest(parse(r.body))===digest(expectedBody)&&all().find(m=>m.member===r.member)?.key_hash===r.key_hash,'bootstrap requirement corruption')
       }
       if(missing.length)return {status:'pending',missing}
       need(db.prepare('SELECT count(*) AS n FROM group_fence_queue WHERE epoch=1 AND lease_id IS NULL').get().n===rows.length,'inconsistent bootstrap settlement')
       if(!admitted(p,receipt))return rejected('witness-admission-required')
       need(db.prepare('UPDATE group_bootstrap SET activated=1 WHERE singleton=1 AND activated=0').run().changes===1,'bootstrap activation conflict')
       db.exec('DELETE FROM group_intent')
       return {status:'activated',epoch:1,members:xs}
     }
     if(managedFence&&expected&&Number.isSafeInteger(expected.epoch)&&expected.epoch<=a.epoch){
       const old=reqs(expected.epoch),snap=db.prepare('SELECT source_hash FROM snapshots WHERE epoch=?').get(expected.epoch)
       if(old.length&&snap?.source_hash===expected.sourceHash&&old.every(r=>{
         const b=parse(r.body);return r.ack_hash&&sameIntent({epoch:b.epoch,token:b.token,source_hash:b.sourceHash,members_hash:b.membersHash},expected)
       }))return {status:managedBootstrap&&expected.epoch===1?'already-activated':'already-published',epoch:expected.epoch}
     }
     if(!p||managedFence&&!sameIntent(p,expected))return rejected('no-matching-intent')
     const rows=reqs(p.epoch),missing=rows.filter(r=>!r.ack_hash).map(r=>r.member)
     if(missing.length)return {status:'pending',missing}
     if(managedFence)need(db.prepare('SELECT count(*) AS n FROM group_fence_queue WHERE epoch=? AND lease_id IS NULL').get(p.epoch).n===rows.length,'inconsistent fence settlement')
     const next=members(parse(p.members))
     need(p.epoch===a.epoch+1&&digest(parse(p.source))===p.source_hash&&membershipHash(next)===p.members_hash,'group intent corruption')
     if(!admitted(p,receipt))return rejected('witness-admission-required')
     for(const r of rows){
       const b=parse(r.body)
       if(b.action==='join')db.prepare("INSERT INTO group_members VALUES(?,?,'active')").run(r.member,r.key_hash)
       if(b.action==='retire')db.prepare("UPDATE group_members SET status='retired' WHERE member=? AND status='active'").run(r.member)
     }
     need(digest(active())===digest(next),'group membership mismatch')
     db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(p.epoch,p.source_hash,p.source)
     db.prepare('UPDATE authority SET epoch=?,current_commit=NULL WHERE singleton=1').run(p.epoch)
     db.prepare('UPDATE group_state SET token=?,members_hash=? WHERE singleton=1').run(p.token,p.members_hash)
     db.exec('DELETE FROM group_intent')
     return {status:'published',epoch:p.epoch,members:next}
   })
 }
 function bodyFor(id){
   const c=current();if(!c)return null
   const r=db.prepare("SELECT m.key_hash,c.read_id,c.session,c.result_hash FROM group_outbox o JOIN group_members m ON m.member=o.member JOIN commits c ON c.id=o.commit_id WHERE o.commit_id=? AND o.member=? AND o.status<>'revoked' AND m.status='active'").get(c.commitId,id)
   if(!r)return null
   return {key:lookupKey(keys,id,r.key_hash),body:{...base(state(),gs()),member:id,commitId:c.commitId,readId:r.read_id,session:r.session,resultHash:r.result_hash,result:c.result}}
 }
 // Only activated managed history has durable exact fence requirements at
 // every epoch, including epoch one. No implicit adoption of legacy stores.
 function checkpointAt(e,allowPending=false){
   const a=state(),g=gs()
   if(!managedBootstrap||bootPending()||!Number.isSafeInteger(e)||e<1||e>a.epoch)return null
   const snap=db.prepare('SELECT * FROM snapshots WHERE epoch=?').get(e),rows=reqs(e)
   if(!snap||digest(parse(snap.source))!==snap.source_hash||!rows.length||rows.some(r=>!r.ack_hash))return null
   const b=parse(rows[0].body),cp={namespace:g.namespace,epoch:e,token:b.token,sourceHash:snap.source_hash,membersHash:b.membersHash,commit:null}
   if(!groupCheckpoint(cp)||rows.some(r=>{const v=parse(r.body);return !groupFence(v)||v.member!==r.member||['namespace','epoch','token','sourceHash','membersHash'].some(k=>v[k]!==cp[k])}))return null
   if(e===a.epoch&&(g.token!==cp.token||g.members_hash!==cp.membersHash||a.source_hash!==cp.sourceHash))return null
   const cs=db.prepare('SELECT c.*,r.epoch AS read_epoch,r.session AS read_session,r.source_hash AS read_hash,r.purpose FROM commits c JOIN reads r ON r.id=c.read_id WHERE c.epoch=?').all(e)
   if(cs.length>1)return null
   if(cs.length){const c=cs[0];if(c.read_epoch!==e||c.read_session!==c.session||c.read_hash!==cp.sourceHash||c.purpose!=='current'||digest(parse(c.result))!==c.result_hash)return null
     cp.commit={commitId:c.id,readId:c.read_id,session:c.session,resultHash:c.result_hash}}
   if(e===a.epoch&&(a.current_commit!==(cp.commit?.commitId??null)||cp.commit&&!allowPending&&!current()))return null
   return groupCheckpoint(cp)?cp:null
 }
 const ancestry=(prior,allowPending=false)=>prior===null||groupCheckpoint(prior)&&(()=>{const h=checkpointAt(prior.epoch,allowPending);return h!==null&&extendsCheckpoint(prior,h)})()
 function observeGroupCheckpoint(prior=null){
   required();return transaction(()=>{
     if(!managedBootstrap||bootPending()||intent())return rejected('checkpoint-not-active')
     if(!ancestry(prior))return rejected('witness-ancestry-mismatch')
     const cp=checkpointAt(state().epoch)
     return cp?{status:'observed',checkpoint:cp}:rejected('checkpoint-corruption')
   })
 }
 // Validation linearizes at this authority transaction, after the remote
 // observation. It neither repairs an outbox nor promises future freshness.
 function validateGroupRead(challenge,proof,witness=null){
   required();return transaction(()=>{
     if(!groupReadChallenge(challenge)||!groupReadProof(proof?.body)||proof.body.nonce!==challenge.nonce||proof.body.delivery.member!==challenge.member)return rejected('invalid-read-proof')
     const member=all().find(r=>r.member===challenge.member&&r.status==='active')
     if(!member)return rejected('inactive-member')
     if(!verify(lookupKey(keys,member.member,member.key_hash),proof,'group-read-proof'))return rejected('invalid-read-signature')
     if(bootPending()||intent())return rejected('publication-pending')
     if(witness!==null&&(!managedBootstrap||!exact(witness,['prior'])||!ancestry(witness.prior)||!checkpointAt(state().epoch)))return rejected('witness-ancestry-mismatch')
     const r=bodyFor(member.member)
     if(!r||digest(r.body)!==digest(proof.body.delivery))return rejected('not-authority-current')
     const out=db.prepare('SELECT status FROM group_outbox WHERE commit_id=? AND member=?').get(r.body.commitId,member.member)
     if(!out||!['pending','delivered'].includes(out.status))return rejected('destination-not-current')
     return {status:'verified',scope:'authority-observation',nonce:challenge.nonce,binding:binding(r.body),result:r.body.result,proofHash:digest(proof)}
   })
 }
 function groupEnvelope(id){
   required();need(!managed,'managed group requires lease');return transaction(()=>{const r=bodyFor(id);return r?sign(r.key,'group-delivery',r.body):null})
 }
 function ackGroupDelivery(ack){
   required();need(!managed,'managed group requires lease settlement');return transaction(()=>{
     const b=ack?.body;if(!groupBinding(b))return rejected('invalid-member-delivery-ack')
     const r=bodyFor(b.member)
     if(!r||!verify(r.key,ack,'group-delivery-ack')||digest(b)!==digest(binding(r.body)))return rejected('wrong-member-delivery-ack')
     const out=db.prepare('SELECT status,ack_hash FROM group_outbox WHERE commit_id=? AND member=?').get(b.commitId,b.member),h=digest(ack)
     if(out.status==='delivered')return out.ack_hash===h?{status:'idempotent'}:rejected('delivery-ack-conflict')
     db.prepare("UPDATE group_outbox SET status='delivered',ack_hash=? WHERE commit_id=? AND member=?").run(h,b.commitId,b.member)
     return {status:'delivered'}
   })
 }
 function inspectGroup(id){
   required();return transaction(()=>{
     const r=db.prepare('SELECT c.*,r.source_hash AS read_hash,r.epoch AS read_epoch,r.session AS read_session,r.purpose,s.source_hash,s.source FROM commits c JOIN reads r ON r.id=c.read_id JOIN snapshots s ON s.epoch=c.epoch WHERE c.id=?').get(id)
     if(!r)return null
     const source=parse(r.source),result=parse(r.result),destinations=db.prepare('SELECT member,status,ack_hash AS ackHash FROM group_outbox WHERE commit_id=? ORDER BY member').all(id)
     need(destinations.length>0&&r.read_epoch===r.epoch&&r.read_session===r.session&&r.purpose==='current'&&r.read_hash===r.source_hash&&digest(source)===r.source_hash&&digest(result)===r.result_hash,'corrupt group journal binding')
     return {commitId:id,epoch:r.epoch,activeEpoch:state().epoch,sourceHash:r.source_hash,source,readId:r.read_id,session:r.session,resultHash:r.result_hash,result,destinations}
   })
 }
 function groupStatus(){
   required();return transaction(()=>{
     const a=state(),p=intent(),rows=db.prepare('SELECT epoch,member,status,ack_hash AS ackHash FROM group_outbox ORDER BY epoch,member').all()
     const now=rows.filter(r=>r.epoch===a.epoch),delivered=now.filter(r=>r.status==='delivered').length,exhausted=now.filter(r=>r.status==='exhausted').length
     return {epoch:a.epoch,...(managedBootstrap?{bootstrap:bootPending()?'pending':'active',activeEpoch:bootPending()?null:a.epoch}:{}),members:active(),pending:p?{epoch:p.epoch,required:reqs(p.epoch).length,acked:reqs(p.epoch).filter(r=>r.ack_hash).length}:null,
       aggregate:bootPending()?'bootstrapping':p?'fencing':!now.length?'empty':delivered===now.length?'delivered':exhausted===now.length?'exhausted':delivered+exhausted===now.length?'mixed-terminal':delivered+exhausted?'partial':'pending',outbox:rows}
   })
 }
 const fences=createFenceDispatch({db,transaction,intent,reqs,signed,keyFor:r=>lookupKey(keys,r.member,r.key_hash),enabled:managedFence})
 const dispatch=createGroupDispatch({db,transaction,current,bodyFor,enabled:managed})
 return {...fences,...dispatch,bootstrapGroup,prepareGroup,resumeGroup,ackGroupFence,finishGroup,prepareGroupAdmission,groupEnvelope,ackGroupDelivery,groupStatus,inspectGroup,validateGroupRead,observeGroupCheckpoint}
}
