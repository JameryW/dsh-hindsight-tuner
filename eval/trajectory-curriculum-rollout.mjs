#!/usr/bin/env node
/** V13 original vs targeted checkpoint on same freshly frozen paired prompts.
 * Reuses V12 actual runner, sealed diagnostic join, unchanged strict score. */
import {mkdirSync,existsSync,readFileSync,unlinkSync,lstatSync,readdirSync,renameSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hostname} from 'node:os'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {episode,readEpisode,summarizePairs} from './trajectory-prompt-diagnostic.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),arms=['frozen','targeted'],hash=/^[a-f0-9]{64}$/
const codeHashes=()=>Object.fromEntries(['trajectory-curriculum-rollout.mjs','trajectory-prompt-diagnostic.mjs','trajectory_policy.py','trajectory_curriculum.py','trajectory_curriculum_policy.py','trajectory-curriculum-bank.mjs','trajectory_factorial_policy.py','trajectory_lora.py','trajectory_train.py','trajectory_tokenize.py','trajectory.mjs','trajectory-row-journal.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-rollout.mjs','trajectory-collect.mjs','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))]))
const directory=p=>{const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe directory')}
export function curriculumBindings({resultPath,resultSha,proofPath,proofSha,planPath,originalResultPath}){
  need(hash.test(resultSha)&&fileSha(resultPath)===resultSha&&hash.test(proofSha)&&fileSha(proofPath)===proofSha,'curriculum result/proof pin mismatch')
  const result=load(resultPath),proof=load(proofPath),plan=load(planPath),original=load(originalResultPath),old=original.arms.mixed_cdup
  need(result.schema==='dsh-hindsight-tuner/curriculum-warm-start@1'&&proof.schema==='dsh-hindsight-tuner/curriculum-proof@1'&&plan.schema==='dsh-hindsight-tuner/curriculum-bank@1'&&result.proof_sha256===proofSha&&result.planHash===proof.planHash&&digest(plan)===proof.planHash&&fileSha(planPath)===proof.planFileSha&&fileSha(originalResultPath)===result.original_result_sha256&&original.plan_sha256===result.original_plan_sha256,'curriculum split or original pin mismatch')
  need(result.initial_state_sha256===old.final_state_sha256&&result.frozen_state_sha256===original.model.frozen_state_sha256&&result.initial_state_sha256!==result.final_state_sha256&&result.optimizer_updates===1&&hash.test(result.final_state_sha256)&&hash.test(result.adapter_sha256),'invalid warm checkpoint controls')
  need(plan.train.length===12&&plan.heldout.length===12&&digest(plan.train.map(c=>'revenue-'+c.id))===digest(proof.trainTaskIds)&&digest(plan.heldout.map(c=>'revenue-'+c.id))===digest(proof.heldoutTaskIds)&&!proof.trainTaskIds.some(id=>proof.heldoutTaskIds.includes(id))&&plan.train.every(c=>!plan.heldout.some(h=>digest(c.prompt)===digest(h.prompt)||digest(c.observed)===digest(h.observed))),'invalid or overlapping heldout cases')
  for(const pair of new Set(plan.heldout.map(c=>c.pair))){const x=plan.heldout.filter(c=>c.pair===pair);need(x.length===2&&x[0].variant!==x[1].variant&&digest(x[0].observed)===digest(x[1].observed)&&x[0].prompt!==x[1].prompt,'invalid matched prompt pair')}
  return {result,proof,plan,original,resultSha,proofSha}
}
export function verifyCurriculumIdentity(i,arm,b,decode){
  const r=b.result,m=b.original.model,old=b.original.arms.mixed_cdup,expected=arm==='frozen'?r.initial_state_sha256:r.final_state_sha256
  need(arms.includes(arm)&&i.kind==='local-curriculum-checkpoint'&&i.arm==='mixed_cdup'&&i.curriculum_arm===arm&&i.state_sha256===expected&&i.original_state_sha256===r.initial_state_sha256&&i.adapter_sha256===(arm==='frozen'?old.adapter_sha256:r.adapter_sha256)&&i.curriculum_result_sha256===b.resultSha&&i.curriculum_proof_sha256===b.proofSha&&i.curriculum_data_sha256===r.source_data_sha256&&i.curriculum_plan_hash===r.planHash&&i.factorial_result_sha256===r.original_result_sha256&&i.plan_sha256===r.original_plan_sha256&&i.source_data_sha256===b.original.source_data_sha256&&i.holdout_data_sha256===b.original.holdout_data_sha256&&i.frozen_state_sha256===r.frozen_state_sha256&&i.dtype===m.dtype&&i.seed===r.seed&&i.max_new_tokens===decode&&i.decode==='greedy'&&hash.test(i.decode_config_sha256)&&i.decode_diagnostics==='dsh-hindsight-tuner/decode-diagnostic@1'&&i.path_policy==='fixture-explicit-dot-alias@1'&&i.tokenizer_assets_sha256&&Object.keys(i.tokenizer_assets_sha256).length>0&&Object.values(i.tokenizer_assets_sha256).every(v=>hash.test(v))&&Number.isInteger(i.inference_threads)&&i.inference_threads>=1&&typeof i.torch_version==='string'&&typeof i.transformers_version==='string','policy identity does not match curriculum arm')
  const {kind,curriculum_arm,state_sha256,adapter_sha256,...common}=i;return common
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
export function compareCurriculum(rows,plan){
  need(rows.length===24&&new Set(rows.map(r=>r.arm+':'+r.taskId)).size===24&&rows.every(r=>arms.includes(r.arm)&&plan.heldout.some(c=>'revenue-'+c.id===r.taskId)),'missing or duplicate curriculum episodes')
  const byArm=Object.fromEntries(arms.map(a=>[a,summarizePairs(rows.filter(r=>r.arm===a),{cases:plan.heldout})]))
  const paired={}
  for(const metric of ['readVerified','success']){const x={bothPass:0,bothFail:0,gain:0,loss:0,infraPairs:0};for(const c of plan.heldout){const f=rows.find(r=>r.arm==='frozen'&&r.taskId==='revenue-'+c.id),t=rows.find(r=>r.arm==='targeted'&&r.taskId==='revenue-'+c.id);need(f&&t,'missing pair');if(f.infrastructureFailure||t.infrastructureFailure){x.infraPairs++;continue}need(f.initialStateHash===t.initialStateHash,'paired initial state differs');x[f[metric]?(t[metric]?'bothPass':'loss'):(t[metric]?'gain':'bothFail')]++}paired[metric]={...x,delta:x.infraPairs?null:(x.gain-x.loss)/12}}
  return {byArm,paired}
}
function observed(p,c,spec,arm){const r=readEpisode(p,c,spec);return {...r,arm,initialStateHash:r.infrastructureFailure?null:openRow(join(p,'row-context.json')).captures[0].decisions[0].stateHash}}
export async function evaluateCurriculum({out,arm,endpoint,decode=96,maxSteps=4,requestTimeout=300000,timeout=600000,maxNew=12,recoverLock=false,...params}){
  need(arms.includes(arm)&&Number.isInteger(decode)&&decode>=1&&decode<=512&&Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(requestTimeout)&&requestTimeout>=1000&&requestTimeout<=600000&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=12,'invalid bounds')
  const b=curriculumBindings(params),i=await identity(endpoint),common=verifyCurriculumIdentity(i,arm,b,decode),root=resolve(out)
  const spec={schema:'dsh-hindsight-tuner/curriculum-rollout@1',resultSha:b.resultSha,proofSha:b.proofSha,planHash:b.proof.planHash,common,decode,maxSteps,requestTimeout,timeout,implementationHashes:codeHashes(),oneAttempt:true,arms}
  if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{directory(root);need(digest(load(join(root,'run.json')))===digest(spec),'resume protocol changed')}
  const lock=join(root,'writer-lock.json'),mine={host:hostname(),pid:process.pid,nonce:randomUUID()}
  if(existsSync(lock)){const prev=load(lock);let alive=true;try{process.kill(prev.pid,0)}catch(e){alive=e.code!=='ESRCH'}need(recoverLock&&(prev.host!==mine.host||!alive)&&digest(load(lock))===digest(prev),'explicit abandoned writer recovery required');renameSync(lock,join(root,'recovered-lock-'+randomUUID()+'.json'));syncDir(root)}
  atomicJson(lock,mine)
  try{const d=join(root,arm),s={...spec,identity:i,arm};if(!existsSync(d)){mkdirSync(d,{mode:0o700});atomicJson(join(d,'arm-run.json'),s);syncDir(root)}else{directory(d);need(digest(load(join(d,'arm-run.json')))===digest(s),'arm spec changed')}
    let n=0;for(const c of b.plan.heldout){const p=join(d,'revenue-'+c.id);if(existsSync(p)){observed(p,c,s,arm);continue}if(n>=maxNew)break;need(digest(await identity(endpoint))===digest(i),'pre-episode policy changed');await episode({p,c,spec:s,endpoint});const r=observed(p,c,s,arm);n++;console.log(JSON.stringify({arm,taskId:r.taskId,variant:r.variant,read:r.readVerified,success:r.success,category:r.first?.category,infra:r.infrastructureFailure}))}
    const rows=[]
    for(const a of arms){const ad=join(root,a);if(!existsSync(ad))continue;directory(ad);const as=load(join(ad,'arm-run.json'));need(digest({...spec,identity:as.identity,arm:a})===digest(as)&&digest(verifyCurriculumIdentity(as.identity,a,b,decode))===digest(common),'stored arm protocol mismatch');need(readdirSync(ad).every(f=>f==='arm-run.json'||b.proof.heldoutTaskIds.includes(f)),'unexpected attempt directory');for(const c of b.plan.heldout){const p=join(ad,'revenue-'+c.id);if(existsSync(p))rows.push(observed(p,c,as,a))}}
    if(rows.length!==24)return {status:'incomplete',planned:24,attempted:rows.length}
    const summary={schema:'dsh-hindsight-tuner/curriculum-rollout-summary@1',scope:'paired before/after with one targeted warm-start update; six fresh registries each crossed with two unseen prompts; 12 slots per arm not independent cases; no optimizer update in rollout; no claim of stage-specific causal training effect',runHash:digest(spec),rows,...compareCurriculum(rows,b.plan),optimizerUpdatesDuringRollout:0};const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary changed');else atomicJson(f,summary);return summary
  }finally{need(digest(load(lock))===digest(mine),'writer lock changed');unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const a=process.argv.slice(2),o={};need(a.length%2===0,'expected option pairs');for(let j=0;j<a.length;j+=2){const k=a[j].slice(2);need(['out','arm','endpoint','decode','maxSteps','requestTimeout','timeout','maxNew','recoverLock','resultPath','resultSha','proofPath','proofSha','planPath','originalResultPath'].includes(k)&&!Object.hasOwn(o,k),'invalid option');o[k]=['decode','maxSteps','requestTimeout','timeout','maxNew'].includes(k)?Number(a[j+1]):k==='recoverLock'?a[j+1]==='true':a[j+1]}const r=await evaluateCurriculum(o);console.log(JSON.stringify(r.status==='incomplete'?r:{byArm:r.byArm,paired:r.paired},null,2))}catch(e){console.error('curriculum-rollout:',e.message);process.exitCode=1}}
