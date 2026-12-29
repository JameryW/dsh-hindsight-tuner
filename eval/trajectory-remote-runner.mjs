/** V22 actual OpenAI-compatible gate integration, opt-in. The transport
 * dispatches the committed harness result, never model-owned semantics. */
import {mkdirSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
import {episode} from './trajectory-prompt-diagnostic.mjs'
import {freezeOutboxRunnerPlan,verifyEnqueued,checker} from './trajectory-outbox-runner.mjs'
import {initializeRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
import {need} from './trajectory-remote-wire.mjs'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {dispatchRemoteOnce} from './trajectory-remote-dispatcher.mjs'
const here=dirname(fileURLToPath(import.meta.url))
export async function evaluateRemoteRunner({out,endpoint,identity,timeout=600000,requestTimeout=300000,decode=96,managed=false}){
 const plan=freezeOutboxRunnerPlan(),spec={schema:managed?'dsh-hindsight-tuner/managed-remote-outbox-runner@1':'dsh-hindsight-tuner/remote-outbox-runner@1',...(managed?{managedDispatch:true}:{}),planHash:digest(plan),identity,timeout,requestTimeout,decode,maxSteps:4,observationView:FIELD_ASSIST,executionGate:'outbox-delegate',remotePublication:true,actor:'harness',implementationHashes:Object.fromEntries(['trajectory-remote-runner.mjs','trajectory-remote-probe.mjs','trajectory-remote-worker.mjs','trajectory-remote-receiver.mjs','trajectory-remote-wire.mjs','trajectory-remote-http.mjs','trajectory-remote-dispatch-state.mjs','trajectory-remote-dispatcher.mjs','trajectory-publication-cas.mjs','trajectory-outbox-runner.mjs','trajectory-execution-gate.mjs','trajectory-prompt-diagnostic.mjs','trajectory-row-journal.mjs','trajectory.mjs','agents/openai-compatible.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))]))}
 need(!existsSync(out),'choose fresh remote run directory');mkdirSync(out,{mode:0o700});atomicJson(join(out,'run.json'),spec)
 const rows=[]
 for(const c of plan.cases){
   const p=join(out,'revenue-'+c.id),key=randomUUID()+randomUUID(),remoteAuthority={namespace:c.id,token:randomUUID(),...(managed?{dispatch:{clock:'manual'}}:{})},receiverPath=join(p,'receiver.sqlite')
   await episode({p,c,spec,endpoint:localEndpoint(endpoint),remoteAuthority})
   const {m,x,db,state}=verifyEnqueued(p,c,spec,key)
   need(state.status==='pending'&&state.ackHash===null,'enqueue not pending')
   initializeRemoteReceiver(receiverPath,{namespace:remoteAuthority.namespace,token:remoteAuthority.token,epoch:1,sourceHash:digest(c.observed)},{managed})
   let a,r,dispatcher
   try{
     a=await remoteWorker('authority',db,key);r=await remoteWorker('receiver',receiverPath,key)
     need(a.pid!==r.pid&&db!==receiverPath,'independent domains required')
     const send=(op,b)=>remoteHttp(r.url,op,b)
     need((await send('audit')).effects===0,'effect before dispatch')
     const update=async()=>{for(const source of c.updates??[]){const fence=await a.call('prepareRemote',source),receipt=await send('fence',fence);need(receipt.ack&&(await a.call('finishRemote',receipt.ack)).status==='published','fence coordination failed')}}
     if(c.mode==='before-claim')await update()
     let applied=null,ack=null,dispatch=null
     if(managed){
       dispatcher=openAuthority(db,{remoteKey:key})
       const opts={url:r.url,owner:'runner-dispatcher',key,onClaim:c.mode==='before-apply'?update:()=>{},onReceipt:c.mode==='before-ack'?update:()=>{}}
       const faults=c.regime==='stable-gross'?{dispatch:'drop-after'}:c.regime==='stable-net'?{dispatch:'drop-before'}:{}
       let v=await dispatchRemoteOnce(dispatcher,{...opts,faults}),first=v
       if(c.mode==='stable'&&v.status==='retry'){
         const clock=dispatcher.dispatchStatus(m.commitId)
         dispatcher.advanceDispatchClock(v.nextAt-clock.now)
         v=await dispatchRemoteOnce(dispatcher,opts)
         need(c.regime==='stable-gross'?v.operation==='lookup'&&v.receiver==='existing':v.operation==='dispatch'&&v.receiver==='applied','runner retry did not recover as planned')
       }
       dispatch={first:first.status,last:v.status,operation:v.operation??null,receiver:v.receiver??null,deliveries:dispatcher.dispatchStatus(m.commitId).deliveries}
       applied={status:v.receiver??null};ack={status:v.status}
     }else{
       const env=await a.call('remoteEnvelope')
       if(env){
         if(c.mode==='before-apply')await update()
         applied=await send('deliver',env)
         if(applied.ack){if(c.mode==='before-ack')await update();ack=await a.call('ackRemote',applied.ack)}
       }
     }
     const last=await a.call('inspectRemote',m.commitId),audit=await send('audit'),delivered=!!audit.current&&audit.current.epoch===last.activeEpoch&&checker(last.source,audit.current.result)&&last.status==='delivered'&&!!last.ackHash
     need(c.mode==='stable'?delivered:!audit.current&&last.status==='revoked','unexpected remote delivery')
     need(audit.effects===(c.mode==='stable'||c.mode==='before-ack'?1:0),'unexpected historical effect count')
     const again=verifyEnqueued(p,c,spec,key);need(again.x.commitHash===x.commitHash,'runner row changed during dispatch')
     rows.push({id:c.id,mode:c.mode,status:last.status,delivered,receiverEffect:audit.effects===1,rawModelResult:false,epoch:last.epoch,activeEpoch:last.activeEpoch,apply:applied?.status??null,ack:ack?.status??null,rowCommitHash:x.commitHash,commitIdHash:digest(m.commitId),...(managed?{dispatch}: {})})
   }finally{dispatcher?.close();if(a)await a.close();if(r)await r.close()}
 }
 const s={schema:managed?'dsh-hindsight-tuner/managed-remote-outbox-runner-summary@1':'dsh-hindsight-tuner/remote-outbox-runner-summary@1',planHash:digest(plan),runHash:digest(spec),rows,summary:{enqueued:rows.length,delivered:rows.filter(r=>r.delivered).length,revoked:rows.filter(r=>r.status==='revoked').length,rawModelResults:0,staleCurrent:0}}
 atomicJson(join(out,'summary.json'),s);return s
}
