/** V33: destination owns the mutation and receipt in one transaction.
 * A receiver is only a recoverable projection, never the effect owner.
 * The independently retained destination DB is the idempotency boundary. */
import {sign as edSign,verify as edVerify,createPublicKey} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {exact,need,verify,str} from './trajectory-remote-wire.mjs'
import {identity,keyHash,groupFence,groupBinding,groupDelivery,binding} from './trajectory-group-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {fromGroupBinding} from './trajectory-group-witness-wire.mjs'
import {MAX_REMOTE_ATTEMPTS} from './trajectory-remote-dispatch-state.mjs'
import {destinationGenesis,destinationGuardCall,quorumGuardPin,destinationGuardPin,quorumDestinationGuardCall,checkGuardRepairReadiness,requestGuardRecoveryTicket,recoverExactGuardTicket} from './trajectory-group-destination-guard.mjs'
import {observeCampaignReadiness,installReadinessPin,retainedReadinessPin,readinessIdentity,readinessKeyMatches} from './trajectory-campaign-readiness.mjs'
import {openGuardRecoveryJobs} from './trajectory-guard-recovery-jobs.mjs'
import {verifyEffect} from './trajectory-group-effect-wire.mjs'
export const destinationId=b=>digest({kind:'group-destination-effect',binding:b})
const rejected=reason=>({status:'rejected',reason})
const domain=(id,requestHash,outcome)=>digest({kind:'group-destination-response',id,requestHash,outcome})
export function verifyDestination(pin,response,requestHash){
 try{return admissionPin(pin)&&exact(response,['id','requestHash','outcome','signature'])&&response.id===pin.id&&response.requestHash===requestHash&&/^[0-9a-f]{128}$/.test(response.signature)&&edVerify(null,Buffer.from(domain(response.id,response.requestHash,response.outcome)),pin.publicKey,Buffer.from(response.signature,'hex'))}catch{return false}
}
export function destinationOperation(key,witnessPin,q){
 if(!exact(q,['operation','message','authorization','nonce'])||!str(q.nonce))return null
 const {operation,message:m,authorization:a}=q
 if(operation==='fence')return a===null&&verify(key,m,'group-fence')&&groupFence(m.body)?m.body:null
 if(operation==='read')return a===null&&verify(key,m,'group-destination-read')&&groupBinding(m.body)?m.body:null
 if(!['dispatch','lookup','seal'].includes(operation))return null
 if(operation==='dispatch'&&(!verify(key,m,'group-dispatch-delivery')||!exact(m.body,['delivery','attemptId','ordinal'])||!groupDelivery(m.body.delivery)||!str(m.body.attemptId)||!Number.isSafeInteger(m.body.ordinal)||m.body.ordinal<1||m.body.ordinal>MAX_REMOTE_ATTEMPTS))return null
 if(operation!=='dispatch'&&(!verify(key,m,'group-dispatch-'+operation)||!exact(m.body,['binding','attemptId'])||!groupBinding(m.body.binding)||!str(m.body.attemptId)))return null
 const b=operation==='dispatch'?binding(m.body.delivery):m.body.binding,r=a?.request
 return r&&verifyEffect(witnessPin,a,r)&&r.operation===operation&&r.messageHash===digest(m)&&r.member===b.member&&digest(r.checkpoint)===digest(fromGroupBinding(b))?b:null
}
export function validDestinationApplied(pin,key,witnessPin,response,b){
 try{
   if(!verifyDestination(pin,response,response.requestHash))return false
   const o=response.outcome
   return o.status==='applied'&&o.effectId===destinationId(binding(b))&&digest(o.delivery)===digest(b)&&digest(destinationOperation(key,witnessPin,o.original))===digest(binding(b))&&o.original.operation==='dispatch'&&digest(o.original.message.body.delivery)===digest(b)
 }catch{return false}
}
export function initializeGroupDestination(path,{namespace,member,key,witnessPin,destinationPin,guardPin=null,readinessPin=null}){
 need(str(namespace)&&identity(member)&&admissionPin(witnessPin)&&admissionPin(destinationPin),'invalid destination configuration')
 need(guardPin===null||destinationGuardPin(guardPin),'invalid destination guard pin')
 need(readinessPin===null||readinessIdentity(guardPin,destinationPin,readinessPin,witnessPin),'invalid readiness identity')
 const db=new DatabaseSync(path)
 try{
   db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE destination_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),namespace TEXT NOT NULL,member TEXT NOT NULL,key_hash TEXT NOT NULL,witness_pin TEXT NOT NULL,destination_pin TEXT NOT NULL,epoch INTEGER NOT NULL,fence TEXT,retired INTEGER NOT NULL);
   CREATE TABLE outcomes(epoch INTEGER PRIMARY KEY,effect_id TEXT NOT NULL UNIQUE,binding_hash TEXT NOT NULL,outcome TEXT NOT NULL);
   CREATE TABLE mutations(sequence INTEGER PRIMARY KEY AUTOINCREMENT,effect_id TEXT NOT NULL,result_hash TEXT NOT NULL);`)
   if(guardPin){db.exec('CREATE TABLE destination_guard(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pin TEXT NOT NULL,head TEXT NOT NULL)');db.prepare('INSERT INTO destination_guard VALUES(1,?,?)').run(JSON.stringify(guardPin),destinationGenesis(namespace,member,destinationPin,guardPin))}
   db.prepare('INSERT INTO destination_state VALUES(1,?,?,?,?,?,0,NULL,0)').run(namespace,member,keyHash(key),JSON.stringify(witnessPin),JSON.stringify(destinationPin))
   if(readinessPin)installReadinessPin(db,guardPin,destinationPin,readinessPin,witnessPin)
 }finally{db.close()}
}
// Explicit offline migration, exact retained group and Destination binding.
export function enrollDestinationReadiness(path,group,pin,signer){
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
   try{
     const s=db.prepare('SELECT * FROM destination_state').get(),g=db.prepare('SELECT pin FROM destination_guard').get()
     need(digest(JSON.parse(s.destination_pin))===digest(pin)&&digest(JSON.parse(g.pin))===digest(group),'destination readiness binding mismatch')
     installReadinessPin(db,group,pin,signer,JSON.parse(s.witness_pin));db.exec('COMMIT')
   }catch(e){db.exec('ROLLBACK');throw e}
 }finally{db.close()}
}
export function openGroupDestination(path,key,privateKey,{guardUrl=null,onTransition=()=>{},recoveryJobPath=null,onRecoveryJob=()=>{},readinessPin=null,readinessKey=null}={}){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;')
 const state=()=>db.prepare('SELECT * FROM destination_state').get()
 let witnessPin,pin
 try{const s=state();need(s?.key_hash===keyHash(key),'destination key mismatch');witnessPin=JSON.parse(s.witness_pin);pin=JSON.parse(s.destination_pin);need(createPublicKey(privateKey).export({type:'spki',format:'pem'})===pin.publicKey,'destination signing key mismatch')}catch(e){db.close();throw e}
 const guarded=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='destination_guard'").get()
 const guard=()=>db.prepare('SELECT * FROM destination_guard').get()
 try{if(readinessPin!==null||readinessKey!==null){need(guarded&&readinessKeyMatches(readinessPin,readinessKey)&&readinessIdentity(JSON.parse(guard().pin),pin,readinessPin,witnessPin)&&retainedReadinessPin(db,JSON.parse(guard().pin),pin,readinessPin),'destination readiness configuration mismatch')}}catch(e){db.close();throw e}
 let jobs=null
 if(recoveryJobPath!==null){
   try{need(guarded&&quorumGuardPin(JSON.parse(guard().pin)),'recovery jobs require quorum guard');jobs=openGuardRecoveryJobs(recoveryJobPath,JSON.parse(guard().pin),pin)}catch(e){db.close();throw e}
 }
 const guardCall=(op,prior=null,next=null)=>{
   const gp=JSON.parse(guard().pin)
   return quorumGuardPin(gp)?quorumDestinationGuardCall(guardUrl,gp,pin,privateKey,op,prior,next):destinationGuardCall(guardUrl,gp,pin,privateKey,op,prior,next)
 }
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}
 // The same pure inspection drives the proposed transition and its
 // eventual local transaction. A changed predecessor refuses the write.
 function evaluate(q,b,apply){
   const no=outcome=>({write:false,outcome})
   const s=state()
   if(s.namespace!==b.namespace||s.member!==b.member)return no(rejected('wrong-destination'))
   if(q.operation==='fence'){
     if(s.fence&&digest(JSON.parse(s.fence))===digest(b))return no({status:'fenced',fenceHash:digest(b)})
     if(s.retired||(s.epoch===0?b.action!=='join':b.action==='join'||b.epoch!==s.epoch+1))return no(rejected('destination-fence-sequence'))
     if(apply)db.prepare('UPDATE destination_state SET epoch=?,fence=?,retired=?').run(b.epoch,JSON.stringify(b),b.action==='retire'?1:0)
     return {write:true,outcome:{status:'fenced',fenceHash:digest(b)}}
   }
   const f=s.fence?JSON.parse(s.fence):null
   if(!f||s.retired||!['namespace','member','epoch','token','sourceHash','membersHash'].every(k=>b[k]===f[k]))return no(rejected('destination-fence-mismatch'))
   const id=destinationId(b),prior=db.prepare('SELECT * FROM outcomes WHERE epoch=?').get(b.epoch)
   if(prior)return no(prior.effect_id===id&&prior.binding_hash===digest(b)?JSON.parse(prior.outcome):rejected('destination-conflict'))
   if(q.operation==='lookup'||q.operation==='read')return no({status:'absent',effectId:id})
   const result=q.operation==='seal'?{status:'sealed',effectId:id}:{status:'applied',effectId:id,delivery:q.message.body.delivery,original:q}
   if(apply){
     if(result.status==='applied')db.prepare('INSERT INTO mutations(effect_id,result_hash) VALUES(?,?)').run(id,b.resultHash)
     db.prepare('INSERT INTO outcomes VALUES(?,?,?,?)').run(b.epoch,id,digest(b),JSON.stringify(result))
   }
   return {write:true,outcome:result}
 }
 const response=(q,outcome)=>{const requestHash=digest(q);return {id:pin.id,requestHash,outcome,signature:edSign(null,Buffer.from(domain(pin.id,requestHash,outcome)),privateKey).toString('hex')}}
 async function guardedExecute(q,b){
   let observed=await guardCall('inspect')
   if(!observed||observed.status!=='current')return response(q,rejected('destination-guard-unavailable'))
   const local=guard().head
   if(observed.pending){
     // Only locally persisted successor is evidence of successful mutation.
     // A restored predecessor cannot distinguish no effect from lost history.
     if(local!==observed.pending.next)return response(q,rejected('destination-transition-uncertain'))
     observed=await guardCall('finish',observed.pending.prior,observed.pending.next)
     if(!observed||observed.status!=='finished'||observed.head!==local||observed.pending!==null)return response(q,rejected('destination-guard-unconfirmed'))
   }
   if(observed.head!==local)return response(q,rejected('destination-rollback'))
   const plan=tx(()=>guard().head===local?evaluate(q,b,false):null)
   if(!plan)return response(q,rejected('destination-head-changed'))
   if(!plan.write)return response(q,plan.outcome)
   const next=digest({kind:'group-destination-transition',prior:local,requestHash:digest(q),outcomeHash:digest(plan.outcome)})
   const reserved=await guardCall('reserve',local,next)
   if(!reserved||reserved.status!=='reserved'||reserved.head!==local||reserved.pending?.next!==next)return response(q,rejected('destination-reservation-unconfirmed'))
   // A fresh reservation, never an idempotent response, may perform a write.
   await onTransition('reserved')
   const applied=tx(()=>{
     if(guard().head!==local||digest(evaluate(q,b,false))!==digest(plan))return false
     evaluate(q,b,true);db.prepare('UPDATE destination_guard SET head=?').run(next);return true
   })
   if(!applied)return response(q,rejected('destination-transition-uncertain'))
   await onTransition('applied')
   const finished=await guardCall('finish',local,next)
   if(!finished||finished.status!=='finished'||finished.head!==next||finished.pending!==null)return response(q,rejected('destination-guard-unconfirmed'))
   return response(q,plan.outcome)
 }
 function execute(q){
   const b=destinationOperation(key,witnessPin,q);if(!b)return rejected('invalid-destination-operation')
   return guarded?guardedExecute(structuredClone(q),structuredClone(b)):response(q,tx(()=>evaluate(q,b,true)).outcome)
 }
 // Local operator diagnostic. Read the retained Destination head before
 // and after peer probes; old matching Guard tips alone are not sufficient.
 // This result never enters execute(), and grants no mutation capability.
 async function repairReadiness(target,expectedManifest=null){
   if(!guarded)return {status:'invalid'}
   const before=tx(()=>guard()),group=JSON.parse(before.pin)
   if(!quorumGuardPin(group))return {status:'invalid'}
   const result=await checkGuardRepairReadiness(guardUrl,group,pin,privateKey,target,expectedManifest)
   if(result.status!=='aligned')return result
   const after=tx(()=>guard())
   if(after.head!==before.head||after.pin!==before.pin)return {status:'destination-changed'}
   if(result.tip.head!==after.head)return {status:'destination-diverged'}
   return {...result,status:'ready'}
 }
 // V51 independent signed read-only goal diagnostic in the Destination
 // process. It samples the actual retained head, not a caller-provided head.
 async function campaignReadiness(body){
   if(!guarded||!readinessPin||!readinessKey)return null
   const group=JSON.parse(guard().pin)
   if(!retainedReadinessPin(db,group,pin,readinessPin))return null
   const readHead=()=>tx(()=>{const g=guard(),current=JSON.parse(g.pin);return retainedReadinessPin(db,current,pin,readinessPin)?{head:g.head,groupHash:digest(current)}:null})
   return observeCampaignReadiness(guardUrl,group,pin,readinessPin,privateKey,readinessKey,body,readHead)
 }
 // Only this trusted local operator can turn freshly authenticated evidence
 // into a durable outcome. No external HTTP endpoint accepts settlement.
 async function enqueueRepairJob(target){
   if(!jobs)return {status:'disabled'}
   const group=JSON.parse(guard().pin),ticket=await requestGuardRecoveryTicket(guardUrl?.[target],group,pin,privateKey,target)
   return ticket?jobs.enqueue(ticket):{status:'no-ticket'}
 }
 async function runRepairJobOnce(id,owner){
   if(!jobs)return {status:'disabled'}
   const c=jobs.claim(id,owner)
   if(c.status!=='claimed')return c
   await onRecoveryJob('claimed')
   const group=JSON.parse(guard().pin),target=group.replicas.findIndex(p=>p.id===c.ticket.value.targetId)
   let evidence=null
   const r=await recoverExactGuardTicket(guardUrl?.[target],group,pin,privateKey,c.ticket)
   if(r){
     await onRecoveryJob('confirmed')
     const ready=await repairReadiness(target,c.ticket.value.successor)
     if(['ready','target-partial'].includes(ready.status))
       evidence={manifestHash:r.manifestHash,readiness:ready.status,...(ready.status==='ready'?{tip:ready.tip}: {})}
     await onRecoveryJob('observed')
   }
   return jobs.finish(id,owner,c.lease.id,evidence)
 }
 // V45: only fresh signed *read-only* status probes. Never call exact or
 // generic recovery here; a pending Witness successor remains unknown.
 async function reconcileRepairJobOnce(id,owner){
   if(!jobs)return {status:'disabled'}
   const c=jobs.claimReconcile(id,owner)
   if(c.status!=='claimed')return c
   await onRecoveryJob('reconcile-claimed')
   const group=JSON.parse(guard().pin),target=group.replicas.findIndex(p=>p.id===c.ticket.value.targetId)
   const status=await repairReadiness(target,c.ticket.value.successor)
   const evidence=['ready','target-partial'].includes(status.status)?{manifestHash:c.ticket.value.successor,readiness:status.status,...(status.status==='ready'?{tip:status.tip}:{})}:null
   await onRecoveryJob('reconcile-observed')
   return jobs.finishReconcile(id,owner,c.lease.id,evidence)
 }
 function audit(){return tx(()=>({member:state().member,epoch:state().epoch,applications:db.prepare('SELECT count(*) AS n FROM mutations').get().n,distinctEffects:db.prepare('SELECT count(DISTINCT effect_id) AS n FROM mutations').get().n,...(guarded?{guardHead:guard().head}:{}),seals:db.prepare("SELECT count(*) AS n FROM outcomes WHERE json_extract(outcome,'$.status')='sealed'").get().n}))}
 return {execute,audit,repairReadiness,campaignReadiness,enqueueRepairJob,runRepairJobOnce,reconcileRepairJobOnce,recoveryReconcileAudit:id=>jobs?.reconcileAudit(id)??null,recoveryJobAudit:id=>jobs?.audit(id)??null,advanceRecoveryClock:ms=>jobs?.advance(ms)??null,close:()=>{jobs?.close();db.close()}}
}
