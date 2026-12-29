/** Actual scripted policy gate integration. The harness enqueues a canonical
 * result once; each independent sink receives that result with member proof. */
import {mkdirSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
import {episode} from './trajectory-prompt-diagnostic.mjs'
import {freezeOutboxRunnerPlan,verifyEnqueued,checker} from './trajectory-outbox-runner.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
import {need} from './trajectory-remote-wire.mjs'
const here=dirname(fileURLToPath(import.meta.url)),members=['a:1','b:1','c:1']
export async function evaluateGroupRunner({out,endpoint,identity,timeout=600000,requestTimeout=300000,decode=96}){
 const plan=freezeOutboxRunnerPlan()
 const spec={schema:'dsh-hindsight-tuner/group-outbox-runner@1',planHash:digest(plan),members,identity,timeout,requestTimeout,decode,maxSteps:4,observationView:FIELD_ASSIST,executionGate:'outbox-delegate',groupPublication:true,actor:'harness',implementationHashes:Object.fromEntries(['trajectory-group-runner.mjs','trajectory-group-state.mjs','trajectory-group-wire.mjs','trajectory-group-receiver.mjs','trajectory-remote-probe.mjs','trajectory-remote-worker.mjs','trajectory-remote-wire.mjs','trajectory-remote-http.mjs','trajectory-publication-cas.mjs','trajectory-outbox-runner.mjs','trajectory-execution-gate.mjs','trajectory-prompt-diagnostic.mjs','trajectory-row-journal.mjs','trajectory.mjs','agents/openai-compatible.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))]))}
 need(!existsSync(out),'choose fresh group run directory');mkdirSync(out,{mode:0o700});atomicJson(join(out,'run.json'),spec)
 const rows=[]
 for(const c of plan.cases){
   const p=join(out,'revenue-'+c.id),keys=Object.fromEntries(members.map(id=>[id,randomUUID()+randomUUID()])),groupAuthority={namespace:c.id,token:randomUUID(),members,keys}
   await episode({p,c,spec,endpoint:localEndpoint(endpoint),groupAuthority})
   const {m,x,db,state}=verifyEnqueued(p,c,spec,null,keys)
   need(state.destinations.length===3&&state.destinations.every(r=>r.status==='pending'&&!r.ackHash),'not atomic fanout enqueue')
   let a;const sinks=new Map(),paths=[]
   try{
     a=await remoteWorker('group-authority',db,JSON.stringify(keys))
     for(const id of members){
       const path=join(p,'receiver-'+id.replace(':','-')+'.sqlite');paths.push(path);initializeGroupReceiver(path,{namespace:c.id,member:id,key:keys[id]})
       sinks.set(id,await remoteWorker('group-receiver',path,keys[id]))
     }
     need(new Set([db,...paths]).size===4&&new Set([a.pid,...[...sinks.values()].map(w=>w.pid)]).size===4,'process separation')
     const send=(id,op,b,options)=>remoteHttp(sinks.get(id).url,op,b,options)
     for(const fence of await a.call('bootstrapGroup'))need((await send(fence.body.member,'fence',fence)).status==='fenced','bootstrap')
     const update=async()=>{for(const s of c.updates??[]){
       const msgs=await a.call('prepareGroup',s)
       for(const f of msgs){const r=await send(f.body.member,'fence',f);need(r.ack&&(await a.call('ackGroupFence',r.ack)).status==='recorded','fence coordination')}
       need((await a.call('finishGroup')).status==='published','all-member finish')
     }}
     if(c.mode==='before-claim')await update()
     const envelopes=Object.fromEntries(await Promise.all(members.map(async id=>[id,await a.call('groupEnvelope',id)])))
     if(c.mode==='before-apply')await update()
     let recovery=null,partial=false
     if(c.mode==='before-ack'){
       const r=await send('a:1','deliver',envelopes['a:1']);need(r.status==='applied','pre-fence delivery')
       await update()
       need((await a.call('ackGroupDelivery',r.ack)).status==='rejected','late ACK accepted')
       for(const id of ['b:1','c:1'])need((await send(id,'deliver',envelopes[id])).status==='rejected','old delivery after fence')
     }else{
       for(const id of members){
         const env=envelopes[id];if(!env)continue
         if(c.mode==='stable'&&id==='a:1'&&['stable-gross','stable-net'].includes(c.regime)){
           const fault=c.regime==='stable-gross'?'drop-after':'drop-before'
           let lost=false;try{await send(id,'deliver',env,{fault})}catch{lost=true}need(lost,'fault was not injected')
           need((await send(id,'audit')).effects===(fault==='drop-after'?1:0),'fault effect mismatch')
           recovery=fault
         }
         const r=await send(id,'deliver',env)
         if(c.mode==='stable'){
           need(['applied','idempotent'].includes(r.status)&&(await a.call('ackGroupDelivery',r.ack)).status==='delivered','member delivery')
           if(id==='a:1'){need((await a.call('groupStatus')).aggregate==='partial','missing partial state');partial=true}
         }else need(r.status==='rejected','obsolete permit delivered')
       }
     }
     const last=await a.call('inspectGroup',m.commitId),audits=await Promise.all(members.map(id=>send(id,'audit'))),delivered=audits.filter(r=>r.current&&r.current.epoch===last.activeEpoch&&checker(last.source,r.current.result)).length
     need(c.mode==='stable'?delivered===3&&last.destinations.every(r=>r.status==='delivered'&&r.ackHash):audits.every(r=>!r.current)&&last.destinations.every(r=>r.status==='revoked'),'unexpected group result')
     const historical=audits.reduce((n,r)=>n+r.effects,0)
     need(historical===(c.mode==='stable'?3:c.mode==='before-ack'?1:0),'historical effects mismatch')
     const again=verifyEnqueued(p,c,spec,null,keys);need(again.x.commitHash===x.commitHash,'runner row changed')
     rows.push({id:c.id,mode:c.mode,epoch:last.epoch,activeEpoch:last.activeEpoch,delivered,revoked:last.destinations.filter(r=>r.status==='revoked').length,historical,partial,recovery,rawModelResult:false,rowCommitHash:x.commitHash,commitIdHash:digest(m.commitId)})
   }finally{if(a)await a.close();for(const r of sinks.values())await r.close()}
 }
 const s={schema:'dsh-hindsight-tuner/group-outbox-runner-summary@1',runHash:digest(spec),planHash:digest(plan),rows,summary:{enqueued:rows.length,destinations:rows.length*members.length,fullyDelivered:rows.filter(r=>r.delivered===3).length,revokedEpisodes:rows.filter(r=>r.revoked===3).length,delivered:rows.reduce((n,r)=>n+r.delivered,0),revoked:rows.reduce((n,r)=>n+r.revoked,0),partialEpisodes:rows.filter(r=>r.partial).length,recoveries:rows.filter(r=>r.recovery).length,rawModelResults:0,staleCurrent:0}}
 atomicJson(join(out,'summary.json'),s);return s
}
