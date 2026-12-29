/** V26: durable coordination for the exact V24 immutable fence requirements.
 * No exhaustion state: only a verified member ACK can unblock publication. */
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {need,str,verify} from './trajectory-remote-wire.mjs'
import {identity,groupFence} from './trajectory-group-wire.mjs'
import {REMOTE_LEASE_MS,validLeaseMs,retryDelay} from './trajectory-remote-dispatch-state.mjs'
export const validFenceDispatch=c=>c&&['manual','wall'].includes(c.clock)&&validLeaseMs(c.leaseMs??REMOTE_LEASE_MS)
export const fenceDispatchSchema=`
CREATE TABLE group_fence_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode IN ('manual','wall')),highwater INTEGER NOT NULL,lease_ms INTEGER NOT NULL);
CREATE TABLE group_fence_queue(epoch INTEGER NOT NULL,member TEXT NOT NULL,claims INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT REFERENCES group_fence_attempts(id),PRIMARY KEY(epoch,member),FOREIGN KEY(epoch,member) REFERENCES group_requirements(epoch,member));
CREATE TABLE group_fence_attempts(id TEXT PRIMARY KEY,epoch INTEGER NOT NULL,member TEXT NOT NULL,ordinal INTEGER NOT NULL,owner TEXT NOT NULL,issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,outcome TEXT NOT NULL CHECK(outcome IN ('active','expired','unknown','acked')),UNIQUE(epoch,member,ordinal),FOREIGN KEY(epoch,member) REFERENCES group_requirements(epoch,member));
CREATE TRIGGER group_fence_enqueue AFTER INSERT ON group_requirements BEGIN
 INSERT INTO group_fence_queue(epoch,member) VALUES(NEW.epoch,NEW.member);
END;`
export function initializeFenceDispatch(db,c){
 need(validFenceDispatch(c),'invalid managed fence clock')
 db.prepare('INSERT INTO group_fence_clock VALUES(1,?,?,?)').run(c.clock,c.clock==='manual'?0:Date.now(),c.leaseMs??REMOTE_LEASE_MS)
}
export const intentBinding=p=>p?{epoch:p.epoch,token:p.token,sourceHash:p.source_hash,membersHash:p.members_hash}:null
export const sameIntent=(p,b)=>!!p&&!!b&&digest(intentBinding(p))===digest(b)
export function createFenceDispatch({db,transaction,intent,reqs,signed,keyFor,enabled}){
 const required=()=>need(enabled,'managed fence dispatch not initialized')
 const refuse=reason=>({status:'rejected',reason})
 const config=()=>db.prepare('SELECT * FROM group_fence_clock').get()
 function now(){
   const c=config(),t=c.mode==='manual'?c.highwater:Math.max(c.highwater,Date.now())
   need(Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-100000,'fence clock overflow')
   if(t!==c.highwater)db.prepare('UPDATE group_fence_clock SET highwater=?').run(t)
   return t
 }
 function advanceFenceClock(ms){
   required();need(Number.isSafeInteger(ms)&&ms>=0,'invalid clock delta')
   return transaction(()=>{const c=config(),t=c.highwater+ms;need(c.mode==='manual'&&Number.isSafeInteger(t)&&t<=Number.MAX_SAFE_INTEGER-100000,'invalid clock advance');db.prepare('UPDATE group_fence_clock SET highwater=?').run(t);return t})
 }
 const queue=(e,m)=>db.prepare('SELECT q.*,r.ack_hash,r.body,r.key_hash FROM group_fence_queue q JOIN group_requirements r USING(epoch,member) WHERE q.epoch=? AND q.member=?').get(e,m)
 const attempt=id=>id?db.prepare('SELECT * FROM group_fence_attempts WHERE id=?').get(id):null
 function release(q,l,outcome,next){
   need(db.prepare("UPDATE group_fence_attempts SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'fence lease outcome conflict')
   need(db.prepare('UPDATE group_fence_queue SET lease_id=NULL,next_at=? WHERE epoch=? AND member=? AND lease_id=?').run(next,q.epoch,q.member,l.id).changes===1,'fence lease release conflict')
 }
 function claimFence(expected,member,owner){
   required();need(identity(member)&&str(owner),'invalid fence dispatcher scope')
   return transaction(()=>{
     const p=intent();if(!sameIntent(p,expected))return refuse('no-matching-intent')
     const t=now();let q=queue(p.epoch,member);if(!q)return refuse('not-required')
     if(q.ack_hash)return {status:'acked'}
     if(q.lease_id){
       const l=attempt(q.lease_id);need(l?.outcome==='active'&&l.member===member&&l.epoch===p.epoch,'corrupt fence lease')
       if(t<l.expires_at)return {status:'busy',nextAt:l.expires_at}
       release(q,l,'expired',l.expires_at+retryDelay(l.ordinal));q=queue(p.epoch,member)
     }
     if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
     const ordinal=q.claims+1,id=randomUUID(),expires=t+config().lease_ms
     need(Number.isSafeInteger(ordinal),'fence claims exhausted integer range')
     const message=signed(q)
     db.prepare('INSERT INTO group_fence_attempts VALUES(?,?,?,?,?,?,?,?)').run(id,p.epoch,member,ordinal,owner,t,expires,'active')
     db.prepare('UPDATE group_fence_queue SET lease_id=?,claims=claims+1 WHERE epoch=? AND member=?').run(id,p.epoch,member)
     return {status:'claimed',lease:{id,epoch:p.epoch,member,owner,ordinal,expiresAt:expires},message}
   })
 }
 function leased(expected,member,owner,id,t){
   const p=intent(),l=attempt(id);if(!sameIntent(p,expected)||!l||l.epoch!==p.epoch||l.member!==member||l.owner!==owner||l.outcome!=='active'||t>=l.expires_at)return null
   const q=queue(p.epoch,member);if(!q||q.ack_hash||q.lease_id!==id)return null
   return {l,q}
 }
 function failFence(expected,member,owner,id){
   required();return transaction(()=>{const t=now(),a=leased(expected,member,owner,id,t);if(!a)return refuse('stale-fence-lease');const next=t+retryDelay(a.l.ordinal);release(a.q,a.l,'unknown',next);return {status:'retry',nextAt:next}})
 }
 function settleFence(expected,member,owner,id,ack){
   required();return transaction(()=>{
     const t=now(),a=leased(expected,member,owner,id,t);if(!a)return refuse('stale-fence-lease')
     const q=a.q,key=keyFor(q)
     if(!groupFence(ack?.body)||!verify(key,ack,'group-fence-ack')||digest(ack.body)!==digest(JSON.parse(q.body)))return refuse('wrong-member-fence-ack')
     need(db.prepare('UPDATE group_requirements SET ack_hash=? WHERE epoch=? AND member=? AND ack_hash IS NULL').run(digest(ack),q.epoch,member).changes===1,'fence ACK conflict')
     release(q,a.l,'acked',t)
     return {status:'acked'}
   })
 }
 function fenceClock(){required();return transaction(()=>({now:now(),mode:config().mode,leaseMs:config().lease_ms}))}
 function fenceStatus(epoch){
   required();return transaction(()=>{
     const t=now(),rows=reqs(epoch).map(r=>{
       const q=queue(epoch,r.member);need(q,'missing fence queue')
       const l=attempt(q.lease_id),attempts=db.prepare('SELECT ordinal,owner,issued_at AS issuedAt,expires_at AS expiresAt,outcome FROM group_fence_attempts WHERE epoch=? AND member=? ORDER BY ordinal').all(epoch,r.member)
       return {member:r.member,action:JSON.parse(r.body).action,acked:!!r.ack_hash,ackHash:r.ack_hash,claims:q.claims,nextAt:q.next_at,lease:l?{owner:l.owner,ordinal:l.ordinal,expiresAt:l.expires_at}:null,attempts}
     })
     return {epoch,now:t,rows}
   })
 }
 return {claimFence,failFence,settleFence,fenceClock,advanceFenceClock,fenceStatus}
}
