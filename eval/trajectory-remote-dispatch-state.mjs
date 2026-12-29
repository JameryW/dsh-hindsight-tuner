/** V23 opt-in durable source-side dispatcher scheduler. All state transitions
 * run inside the authority's existing BEGIN IMMEDIATE transaction. */
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {sign,verify,receiptBody,need,str} from './trajectory-remote-wire.mjs'
export const MAX_REMOTE_ATTEMPTS=3, REMOTE_LEASE_MS=10000
export const validLeaseMs=x=>Number.isSafeInteger(x)&&x>=1000&&x<=60000
export const retryDelay=n=>Math.min(800,100*2**Math.min(3,Math.max(0,n-1)))
export const dispatchSchema=`
CREATE TABLE remote_dispatch_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL CHECK(mode IN ('manual','wall')), highwater INTEGER NOT NULL, lease_ms INTEGER NOT NULL);
CREATE TABLE remote_dispatch_queue(commit_id TEXT PRIMARY KEY REFERENCES remote_outbox(commit_id), deliveries INTEGER NOT NULL DEFAULT 0, reconciles INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, lease_id TEXT REFERENCES remote_dispatch_attempts(id));
CREATE TABLE remote_dispatch_attempts(id TEXT PRIMARY KEY, commit_id TEXT NOT NULL REFERENCES remote_outbox(commit_id), kind TEXT NOT NULL CHECK(kind IN ('delivery','reconcile')), ordinal INTEGER NOT NULL, owner TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('active','expired','unknown','delivered','sealed','revoked')), UNIQUE(commit_id,kind,ordinal));
CREATE TRIGGER remote_dispatch_enqueue AFTER INSERT ON remote_outbox BEGIN INSERT INTO remote_dispatch_queue(commit_id) VALUES(NEW.commit_id); END;
CREATE TRIGGER remote_dispatch_revoke AFTER UPDATE OF status ON remote_outbox WHEN NEW.status='revoked' AND OLD.status<>'revoked' BEGIN
 UPDATE remote_dispatch_attempts SET outcome='revoked' WHERE commit_id=NEW.commit_id AND outcome='active';
 UPDATE remote_dispatch_queue SET lease_id=NULL WHERE commit_id=NEW.commit_id;
END;
`
export function createRemoteDispatch({db,transaction,current,state,remoteState,remoteRequired,remoteKey,enabled}){
 const required=()=>{remoteRequired();need(enabled,'managed remote dispatch not initialized')}
 const refusal=reason=>({status:'rejected',reason})
 const config=()=>db.prepare('SELECT * FROM remote_dispatch_clock').get()
 function now(){
   const c=config(),t=c.mode==='manual'?c.highwater:Math.max(c.highwater,Date.now())
   need(Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-100000,'dispatch clock overflow')
   if(t!==c.highwater)db.prepare('UPDATE remote_dispatch_clock SET highwater=?').run(t)
   return t
 }
 function advanceDispatchClock(ms){
   required();need(Number.isSafeInteger(ms)&&ms>=0,'invalid clock delta')
   return transaction(()=>{const c=config();need(c.mode==='manual','clock not manual');const t=c.highwater+ms;need(Number.isSafeInteger(t)&&t<=Number.MAX_SAFE_INTEGER-100000,'clock overflow');db.prepare('UPDATE remote_dispatch_clock SET highwater=?').run(t);return t})
 }
 const queue=id=>db.prepare('SELECT q.*,o.status,o.ack_hash FROM remote_dispatch_queue q JOIN remote_outbox o USING(commit_id) WHERE q.commit_id=?').get(id)
 const attempt=id=>id?db.prepare('SELECT * FROM remote_dispatch_attempts WHERE id=?').get(id):null
 const active=()=>{const c=current();return c?{c,q:queue(c.commitId)}:null}
 const body=c=>{const a=state(),r=remoteState(),row=db.prepare('SELECT * FROM commits WHERE id=?').get(c.commitId);return {namespace:r.namespace,epoch:c.epoch,token:r.token,sourceHash:a.source_hash,commitId:c.commitId,readId:row.read_id,session:row.session,resultHash:row.result_hash,result:c.result}}
 function release(q,l,outcome,next){
   need(db.prepare("UPDATE remote_dispatch_attempts SET outcome=? WHERE id=? AND outcome='active'").run(outcome,l.id).changes===1,'lease outcome conflict')
   need(db.prepare('UPDATE remote_dispatch_queue SET lease_id=NULL,next_at=? WHERE commit_id=? AND lease_id=?').run(next,q.commit_id,l.id).changes===1,'lease release conflict')
 }
 function claimRemote(owner){
   required();need(str(owner),'invalid dispatcher owner')
   return transaction(()=>{
     const t=now(),a=active();if(!a)return {status:'idle'}
     let {c,q}=a;need(q,'missing dispatch queue')
     if(q.status!=='pending')return {status:q.status}
     if(q.lease_id){
       const l=attempt(q.lease_id);need(l?.outcome==='active','corrupt lease')
       if(t<l.expires_at)return {status:'busy',nextAt:l.expires_at}
       release(q,l,'expired',l.expires_at+retryDelay(l.ordinal));q=queue(c.commitId)
     }
     if(t<q.next_at)return {status:'backoff',nextAt:q.next_at}
     const kind=q.deliveries<MAX_REMOTE_ATTEMPTS?'delivery':'reconcile',ordinal=(kind==='delivery'?q.deliveries:q.reconciles)+1,id=randomUUID(),expires=t+config().lease_ms
     db.prepare('INSERT INTO remote_dispatch_attempts VALUES(?,?,?,?,?,?,?,?)').run(id,c.commitId,kind,ordinal,owner,t,expires,'active')
     db.prepare('UPDATE remote_dispatch_queue SET lease_id=?,deliveries=deliveries+?,reconciles=reconciles+? WHERE commit_id=?').run(id,kind==='delivery'?1:0,kind==='reconcile'?1:0,c.commitId)
     const b=body(c),binding=receiptBody(b),lease={id,owner,commitId:c.commitId,kind,ordinal,expiresAt:expires}
     // Reconcile is an effect-free lookup/seal, not another delivery permit.
     return {status:'claimed',lease,lookup:sign(remoteKey,'dispatch-lookup',{binding,attemptId:id}),message:kind==='delivery'?sign(remoteKey,'dispatch-delivery',{delivery:b,attemptId:id,ordinal}):sign(remoteKey,'dispatch-seal',{binding,attemptId:id})}
   })
 }
 function leased(owner,id,t){
   const a=active(),l=attempt(id)
   if(!a||!l||l.owner!==owner||a.q.status!=='pending'||a.q.lease_id!==id||l.commit_id!==a.c.commitId||l.outcome!=='active'||t>=l.expires_at)return null
   return {...a,l}
 }
 function failRemote(owner,id){
   required();return transaction(()=>{const t=now(),a=leased(owner,id,t);if(!a)return refusal('stale-lease');const next=t+retryDelay(a.l.ordinal);release(a.q,a.l,'unknown',next);return {status:'retry',nextAt:next}})
 }
 function settleRemote(owner,id,ack){
   required();return transaction(()=>{
     const t=now(),a=leased(owner,id,t);if(!a)return refusal('stale-lease')
     const delivered=verify(remoteKey,ack,'delivery-ack'),sealed=verify(remoteKey,ack,'dispatch-exhausted')
     if((!delivered&&!sealed)||digest(ack.body)!==digest(receiptBody(body(a.c))))return refusal('wrong-receipt')
     if(sealed&&(a.l.kind!=='reconcile'||a.q.deliveries!==MAX_REMOTE_ATTEMPTS))return refusal('premature-exhaustion')
     const status=delivered?'delivered':'exhausted'
     db.prepare('UPDATE remote_outbox SET status=?,ack_hash=? WHERE commit_id=?').run(status,digest(ack),a.c.commitId)
     release(a.q,a.l,delivered?'delivered':'sealed',t)
     return {status}
   })
 }
 function dispatchClock(){required();return transaction(()=>({now:now(),mode:config().mode,leaseMs:config().lease_ms}))}
 function dispatchStatus(id){
   required();return transaction(()=>{
     const t=now(),q=queue(id);if(!q)return null
     const rows=db.prepare('SELECT kind,ordinal,owner,issued_at AS issuedAt,expires_at AS expiresAt,outcome FROM remote_dispatch_attempts WHERE commit_id=? ORDER BY issued_at,kind,ordinal').all(id)
     const l=attempt(q.lease_id)
     return {status:q.status,deliveries:q.deliveries,reconciles:q.reconciles,now:t,nextAt:q.next_at,lease:l?{owner:l.owner,kind:l.kind,ordinal:l.ordinal,expiresAt:l.expires_at}:null,ackHash:q.ack_hash,attempts:rows}
   })
 }
 return {claimRemote,failRemote,settleRemote,dispatchStatus,dispatchClock,advanceDispatchClock}
}
