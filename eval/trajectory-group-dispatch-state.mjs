/** V25 per-destination durable leases. All changes share the source CAS txn. */
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {sign,verify,need,str} from './trajectory-remote-wire.mjs'
import {identity,binding} from './trajectory-group-wire.mjs'
import {MAX_REMOTE_ATTEMPTS,REMOTE_LEASE_MS,validLeaseMs,retryDelay} from './trajectory-remote-dispatch-state.mjs'
export const validGroupDispatch=c=>c&&['manual','wall'].includes(c.clock)&&validLeaseMs(c.leaseMs??REMOTE_LEASE_MS)
export const groupDispatchSchema=`
CREATE TABLE group_dispatch_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode IN ('manual','wall')),highwater INTEGER NOT NULL,lease_ms INTEGER NOT NULL);
CREATE TABLE group_dispatch_queue(commit_id TEXT NOT NULL,member TEXT NOT NULL,deliveries INTEGER NOT NULL DEFAULT 0 CHECK(deliveries BETWEEN 0 AND 3),reconciles INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT REFERENCES group_dispatch_attempts(id),PRIMARY KEY(commit_id,member),FOREIGN KEY(commit_id,member) REFERENCES group_outbox(commit_id,member));
CREATE TABLE group_dispatch_attempts(id TEXT PRIMARY KEY,commit_id TEXT NOT NULL,member TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('delivery','reconcile')),ordinal INTEGER NOT NULL,owner TEXT NOT NULL,issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,outcome TEXT NOT NULL CHECK(outcome IN ('active','expired','unknown','delivered','sealed','revoked')),UNIQUE(commit_id,member,kind,ordinal),FOREIGN KEY(commit_id,member) REFERENCES group_outbox(commit_id,member));
CREATE TRIGGER group_dispatch_enqueue AFTER INSERT ON group_outbox BEGIN
 INSERT INTO group_dispatch_queue(commit_id,member) VALUES(NEW.commit_id,NEW.member);
END;
CREATE TRIGGER group_dispatch_revoke AFTER UPDATE OF status ON group_outbox WHEN NEW.status='revoked' AND OLD.status<>'revoked' BEGIN
 UPDATE group_dispatch_attempts SET outcome='revoked' WHERE commit_id=NEW.commit_id AND member=NEW.member AND outcome='active';
 UPDATE group_dispatch_queue SET lease_id=NULL WHERE commit_id=NEW.commit_id AND member=NEW.member;
END;`
export function initializeGroupDispatch(db,c){
 need(validGroupDispatch(c),'invalid managed group clock')
 db.prepare('INSERT INTO group_dispatch_clock VALUES(1,?,?,?)').run(c.clock,c.clock==='manual'?0:Date.now(),c.leaseMs??REMOTE_LEASE_MS)
}
export function createGroupDispatch({db,transaction,current,bodyFor,enabled}){
 const required=()=>need(enabled,'managed group dispatch not initialized')
 const refuse=reason=>({status:'rejected',reason})
 const config=()=>db.prepare('SELECT * FROM group_dispatch_clock').get()
 function now(){
   const c=config(),t=c.mode==='manual'?c.highwater:Math.max(c.highwater,Date.now())
   need(Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-100000,'group clock overflow')
   if(t!==c.highwater)db.prepare('UPDATE group_dispatch_clock SET highwater=?').run(t)
   return t
 }
 function advanceGroupClock(ms){
   required();need(Number.isSafeInteger(ms)&&ms>=0,'invalid clock delta')
   return transaction(()=>{const c=config(),t=c.highwater+ms;need(c.mode==='manual'&&Number.isSafeInteger(t)&&t<=Number.MAX_SAFE_INTEGER-100000,'invalid clock advance');db.prepare('UPDATE group_dispatch_clock SET highwater=?').run(t);return t})
 }
 const queue=(id,member)=>db.prepare('SELECT q.*,o.status,o.ack_hash FROM group_dispatch_queue q JOIN group_outbox o USING(commit_id,member) WHERE q.commit_id=? AND q.member=?').get(id,member)
 const attempt=id=>id?db.prepare('SELECT * FROM group_dispatch_attempts WHERE id=?').get(id):null
 function release(q,l,outcome,next){
   need(db.prepare("UPDATE group_dispatch_attempts SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'group lease outcome conflict')
   need(db.prepare('UPDATE group_dispatch_queue SET lease_id=NULL,next_at=? WHERE commit_id=? AND member=? AND lease_id=?').run(next,q.commit_id,q.member,l.id).changes===1,'group lease release conflict')
 }
 function claimGroup(member,owner){
   required();need(identity(member)&&str(owner),'invalid group dispatcher scope')
   return transaction(()=>{
     const t=now(),c=current();if(!c)return {status:'idle'}
     let q=queue(c.commitId,member);if(!q)return {status:'idle'}
     if(q.status!=='pending')return {status:q.status}
     if(q.lease_id){
       const l=attempt(q.lease_id);need(l?.outcome==='active'&&l.member===member&&l.commit_id===c.commitId,'corrupt group lease')
       if(t<l.expires_at)return {status:'busy',nextAt:l.expires_at}
       release(q,l,'expired',l.expires_at+retryDelay(l.ordinal));q=queue(c.commitId,member)
     }
     if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
     const kind=q.deliveries<MAX_REMOTE_ATTEMPTS?'delivery':'reconcile',ordinal=(kind==='delivery'?q.deliveries:q.reconciles)+1,id=randomUUID(),expires=t+config().lease_ms
     const b=bodyFor(member);need(b&&b.body.commitId===c.commitId,'missing group destination')
     db.prepare('INSERT INTO group_dispatch_attempts VALUES(?,?,?,?,?,?,?,?,?)').run(id,c.commitId,member,kind,ordinal,owner,t,expires,'active')
     db.prepare('UPDATE group_dispatch_queue SET lease_id=?,deliveries=deliveries+?,reconciles=reconciles+? WHERE commit_id=? AND member=?').run(id,kind==='delivery'?1:0,kind==='reconcile'?1:0,c.commitId,member)
     const bind=binding(b.body),lease={id,member,owner,commitId:c.commitId,kind,ordinal,expiresAt:expires}
     return {status:'claimed',lease,lookup:sign(b.key,'group-dispatch-lookup',{binding:bind,attemptId:id}),message:kind==='delivery'?sign(b.key,'group-dispatch-delivery',{delivery:b.body,attemptId:id,ordinal}):sign(b.key,'group-dispatch-seal',{binding:bind,attemptId:id})}
   })
 }
 function leased(member,owner,id,t){
   const c=current(),l=attempt(id);if(!c||!l||l.member!==member||l.owner!==owner||l.commit_id!==c.commitId||l.outcome!=='active'||t>=l.expires_at)return null
   const q=queue(c.commitId,member)
   if(!q||q.status!=='pending'||q.lease_id!==id)return null
   return {c,l,q}
 }
 function failGroup(member,owner,id){
   required();return transaction(()=>{const t=now(),a=leased(member,owner,id,t);if(!a)return refuse('stale-lease');const next=t+retryDelay(a.l.ordinal);release(a.q,a.l,'unknown',next);return {status:'retry',nextAt:next}})
 }
 function settleGroup(member,owner,id,ack){
   required();return transaction(()=>{
     const t=now(),a=leased(member,owner,id,t);if(!a)return refuse('stale-lease')
     const b=bodyFor(member);need(b,'missing leased destination')
     const delivered=verify(b.key,ack,'group-delivery-ack'),sealed=verify(b.key,ack,'group-dispatch-exhausted')
     if((!delivered&&!sealed)||digest(ack.body)!==digest(binding(b.body)))return refuse('wrong-receipt')
     if(sealed&&(a.l.kind!=='reconcile'||a.q.deliveries!==MAX_REMOTE_ATTEMPTS))return refuse('premature-exhaustion')
     const status=delivered?'delivered':'exhausted'
     need(db.prepare("UPDATE group_outbox SET status=?,ack_hash=? WHERE commit_id=? AND member=? AND status='pending'").run(status,digest(ack),a.c.commitId,member).changes===1,'group settlement conflict')
     release(a.q,a.l,delivered?'delivered':'sealed',t)
     return {status}
   })
 }
 function groupDispatchClock(){required();return transaction(()=>({now:now(),mode:config().mode,leaseMs:config().lease_ms}))}
 function groupDispatchStatus(id,member){
   required();return transaction(()=>{
     const t=now(),q=queue(id,member);if(!q)return null
     const rows=db.prepare('SELECT kind,ordinal,owner,issued_at AS issuedAt,expires_at AS expiresAt,outcome FROM group_dispatch_attempts WHERE commit_id=? AND member=? ORDER BY issued_at,kind,ordinal').all(id,member),l=attempt(q.lease_id)
     return {member,status:q.status,deliveries:q.deliveries,reconciles:q.reconciles,now:t,nextAt:q.next_at,lease:l?{owner:l.owner,kind:l.kind,ordinal:l.ordinal,expiresAt:l.expires_at}:null,ackHash:q.ack_hash,attempts:rows}
   })
 }
 return {claimGroup,failGroup,settleGroup,groupDispatchClock,advanceGroupClock,groupDispatchStatus}
}
