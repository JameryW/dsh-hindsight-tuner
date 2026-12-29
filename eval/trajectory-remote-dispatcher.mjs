/** One bounded dispatcher step. An operator/scheduler can call it repeatedly
 * using returned nextAt; no network loop within a source transaction. */
import {remoteHttp} from './trajectory-remote-http.mjs'
import {verify,receiptBody} from './trajectory-remote-wire.mjs'
import {digest} from './trajectory.mjs'
export async function dispatchRemoteOnce(authority,{url,owner,key,timeout=3000,faults={},onClaim=()=>{},onReceipt=()=>{}}){
 const claim=authority.claimRemote(owner)
 if(claim.status!=='claimed')return claim
 const l=claim.lease
 await onClaim(claim)
 let response=null,operation=null
 const send=async(op,msg)=>{operation=op;return remoteHttp(url,op,msg,{fault:faults[op],timeout})}
 try{
   // After a possibly lost ACK, ask receiver for the immutable receipt
   // before sending a new delivery. Absence is only an observation, never
   // proof that no in-flight delivery can still arrive.
   if(l.kind==='delivery'&&l.ordinal>1){
     response=await send('lookup',claim.lookup)
     if(response.status==='absent'){
       if(!verify(key,response.ack,'dispatch-absent')||digest(response.ack.body)!==digest(receiptBody(claim.message.body.delivery)))throw Error('unbound absence')
       response=null
     }
   }
   if(!response)response=await send(l.kind==='delivery'?'dispatch':'seal',claim.message)
 }catch{
   const v=authority.failRemote(owner,l.id)
   return {status:v.status,reason:'transport-unknown',nextAt:v.nextAt??null,kind:l.kind,ordinal:l.ordinal,operation}
 }
 if(!response.ack||!['applied','idempotent','existing','sealed'].includes(response.status)){
   const v=authority.failRemote(owner,l.id)
   return {status:v.status,reason:'receiver-refused',nextAt:v.nextAt??null,kind:l.kind,ordinal:l.ordinal,operation}
 }
 await onReceipt(response,claim)
 const result=authority.settleRemote(owner,l.id,response.ack)
 if(result.status==='rejected'){
   // Invalid receipt leaves the lease active until released or expired;
   // stale/obsolete leases cannot be released by this worker.
   const v=authority.failRemote(owner,l.id)
   return {status:v.status==='retry'?'retry':'rejected',reason:result.reason,nextAt:v.nextAt??null,kind:l.kind,ordinal:l.ordinal,operation,receiver:response.status}
 }
 return {...result,kind:l.kind,ordinal:l.ordinal,operation,receiver:response.status}
}

/** Optional bounded wall-clock driver. Pauses at persisted nextAt; never
 * sleeps inside a transaction and stops after maxSteps/maxWaitMs. Manual
 * test clocks must be advanced by their fixture, not by the worker. */
export async function runRemoteDispatch(authority,options,{maxSteps=8,maxWaitMs=15000}={}){
 if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>100||!Number.isSafeInteger(maxWaitMs)||maxWaitMs<0||maxWaitMs>120000)throw Error('invalid dispatcher loop bounds')
 const clock=authority.dispatchClock();if(clock.mode!=='wall')throw Error('automatic wait requires wall clock')
 const deadline=performance.now()+maxWaitMs,steps=[]
 for(let i=0;i<maxSteps;i++){
   const step=await dispatchRemoteOnce(authority,options);steps.push(step)
   if(!['retry','backoff','busy'].includes(step.status)||step.nextAt===null||step.nextAt===undefined)return {status:step.status,steps}
   if(i+1===maxSteps)break
   const delay=Math.max(0,step.nextAt-authority.dispatchClock().now)
   if(performance.now()+delay>deadline)break
   await new Promise(ok=>setTimeout(ok,delay))
   if(performance.now()>deadline)break
 }
 return {status:'deferred',steps,nextAt:steps.at(-1).nextAt??null}
}
