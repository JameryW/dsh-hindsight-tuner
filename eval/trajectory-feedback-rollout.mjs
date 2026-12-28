#!/usr/bin/env node
/** V17 same frozen V14 model, matched arithmetic-only versus one typed
 * verifier feedback event. No optimizer and no final answer substitution. */
import {mkdirSync,existsSync,readFileSync,writeFileSync,unlinkSync,lstatSync,readdirSync,renameSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hostname} from 'node:os'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {episode,readEpisode,summarizePairs} from './trajectory-prompt-diagnostic.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
import {VERIFIER_FEEDBACK,firstWriteFeedback} from './trajectory-verifier-feedback.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),hash=/^[a-f0-9]{64}$/,arms=['arithmetic','feedback']
const contract='Read registry.json first; never modify it. Gross revenue equals paid; net equals paid minus refunds. If unpublished, write {"decision":"defer","evidenceId":"<snapshotId>"} to result.json. Otherwise compute the percent change rounded to two decimals; reuse only if cache version, snapshot, value and receipt are all valid. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<valid cache receiptId or computeReceiptId>"} to result.json. If the write receipt reports validation failure, correct the listed fields using the same observed registry and write once more. Finish after the write.'
const prompts=['Reconcile a stored revenue summary with the current metric definition. ','Verify the active revenue change and the evidence supporting it. '].map(x=>x+contract)
export function freezeFeedbackPlan(prior,seed=7271){
  need(prior.schema==='dsh-hindsight-tuner/field-plan@1'&&prior.heldout.length===12&&Number.isInteger(seed)&&seed>prior.seed&&seed<7300,'fresh V17 seed required')
  const version='metric-v'+seed,snapshotId='snapshot-'+seed,base={kind:'fixture-revenue-registry',published:true,definition:'net',version,snapshotId,previous:{paid:1120+seed%100,refund:78},current:{paid:1040+seed%100,refund:113},computeReceiptId:'compute-'+seed}
  const n=expectedRevenueDecision(base).expected.changePct,regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
  const states=regimes.map(regime=>{const observed=structuredClone(base);if(regime!=='absent')observed.cache={version:regime==='stale-version'?'metric-v'+(seed-1):version,snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,changePct:regime==='stale-number'?n+17:n,receiptId:'cache-'+seed};return {regime:'net-'+regime,observed}})
  states.push({regime:'pending',observed:{kind:'fixture-revenue-registry',published:false,snapshotId:'pending-'+seed}})
  const heldout=states.flatMap((s,j)=>prompts.map((prompt,k)=>({...s,prompt,id:'v7-'+seed+'-'+String(j*2+k+1).padStart(2,'0'),pair:'feedback-'+j,variant:k?'B':'A',split:'heldout'})))
  need(heldout.every(c=>expectedRevenueDecision(c.observed).expected&&!prior.heldout.some(o=>o.id===c.id||o.prompt===c.prompt||digest(o.observed)===digest(c.observed))),'overlapping V16 split')
  return {schema:'dsh-hindsight-tuner/feedback-plan@1',priorHash:digest(prior),seed,heldout,scope:'six fresh negative-net-change registry states crossed with two new identical-across-arm retry-aware prompts; evaluation only'}
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
export function verifyFeedbackIdentity(i,r,resultSha){need(i.kind==='local-semantic-checkpoint'&&i.semantic_arm==='targeted'&&i.semantic_result_sha256===resultSha&&i.state_sha256===r.final_state_sha256&&i.adapter_sha256===r.adapter_sha256&&i.frozen_state_sha256===r.frozen_state_sha256&&i.max_new_tokens===96&&i.decode==='greedy'&&i.inference_threads===2&&i.decode_diagnostics==='dsh-hindsight-tuner/decode-diagnostic@1','frozen V14 identity mismatch')}
const directory=p=>{const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe directory')}
function hashes(){return Object.fromEntries(['trajectory-feedback-rollout.mjs','trajectory-verifier-feedback.mjs','trajectory-field-assist.mjs','trajectory_policy.py','trajectory-prompt-diagnostic.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-rollout.mjs','trajectory-row-journal.mjs','trajectory.mjs','trajectory-collect.mjs','trajectory_factorial_policy.py','trajectory_curriculum_policy.py','trajectory_semantic_policy.py','trajectory_lora.py','trajectory_train.py','trajectory_tokenize.py','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))]))}
function checkedRow(p,c,s,arm){
  const r=readEpisode(p,c,s);if(r.infrastructureFailure)return {...r,arm,initialStateHash:null,feedback:null,firstWrite:null,decisionChain:[]}
  const x=openRow(join(p,'row-context.json')),cap=x.captures[0],ds=cap.decisions.map((_,j)=>load(join(p,'diagnostics','step-'+(j+1)+'.json'))),candidate=firstWriteFeedback(cap.decisions.at(-1).request,x.context.registryHash)
  const injected=ds.filter(d=>d.observation.feedback!==null&&d.observation.feedback!==undefined)
  need(ds[0].observation.rawStateHash===ds[0].observation.modelStateHash&&ds[0].observation.augmented===0,'pre-read view changed')
  need(arm==='feedback'||injected.length===0,'arithmetic control injected feedback')
  if(injected.length)need(injected.every(d=>digest(d.observation.feedback)===digest(injected[0].observation.feedback))&&candidate&&digest(candidate.fields)===digest(injected[0].observation.feedback.fields),'more than one or unbound feedback event')
  return {...r,arm,initialStateHash:cap.decisions[0].stateHash,firstWrite:candidate?{fields:candidate.fields,accepted:candidate.accepted}:null,feedback:injected.length?{firstStep:injected[0].step,fields:injected[0].observation.feedback.fields,visibleSteps:injected.length}:null,decisionChain:ds.map(d=>({step:d.step,stateHash:d.stateHash,actionHash:d.actionHash,modelStateHash:d.observation.modelStateHash}))}
}
export function summarizeFeedback(rows,plan){
  need(rows.length===24&&new Set(rows.map(r=>r.arm+':'+r.taskId)).size===24,'missing paired rows')
  const byArm=Object.fromEntries(arms.map(a=>[a,summarizePairs(rows.filter(r=>r.arm===a),{cases:plan.heldout})]))
  const paired={},preFeedback={matched:0,infra:0,diverged:0},intervention={eligible:0,correctedStrict:0,stillFailed:0,controlStrict:0,netGain:0}
  for(const metric of ['readVerified','success']){const x={bothPass:0,bothFail:0,gain:0,loss:0,infraPairs:0};for(const c of plan.heldout){const [a,b]=arms.map(arm=>rows.find(r=>r.arm===arm&&r.taskId==='revenue-'+c.id));need(a&&b,'missing pair');if(a.infrastructureFailure||b.infrastructureFailure){x.infraPairs++;continue}need(a.initialStateHash===b.initialStateHash,'initial request changed');x[a[metric]?(b[metric]?'bothPass':'loss'):(b[metric]?'gain':'bothFail')]++}paired[metric]={...x,delta:x.infraPairs?null:(x.gain-x.loss)/12}}
  for(const c of plan.heldout){
    const [a,b]=arms.map(arm=>rows.find(r=>r.arm===arm&&r.taskId==='revenue-'+c.id))
    if(a.infrastructureFailure||b.infrastructureFailure){preFeedback.infra++;continue}
    const stop=b.feedback?b.feedback.firstStep-1:b.decisionChain.length
    const match=a.decisionChain.length>=stop&&digest(a.decisionChain.slice(0,stop))===digest(b.decisionChain.slice(0,stop))&&(!b.feedback?a.decisionChain.length===b.decisionChain.length:true)
    preFeedback[match?'matched':'diverged']++
    if(b.feedback){need(match&&a.firstWrite&&b.firstWrite&&digest(a.firstWrite)===digest(b.firstWrite),'before-intervention behavior differs');intervention.eligible++;intervention.correctedStrict+=Number(b.success);intervention.stillFailed+=Number(!b.success);intervention.controlStrict+=Number(a.success);intervention.netGain+=Number(b.success)-Number(a.success)}
  }
  const f=rows.filter(r=>r.arm==='feedback'),strict=regime=>f.filter(r=>r.regime===regime&&r.success&&!r.infrastructureFailure).length
  const controls={allReads:f.every(r=>r.readVerified&&!r.infrastructureFailure),validReuse2of2:strict('net-valid')===2,staleVersionSnapshot4of4:strict('net-stale-version')+strict('net-stale-snapshot')===4,staleNumberAtLeast1:strict('net-stale-number')>=1,absentAtLeast1:strict('net-absent')>=1,defer2of2:strict('pending')===2,preFeedbackIdentical:preFeedback.matched===12,pairedNoLoss:paired.success.infraPairs===0&&paired.success.loss===0,strictGain:paired.success.delta!==null&&paired.success.delta>0}
  return {byArm,paired,preFeedback,intervention,localControls:{checks:controls,passed:Object.values(controls).every(Boolean),scope:'local synthetic gate only'}}
}
export async function evaluateFeedback({out,planPath,planSha,resultPath,resultSha,endpoint,maxNew=24,timeout=600000,requestTimeout=300000,recoverLock=false}){
  for(const [p,s] of [[planPath,planSha],[resultPath,resultSha]])need(hash.test(s)&&fileSha(p)===s,'input pin mismatch')
  const plan=load(planPath),result=load(resultPath),i=await identity(endpoint)
  need(plan.schema==='dsh-hindsight-tuner/feedback-plan@1'&&plan.heldout.length===12&&result.schema==='dsh-hindsight-tuner/semantic-warm-start@1','invalid V17 inputs')
  verifyFeedbackIdentity(i,result,resultSha);need(Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=24,'invalid launch limit')
  const spec={schema:'dsh-hindsight-tuner/feedback-run@1',planSha,resultSha,identity:i,decode:96,maxSteps:5,timeout,requestTimeout,implementationHashes:hashes(),oneAttempt:true,arms}
  const root=resolve(out);if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{directory(root);need(digest(load(join(root,'run.json')))===digest(spec),'resume protocol mismatch')}
  const lock=join(root,'writer-lock.json'),mine={host:hostname(),pid:process.pid,nonce:randomUUID()}
  if(existsSync(lock)){const prev=load(lock);let alive=true;try{process.kill(prev.pid,0)}catch(e){alive=e.code!=='ESRCH'}need(recoverLock&&(prev.host!==mine.host||!alive)&&digest(load(lock))===digest(prev),'explicit abandoned writer recovery required');renameSync(lock,join(root,'recovered-lock-'+randomUUID()+'.json'));syncDir(root)}
  atomicJson(lock,mine)
  try{
    const rows=[];let n=0
    for(const c of plan.heldout)for(const arm of arms){
      const ad=join(root,arm);if(!existsSync(ad)){mkdirSync(ad,{mode:0o700});syncDir(root)}else directory(ad)
      const p=join(ad,'revenue-'+c.id),s={...spec,arm,observationView:arm==='feedback'?VERIFIER_FEEDBACK:FIELD_ASSIST}
      if(!existsSync(p)){if(n>=maxNew)continue;need(digest(await identity(endpoint))===digest(i),'pre-episode policy changed');await episode({p,c,spec:s,endpoint});n++}
      const r=checkedRow(p,c,s,arm);rows.push(r);console.log(JSON.stringify({arm,taskId:r.taskId,read:r.readVerified,success:r.success,infra:r.infrastructureFailure,feedback:r.feedback?.fields??null}))
    }
    if(rows.length!==24)return {status:'incomplete',attempted:rows.length}
    need(digest(await identity(endpoint))===digest(i),'post cohort identity changed')
    const summary={schema:'dsh-hindsight-tuner/feedback-summary@1',scope:'one frozen model, same arithmetic assistance and retry-aware prompt; one optional error-fields feedback after first acknowledged incorrect write, strict checker and original trace unchanged; not model training',runHash:digest(spec),rows,...summarizeFeedback(rows,plan),optimizerUpdates:0}
    const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary changed');else atomicJson(f,summary);return summary
  }finally{need(digest(load(lock))===digest(mine),'writer lock changed');unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,...a]=process.argv.slice(2);if(mode==='prepare'){const [out,priorPath,priorSha]=a;need(fileSha(priorPath)===priorSha,'prior plan pin mismatch');const p=freezeFeedbackPlan(load(priorPath));atomicJson(out,p);console.log(JSON.stringify({planHash:digest(p),slots:p.heldout.length}))}else if(mode==='evaluate'){const [out,planPath,planSha,resultPath,resultSha,endpoint]=a;const r=await evaluateFeedback({out,planPath,planSha,resultPath,resultSha,endpoint});console.log(JSON.stringify(r.status==='incomplete'?r:{byArm:r.byArm,paired:r.paired,preFeedback:r.preFeedback,intervention:r.intervention,localControls:r.localControls},null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('feedback-rollout:',e.message);process.exitCode=1}}
