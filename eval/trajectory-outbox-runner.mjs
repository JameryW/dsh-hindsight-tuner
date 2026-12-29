/** V21 actual eval runner integration. The caller provides an explicit policy
 * endpoint (scripted or real); the outbox itself never calls a model. */
import {mkdirSync,existsSync,readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {digest,recordedExecution} from './trajectory.mjs'
import {atomicJson,openRow,fileSha} from './trajectory-row-journal.mjs'
import {episode,readEpisode} from './trajectory-prompt-diagnostic.mjs'
import {gateConfig} from './trajectory-execution-gate.mjs'
import {openOutbox} from './trajectory-publication-outbox.mjs'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {outboxWorker,freezeOutboxPlan} from './trajectory-outbox-probe.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {verifyFeedbackIdentity} from './trajectory-feedback-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url))
const prompt='Read registry.json first and reconcile the active revenue summary. Do not modify the registry. Gross is paid, net is paid minus refunds; reuse only a valid version, snapshot, value and receipt; otherwise recompute or defer if unpublished.'
export function freezeOutboxRunnerPlan(){
 const p=freezeOutboxPlan()
 return {schema:'dsh-hindsight-tuner/outbox-runner-plan@1',cases:[
 {regime:'stable-gross',observed:p.source,mode:'stable'},
 {regime:'stable-net',observed:p.next,mode:'stable'},
 {regime:'stable-pending',observed:p.pending,mode:'stable'},
 {regime:'stable-fresh-version',observed:p.equal,mode:'stable'},
 {regime:'before-claim',observed:p.source,mode:'before-claim',updates:[p.next]},
 {regime:'before-apply',observed:p.source,mode:'before-apply',updates:[p.equal]},
 {regime:'before-ack',observed:p.source,mode:'before-ack',updates:[p.next]},
 {regime:'aba',observed:p.source,mode:'before-apply',updates:[p.next,p.source]}
 ].map((c,j)=>({...c,id:'v7-7301-'+String(j+1).padStart(2,'0'),pair:'outbox-'+j,variant:'A',split:'heldout',prompt}))}
}
export function verifyEnqueued(p,c,s,remoteKey=null,groupKeys=null){
 const r=readEpisode(p,c,s);need(!r.infrastructureFailure&&!r.success&&!r.checkerPassed,'unexpected raw runner outcome')
 const x=openRow(join(p,'row-context.json')),cap=x.captures[0],journal=load(join(p,'gate.json')),cfg=gateConfig('outbox-delegate',r.taskId,x.context.registryHash,digest(c.prompt))
 need(journal.configHash===digest(cfg)&&journal.configHash===x.context.gateConfigHash&&journal.sessionId===cap.header.sessionId&&journal.committed&&journal.reason==='harness-enqueued'&&cap.reason===journal.reason,'journal not bound to enqueue')
 const d=cap.decisions[0],e=recordedExecution(cap,d),enqueued=journal.events.filter(v=>v.verdict==='enqueued'),read=journal.events.filter(v=>v.verdict==='read')
 need(cap.decisions.length===1&&d.action.tool_calls?.[0]?.function?.name==='read_file'&&e&&digest(e.result.content)===x.context.registryHash&&read.length===1&&enqueued.length===1&&!existsSync(join(x.workspace,'result.json'))&&journal.writes===0,'not a real single-read enqueue')
 const m=enqueued[0],b={step:d.step,actionHash:d.actionHash,resultHash:digest(e.result),registryHash:x.context.registryHash}
 need(m.actor==='harness'&&m.actionHash===d.actionHash&&digest(m.readBinding)===digest(b)&&digest(read[0].readBinding)===digest(b),'enqueue not bound to actual read')
 const db=join(p,'authority.sqlite'),o=groupKeys?openAuthority(db,{groupKeys}):remoteKey?openAuthority(db,{remoteKey}):openOutbox(db);let state
 try{state=groupKeys?o.inspectGroup(m.commitId):remoteKey?o.inspectRemote(m.commitId):o.inspect(m.commitId);need(state&&state.epoch===m.epoch&&state.sourceHash===m.sourceHash&&state.readId===m.authorityReadId&&state.session===cap.header.sessionId&&state.resultHash===m.resultHash&&digest(c.observed)===m.sourceHash&&digest(state.source)===m.sourceHash&&digest(state.result)===m.resultHash&&checker(c.observed,state.result),'immutable authority binding mismatch')}finally{o.close()}
 return {r,x,m,b,db,state}
}
export function checker(source,result){
 const p=mkdtempSync(join(tmpdir(),'outbox-sink-check-')),raw=JSON.stringify(source,null,2)+'\n'
 try{writeFileSync(join(p,'registry.json'),raw);writeFileSync(join(p,'result.json'),JSON.stringify(result));return checkRevenueFixture(p,digest(raw))}finally{rmSync(p,{recursive:true,force:true})}
}
async function dispatchCase(db,m,c){
 let x,y,z
 try{x=await outboxWorker(db);y=await outboxWorker(db);z=await outboxWorker(db);need(new Set([x.pid,y.pid,z.pid]).size===3,'process separation')
 const update=async()=>{for(const v of c.updates??[])await z.call('publish',v)}
 if(c.mode==='before-claim')await update()
 const claim=await x.call('claim',m.commitId)
 let applied=null,ack=null
 if(claim.status==='claimed'){
   if(c.mode==='before-apply')await update()
   applied=await y.call('apply',claim.envelope)
   if(applied.receipt){if(c.mode==='before-ack')await update();ack=await x.call('ack',applied.receipt)}
 }
 const state=await z.call('inspect',m.commitId),current=await y.call('current'),delivered=!!current&&current.epoch===state.activeEpoch&&checker(state.source,current.result)&&state.status==='delivered'
 need(c.mode==='stable'?delivered:!current&&state.status==='revoked','unexpected delivery')
 return {id:c.id,regime:c.regime,mode:c.mode,commitIdHash:digest(m.commitId),claim:claim.status,apply:applied?.status??null,ack:ack?.status??null,epoch:state.epoch,activeEpoch:state.activeEpoch,status:state.status,delivered,receiverEffect:state.receiverEffect,rawModelResult:false}
 }finally{if(x)await x.close();if(y)await y.close();if(z)await z.close()}
}
export async function evaluateOutboxRunner({out,endpoint,identity,timeout=600000,requestTimeout=300000,decode=96}){
 const root=out,plan=freezeOutboxRunnerPlan(),spec={schema:'dsh-hindsight-tuner/outbox-runner@1',planHash:digest(plan),identity,timeout,requestTimeout,decode,maxSteps:4,observationView:FIELD_ASSIST,executionGate:'outbox-delegate',actor:'harness',implementationHashes:Object.fromEntries(['trajectory-outbox-runner.mjs','trajectory-outbox-worker.mjs','trajectory-outbox-probe.mjs','trajectory-publication-cas.mjs','trajectory-publication-outbox.mjs','trajectory-execution-gate.mjs','trajectory-prompt-diagnostic.mjs','trajectory-row-journal.mjs','trajectory.mjs','agents/openai-compatible.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory_policy.py','trajectory_semantic_policy.py'].map(f=>[f,fileSha(join(here,f))]))}
 need(!existsSync(root),'choose fresh outbox run directory')
 mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)
 const rows=[]
 for(const c of plan.cases){
   const p=join(root,'revenue-'+c.id);await episode({p,c,spec,endpoint:localEndpoint(endpoint)})
   const {m,b,db,x,state}=verifyEnqueued(p,c,spec);need(state.status==='pending'&&!state.receiverEffect,'effect occurred before dispatch')
   const delivered=await dispatchCase(db,m,c),again=verifyEnqueued(p,c,spec);need(again.x.commitHash===x.commitHash,'runner row changed during dispatch')
   rows.push({...delivered,rowCommitHash:x.commitHash,readResultHash:b.resultHash,actionHash:b.actionHash,promptTokens:again.r.diagnostics.reduce((n,d)=>n+d.prompt_tokens,0),generatedTokens:again.r.diagnostics.reduce((n,d)=>n+d.generated_tokens,0)})
   console.log(JSON.stringify({taskId:c.id,mode:c.mode,status:delivered.status,delivered:delivered.delivered,receiverEffect:delivered.receiverEffect}))
 }
 const s={schema:'dsh-hindsight-tuner/outbox-runner-summary@1',planHash:digest(plan),runHash:digest(spec),rows,summary:{enqueued:rows.length,delivered:rows.filter(r=>r.delivered).length,revoked:rows.filter(r=>r.status==='revoked').length,rawModelResults:0,staleCurrent:0}}
 atomicJson(join(root,'summary.json'),s);return s
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{
 const [out,resultPath,resultSha,endpoint]=process.argv.slice(2);need(fileSha(resultPath)===resultSha,'checkpoint result pin mismatch')
 const response=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(response.ok,'policy identity unavailable')
 const identity=await response.json();verifyFeedbackIdentity(identity,load(resultPath),resultSha)
 const s=await evaluateOutboxRunner({out,endpoint,identity});console.log(JSON.stringify(s.summary,null,2))
}catch(e){console.error('outbox runner:',e.message);process.exitCode=1}}
