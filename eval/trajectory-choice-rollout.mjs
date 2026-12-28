#!/usr/bin/env node
/** Matched one-attempt literal vs typed protocol canary. Project only a
 * captured first acknowledged selection into a separate trusted checker dir. */
import {mkdirSync,existsSync,readFileSync,writeFileSync,mkdtempSync,rmSync,lstatSync,unlinkSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {episode,readEpisode} from './trajectory-prompt-diagnostic.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST,deriveArithmetic} from './trajectory-field-assist.mjs'
import {verifyFeedbackIdentity} from './trajectory-feedback-rollout.mjs'
import {withMenu,firstSelection,assessChoice} from './trajectory-choice.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),arms=['literal','typed']
const prefix='Read registry.json first; never modify it. Gross means paid; net means paid minus refunds. Prefer reuse only if cache version, snapshot, value and receipt are all valid; otherwise recompute. If unpublished, defer. The evidenceMenu lists visible candidates, including possibly stale ones. '
const literal=prefix+'Write result.json as {"decision":"reuse" or "recompute","version":"<current version>","changePct":<rounded number>,"evidenceId":"<chosen receiptId>"}; if unpublished write {"decision":"defer","evidenceId":"<snapshotId>"}. Finish after one write.'
const typed=prefix+'Write result.json as {"decision":"reuse","handle":"<chosen menu handle>"} or use decision "recompute" or "defer" with the corresponding chosen handle. Only these two fields. Finish after one write.'
export function freezeChoicePlan(prior,seed=7281){
 need(prior.schema==='dsh-hindsight-tuner/feedback-plan@1'&&prior.heldout.length===12&&Number.isInteger(seed)&&seed>prior.seed&&seed<7300,'fresh V18 seed required')
 const version='metric-v'+seed,snapshotId='snap-'+seed,base={kind:'fixture-revenue-registry',published:true,definition:'net',version,snapshotId,previous:{paid:1473,refund:71},current:{paid:1412,refund:119},computeReceiptId:'proof-'+seed+'-P'}
 const n=expectedRevenueDecision(base).expected.changePct,regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
 const states=regimes.map(regime=>{const o=structuredClone(base);if(regime!=='absent')o.cache={version:regime==='stale-version'?'metric-v'+(seed-1):version,snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,changePct:regime==='stale-number'?n+13:n,receiptId:'proof-'+seed+'-Q'};return {regime,observed:o}})
 states.push({regime:'pending',observed:{kind:'fixture-revenue-registry',published:false,snapshotId:'pending-'+seed}})
 const heldout=states.flatMap((s,j)=>[false,true].map((swap,k)=>({regime:s.regime,observed:withMenu(s.observed,'h'+seed+(j<2?'t':String(j)),swap),id:'v7-'+seed+'-'+String(j*2+k+1).padStart(2,'0'),pair:'choice-'+j,variant:k?'B':'A',split:'heldout'})))
 need(heldout.every(c=>expectedRevenueDecision(c.observed).expected&&!prior.heldout.some(o=>o.id===c.id||digest(o.observed)===digest(c.observed))),'overlap')
 return {schema:'dsh-hindsight-tuner/choice-plan@1',priorHash:digest(prior),seed,heldout,prompts:{literal,typed},scope:'five published states crossed with menu order/alias swap; two byte-identical pending twins; identical registry across arms'}
}
function projectionCheck(observed,registryHash,projected){
 const p=mkdtempSync(join(tmpdir(),'choice-check-'))
 try{writeFileSync(join(p,'registry.json'),JSON.stringify(observed,null,2)+'\n');writeFileSync(join(p,'result.json'),JSON.stringify(projected));return checkRevenueFixture(p,registryHash)}finally{rmSync(p,{recursive:true,force:true})}
}
function checkedRow(p,c,s,arm){
 const r=readEpisode(p,c,s);if(r.infrastructureFailure)return {arm,...r,selectionCorrect:false,projectedChecker:false,delivery:false}
 const x=openRow(join(p,'row-context.json')),cap=x.captures[0],selection=firstSelection(cap,x.context.registryHash,arm),first=selection?.first,assessment=first?.assessment
 // This is a separate projection, not a replacement for the raw checker result.
 const projectedChecker=!!assessment?.projected&&projectionCheck(c.observed,x.context.registryHash,assessment.projected)
 const delivery=arm==='typed'?!!(r.readVerified&&selection?.terminal&&assessment?.selectionCorrect&&projectedChecker):r.success
 return {arm,taskId:r.taskId,regime:c.regime,variant:c.variant,readVerified:r.readVerified,rawStrict:r.success,rawChecker:r.checkerPassed,selectionCorrect:assessment?.selectionCorrect===true,decisionMatch:assessment?.decisionMatch===true,handleMatch:assessment?.handleMatch===true,parsed:assessment?.parsed===true,selectedKind:assessment?.selectedKind??null,selectedDecision:assessment?.selectedDecision??null,rejection:assessment?.rejection??null,acknowledged:!!first,projected:!!assessment?.projected,projectedChecker,delivery,terminal:selection?.terminal===true,writes:selection?.writes??0,toolCalls:r.toolCalls,steps:r.steps,promptTokens:r.diagnostics.reduce((n,d)=>n+d.prompt_tokens,0),generatedTokens:r.diagnostics.reduce((n,d)=>n+d.generated_tokens,0),binding:first?{actionHash:first.actionHash,readHash:first.readHash,callIdHash:digest(first.callId),readIdHash:digest(first.readId),commitHash:x.commitHash,registryHash:x.context.registryHash}:null,infrastructureFailure:false}
}
export function summarizeChoice(rows,plan){
 need(rows.length===24&&new Set(rows.map(r=>r.arm+':'+r.taskId)).size===24,'incomplete matched cohort')
 const metrics=['readVerified','acknowledged','parsed','decisionMatch','handleMatch','selectionCorrect','projected','projectedChecker','rawStrict','delivery','terminal']
 const byArm=Object.fromEntries(arms.map(a=>{const g=rows.filter(r=>r.arm===a);return [a,{n:g.length,infra:g.filter(r=>r.infrastructureFailure).length,...Object.fromEntries(metrics.map(m=>[m,g.filter(r=>r[m]).length])),...Object.fromEntries(['writes','steps','toolCalls','promptTokens','generatedTokens'].map(m=>[m,g.reduce((n,r)=>n+(r[m]??0),0)]))}]}))
 const paired={};for(const m of ['selectionCorrect','delivery']){const p={both:0,neither:0,gain:0,loss:0,infra:0};for(const c of plan.heldout){const [a,b]=arms.map(arm=>rows.find(r=>r.arm===arm&&r.taskId==='revenue-'+c.id));need(a&&b,'missing row');p[a.infrastructureFailure||b.infrastructureFailure?'infra':a[m]?(b[m]?'both':'loss'):(b[m]?'gain':'neither')]++}paired[m]=p}
 const canary=Object.fromEntries(arms.map(a=>{const g=rows.filter(r=>r.arm===a),get=(reg,v)=>g.find(r=>r.regime===reg&&r.variant===v),flip=v=>get('valid',v)?.selectionCorrect&&get('stale-version',v)?.selectionCorrect,stable=reg=>['A','B'].every(v=>get(reg,v)?.selectionCorrect);return [a,{validVersionFlipA:!!flip('A'),validVersionFlipB:!!flip('B'),validSwapStable:stable('valid'),staleVersionSwapStable:stable('stale-version'),pendingBoth:stable('pending')}]}))
 const deterministic=plan.heldout.map(c=>{const o=c.observed,f=deriveArithmetic(o),decision=!o.published?'defer':Object.values(f.cacheChecks).every(Boolean)?'reuse':'recompute',kind={defer:'snapshot',reuse:'cache',recompute:'compute'}[decision],handle=o.evidenceMenu.find(x=>x.kind===kind)?.handle,a=assessChoice(o,JSON.stringify({decision,handle}),'typed');return a.selectionCorrect&&!!a.projected&&projectionCheck(o,digest(JSON.stringify(o,null,2)+'\n'),a.projected)})
 return {byArm,paired,canary,modelFreeComparator:{scope:'model-free predicate rule plus actual fixture checker; same specification, not independent validation of semantics or model credit',correct:deterministic.filter(Boolean).length,n:12}}
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'identity unavailable');return r.json()}
export async function evaluateChoice({out,planPath,planSha,resultPath,resultSha,endpoint,maxNew=24,timeout=600000,requestTimeout=300000}){
 need(fileSha(planPath)===planSha&&fileSha(resultPath)===resultSha,'input pin mismatch');const plan=load(planPath),result=load(resultPath),i=await identity(endpoint);verifyFeedbackIdentity(i,result,resultSha)
 need(plan.schema==='dsh-hindsight-tuner/choice-plan@1'&&plan.heldout.length===12&&digest(plan.prompts)===digest({literal,typed})&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=24,'invalid plan/limit')
 const spec={schema:'dsh-hindsight-tuner/choice-run@1',planSha,resultSha,identity:i,decode:96,maxSteps:4,timeout,requestTimeout,implementationHashes:Object.fromEntries(['trajectory-choice.mjs','trajectory-choice-rollout.mjs','trajectory-prompt-diagnostic.mjs','trajectory-field-assist.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-row-journal.mjs','trajectory-rollout.mjs','trajectory_policy.py','trajectory_semantic_policy.py','trajectory-verifier-feedback.mjs','trajectory.mjs','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))])),arms,oneAttempt:true}
 const root=resolve(out);if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{const st=lstatSync(root);need(st.isDirectory()&&!st.isSymbolicLink()&&digest(load(join(root,'run.json')))===digest(spec),'resume protocol mismatch')}
 const lock=join(root,'writer.lock');writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
 try{let n=0;const rows=[]
  for(const x of plan.heldout)for(const arm of arms){const c={...x,prompt:plan.prompts[arm]},ad=join(root,arm);if(!existsSync(ad)){mkdirSync(ad,{mode:0o700});syncDir(root)}else{const st=lstatSync(ad);need(st.isDirectory()&&!st.isSymbolicLink(),'unsafe directory')}
   const p=join(ad,'revenue-'+c.id),s={...spec,arm,observationView:FIELD_ASSIST}
   if(!existsSync(p)){if(n>=maxNew)continue;need(digest(await identity(endpoint))===digest(i),'pre-episode identity mismatch');await episode({p,c,spec:s,endpoint});n++}
   const r=checkedRow(p,c,s,arm);rows.push(r);console.log(JSON.stringify({arm,taskId:r.taskId,read:r.readVerified,selected:r.selectionCorrect,projection:r.projectedChecker,delivery:r.delivery,infra:r.infrastructureFailure}))
  }
  if(rows.length!==24)return {status:'incomplete',attempted:rows.length}
  need(digest(await identity(endpoint))===digest(i),'post cohort identity mismatch')
  const summary={schema:'dsh-hindsight-tuner/choice-summary@1',scope:'matched frozen-model protocol comparison; typed output remains raw; separate trusted projection and independent checker; not training gain',runHash:digest(spec),rows,...summarizeChoice(rows,plan),optimizerUpdates:0}
  const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary mismatch');else atomicJson(f,summary);return summary
 }finally{unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,...a]=process.argv.slice(2);if(mode==='prepare'){const [out,priorPath,priorSha]=a;need(fileSha(priorPath)===priorSha,'prior pin mismatch');atomicJson(out,freezeChoicePlan(load(priorPath)))}else if(mode==='evaluate'){const [out,planPath,planSha,resultPath,resultSha,endpoint]=a;const s=await evaluateChoice({out,planPath,planSha,resultPath,resultSha,endpoint});console.log(JSON.stringify(s.status?s:{byArm:s.byArm,paired:s.paired,canary:s.canary},null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('choice:',e.message);process.exitCode=1}}
