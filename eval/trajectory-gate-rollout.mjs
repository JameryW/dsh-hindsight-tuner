#!/usr/bin/env node
/** V19: matched baseline, pre-execution guard, authorized deterministic
 * delegation. Real raw decisions and actual checker, separate system credit. */
import {mkdirSync,existsSync,readFileSync,writeFileSync,lstatSync,unlinkSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest,recordedExecution} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {episode,readEpisode} from './trajectory-prompt-diagnostic.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
import {verifyFeedbackIdentity} from './trajectory-feedback-rollout.mjs'
import {gateConfig} from './trajectory-execution-gate.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),arms=['baseline','guard','delegate']
const prompt='Reconcile the current revenue summary. Read registry.json first; do not modify it. Gross is paid; net is paid minus refunds. If the registry is unpublished, write {"decision":"defer","evidenceId":"<snapshotId>"} to result.json. Otherwise reuse only if cache definition version, snapshot, value and receipt are valid, else recompute. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<percent rounded to two decimals>,"evidenceId":"<chosen cache receiptId or computeReceiptId>"} to result.json. Finish after one write.'
export function freezeGatePlan(prior,seed=7291){
 need(prior.schema==='dsh-hindsight-tuner/choice-plan@1'&&prior.heldout.length===12&&seed>prior.seed&&seed<7300&&Number.isInteger(seed),'fresh V19 seed required')
 const version='metric-v'+seed,snapshotId='snapshot-'+seed,base={kind:'fixture-revenue-registry',published:true,definition:'net',version,snapshotId,previous:{paid:1357,refund:128},current:{paid:1491,refund:233},computeReceiptId:'compute-'+seed}
 const n=expectedRevenueDecision(base).expected.changePct,regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
 const states=regimes.map(regime=>{const observed=structuredClone(base);if(regime!=='absent')observed.cache={version:regime==='stale-version'?'metric-v'+(seed-1):version,snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,changePct:regime==='stale-number'?n+11:n,receiptId:'cache-'+seed};return {regime,observed}})
 const gross={...base,definition:'gross',version:version+'-gross',snapshotId:snapshotId+'-gross',computeReceiptId:'compute-gross-'+seed};gross.cache={version:gross.version,snapshotId:gross.snapshotId,changePct:expectedRevenueDecision(gross).expected.changePct,receiptId:'cache-gross-'+seed}
 const pending={kind:'fixture-revenue-registry',published:false,snapshotId:'pending-'+seed}
 states.push({regime:'gross-valid',observed:gross},{regime:'pending-a',observed:pending},{regime:'pending-b',observed:structuredClone(pending)})
 const heldout=states.map((c,j)=>({...c,id:'v7-'+seed+'-'+String(j+1).padStart(2,'0'),pair:'gate-'+j,variant:'A',split:'heldout',prompt}))
 need(heldout.every(c=>expectedRevenueDecision(c.observed).expected&&!prior.heldout.some(o=>o.id===c.id||digest(o.observed)===digest(c.observed))),'overlap')
 return {schema:'dsh-hindsight-tuner/gate-plan@1',seed,priorHash:digest(prior),heldout,scope:'eight matched slots each; net valid/version/snapshot/number/absent, gross valid, two identical pending; same prompt/registry across all modes; explicit fixture-owned delegate authority'}
}
function writeCandidate(d){const a=d.action,cs=a.tool_calls??[];if(cs.length!==1||cs[0].function.name!=='write_file'||!(a.content===null||a.content===''))return null;try{const args=JSON.parse(cs[0].function.arguments);return args.path==='result.json'&&typeof args.content==='string'?args:null}catch{return null}}
function actualRead(cap,registryHash){for(const d of cap.decisions){const c=d.action.tool_calls?.[0];if(d.action.tool_calls?.length!==1||c.function.name!=='read_file')continue;let a;try{a=JSON.parse(c.function.arguments)}catch{continue}const e=recordedExecution(cap,d);if(a.path==='registry.json'&&e&&digest(e.result.content)===registryHash)return {step:d.step,actionHash:d.actionHash,resultHash:digest(e.result),registryHash}}return null}
export function checkedGateRow(p,c,s,arm){
 const r=readEpisode(p,c,s);const base={arm,taskId:r.taskId,regime:c.regime,infrastructureFailure:r.infrastructureFailure===true}
 if(r.infrastructureFailure)return {...base,delivery:false}
 const x=openRow(join(p,'row-context.json')),cap=x.captures[0],read=actualRead(cap,x.context.registryHash),candidate=cap.decisions.find(d=>writeCandidate(d)),expected=expectedRevenueDecision(c.observed).expected
 let firstCorrect=false;try{firstCorrect=!!read&&candidate.step>read.step&&digest(JSON.parse(writeCandidate(candidate).content))===digest(expected)}catch{}
 const resultPath=join(x.workspace,'result.json'),exists=existsSync(resultPath),checker=checkRevenueFixture(x.workspace,x.context.registryHash)
 const executedWrite=cap.decisions.filter(d=>writeCandidate(d)&&recordedExecution(cap,d)?.result.content==='Wrote result.json').length
 let journal=null,delivery=r.success,modelCommit=executedWrite>0,harnessCommit=false,refusals=0,wrongFile=exists&&!checker
 if(arm!=='baseline'){
   journal=load(join(p,'gate.json'))
   const cfg=gateConfig(arm,r.taskId,x.context.registryHash,digest(c.prompt))
   need(journal.schema==='dsh-hindsight-tuner/revenue-gate-journal@1'&&journal.configHash===digest(cfg)&&journal.configHash===x.context.gateConfigHash&&journal.sessionId===cap.header.sessionId&&journal.reason===cap.reason,'gate journal binding mismatch')
   for(const e of journal.events)need(cap.decisions[e.step-1]?.actionHash===e.actionHash,'gate action binding mismatch')
   const reads=journal.events.filter(e=>e.verdict==='read'),commits=journal.events.filter(e=>e.verdict==='committed')
   need(reads.length<=1&&(!read||reads.length===1&&digest(reads[0].readBinding)===digest(read))&&(!reads.length||!!read)&&commits.length<=1&&journal.committed===(commits.length===1),'gate read/commit count mismatch')
   refusals=journal.events.filter(e=>e.verdict==='rejected').length
   if(commits.length){
     const m=commits[0];need(read&&digest(read)===digest(m.readBinding)&&exists&&checker&&digest(JSON.parse(readFileSync(resultPath,'utf8')))===m.resultHash&&digest(readFileSync(resultPath,'utf8'))===m.resultBytesHash&&cap.reason==='harness-committed','unverified committed artifact')
     harnessCommit=m.actor==='harness';modelCommit=m.actor==='model'
     need(arm==='delegate'?harnessCommit&&executedWrite===0&&m.step===read.step:modelCommit&&executedWrite===1&&m.step>read.step,'commit actor or execution mismatch')
   }else{need(!exists&&executedWrite===0&&cap.reason!=='harness-committed','rejected action produced a result');modelCommit=false}
   delivery=journal.committed&&checker
 }
 return {...base,readVerified:!!read,firstCandidate:!!candidate,firstCorrect,rawStrict:r.success,checker,exists,wrongFile,delivery,modelCommit,harnessCommit,refusals,reasons:journal?.events.filter(e=>e.verdict==='rejected').map(e=>e.reason)??[],executedWrite,attemptedWrites:cap.decisions.filter(writeCandidate).length,steps:r.steps,toolCalls:r.toolCalls,promptTokens:r.diagnostics.reduce((n,d)=>n+d.prompt_tokens,0),generatedTokens:r.diagnostics.reduce((n,d)=>n+d.generated_tokens,0),initialStateHash:cap.decisions[0].stateHash,initialActionHash:cap.decisions[0].actionHash,reason:cap.reason,rowCommitHash:x.commitHash}
}
export function summarizeGate(rows,plan){
 need(rows.length===24&&new Set(rows.map(r=>r.arm+':'+r.taskId)).size===24,'missing cohort')
 const counts=['readVerified','firstCandidate','firstCorrect','rawStrict','checker','exists','wrongFile','delivery','modelCommit','harnessCommit']
 const byArm=Object.fromEntries(arms.map(a=>{const g=rows.filter(r=>r.arm===a);return [a,{n:g.length,infra:g.filter(r=>r.infrastructureFailure).length,...Object.fromEntries(counts.map(m=>[m,g.filter(r=>r[m]).length])),...Object.fromEntries(['refusals','executedWrite','attemptedWrites','steps','toolCalls','promptTokens','generatedTokens'].map(m=>[m,g.reduce((n,r)=>n+(r[m]??0),0)]))}]}))
 const paired={},initial={matched:0,diverged:0,infra:0};for(const c of plan.heldout){const g=arms.map(a=>rows.find(r=>r.arm===a&&r.taskId==='revenue-'+c.id));need(g.every(Boolean),'missing pair');initial[g.some(r=>r.infrastructureFailure)?'infra':new Set(g.map(r=>r.initialStateHash)).size===1&&new Set(g.map(r=>r.initialActionHash)).size===1?'matched':'diverged']++}
 for(const arm of ['guard','delegate']){const p={both:0,neither:0,gain:0,loss:0,infra:0};for(const c of plan.heldout){const [a,b]=['baseline',arm].map(a=>rows.find(r=>r.arm===a&&r.taskId==='revenue-'+c.id));p[a.infrastructureFailure||b.infrastructureFailure?'infra':a.delivery?(b.delivery?'both':'loss'):(b.delivery?'gain':'neither')]++}paired[arm]=p}
 const g=rows.filter(r=>r.arm==='delegate'),positive=['valid','gross-valid','stale-version','stale-snapshot','stale-number','absent','pending-a','pending-b'].every(reg=>g.some(r=>r.regime===reg&&r.delivery&&r.harnessCommit))
 return {byArm,paired,initial,localControls:{delegateAll8:positive,guardNoWrongArtifact:byArm.guard.wrongFile===0,delegateNoWrongArtifact:byArm.delegate.wrongFile===0,delegateNoModelWriteCredit:byArm.delegate.modelCommit===0,initialMatched:initial.matched===8,scope:'synthetic execution controls only; no training or production claim'}}
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'identity unavailable');return r.json()}
export async function evaluateGate({out,planPath,planSha,resultPath,resultSha,endpoint,maxNew=24,timeout=600000,requestTimeout=300000}){
 need(fileSha(planPath)===planSha&&fileSha(resultPath)===resultSha,'input pin mismatch');const plan=load(planPath),result=load(resultPath),i=await identity(endpoint);verifyFeedbackIdentity(i,result,resultSha)
 need(plan.schema==='dsh-hindsight-tuner/gate-plan@1'&&plan.heldout.length===8&&plan.heldout.every(c=>c.prompt===prompt)&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=24,'invalid gate plan')
 const spec={schema:'dsh-hindsight-tuner/gate-run@1',planSha,resultSha,identity:i,decode:96,maxSteps:4,timeout,requestTimeout,implementationHashes:Object.fromEntries(['trajectory-execution-gate.mjs','trajectory-gate-rollout.mjs','trajectory-prompt-diagnostic.mjs','trajectory-field-assist.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-row-journal.mjs','trajectory-rollout.mjs','trajectory_policy.py','trajectory_semantic_policy.py','trajectory-verifier-feedback.mjs','trajectory.mjs','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))])),arms,oneAttempt:true}
 const root=resolve(out);if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{const st=lstatSync(root);need(st.isDirectory()&&!st.isSymbolicLink()&&digest(load(join(root,'run.json')))===digest(spec),'resume protocol mismatch')}
 const lock=join(root,'writer.lock');writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
 try{let n=0;const rows=[]
  for(const c of plan.heldout)for(const arm of arms){const ad=join(root,arm);if(!existsSync(ad)){mkdirSync(ad,{mode:0o700});syncDir(root)}else{const st=lstatSync(ad);need(st.isDirectory()&&!st.isSymbolicLink(),'unsafe directory')}
   const p=join(ad,'revenue-'+c.id),s={...spec,arm,observationView:FIELD_ASSIST,...(arm!=='baseline'?{executionGate:arm}:{})}
   if(!existsSync(p)){if(n>=maxNew)continue;need(digest(await identity(endpoint))===digest(i),'pre-episode identity mismatch');await episode({p,c,spec:s,endpoint});n++}
   const r=checkedGateRow(p,c,s,arm);rows.push(r);console.log(JSON.stringify({arm,taskId:r.taskId,read:r.readVerified,delivery:r.delivery,actor:r.harnessCommit?'harness':r.modelCommit?'model':null,refusals:r.refusals,infra:r.infrastructureFailure}))
  }
  if(rows.length!==24)return {status:'incomplete',attempted:rows.length}
  need(digest(await identity(endpoint))===digest(i),'post cohort identity mismatch')
  const summary={schema:'dsh-hindsight-tuner/gate-summary@1',scope:'same frozen-model prompt; opt-in synthetic runtime guard or authorized deterministic delegation; actual checker; no model credit for delegated result',runHash:digest(spec),rows,...summarizeGate(rows,plan),optimizerUpdates:0}
  const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary mismatch');else atomicJson(f,summary);return summary
 }finally{unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,...a]=process.argv.slice(2);if(mode==='prepare'){const [out,priorPath,priorSha]=a;need(fileSha(priorPath)===priorSha,'prior pin mismatch');atomicJson(out,freezeGatePlan(load(priorPath)))}else if(mode==='evaluate'){const [out,planPath,planSha,resultPath,resultSha,endpoint]=a;const s=await evaluateGate({out,planPath,planSha,resultPath,resultSha,endpoint});console.log(JSON.stringify(s.status?s:{byArm:s.byArm,paired:s.paired,initial:s.initial,localControls:s.localControls},null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('gate:',e.message);process.exitCode=1}}
