#!/usr/bin/env node
/** V14 V13-frozen vs semantic checkpoint on fresh paired registries.
 * Reuses V12 actual runner, sealed diagnostic join, unchanged strict score. */
import {mkdirSync,existsSync,readFileSync,unlinkSync,lstatSync,readdirSync,renameSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hostname} from 'node:os'
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {episode,readEpisode} from './trajectory-prompt-diagnostic.mjs'
import {compareCurriculum} from './trajectory-curriculum-rollout.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),arms=['frozen','targeted'],hash=/^[a-f0-9]{64}$/
const codeHashes=()=>Object.fromEntries(['trajectory-semantic-rollout.mjs','trajectory-semantic-bank.mjs','trajectory_semantic.py','trajectory_semantic_policy.py','trajectory-curriculum-rollout.mjs','trajectory-prompt-diagnostic.mjs','trajectory_policy.py','trajectory_curriculum.py','trajectory_curriculum_policy.py','trajectory-curriculum-bank.mjs','trajectory_factorial_policy.py','trajectory_lora.py','trajectory_train.py','trajectory_tokenize.py','trajectory.mjs','trajectory-row-journal.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-rollout.mjs','trajectory-collect.mjs','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))]))
const directory=p=>{const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe directory')}
export function semanticBindings({resultPath,resultSha,proofPath,proofSha,planPath,curriculumResultPath}){
  need(hash.test(resultSha)&&fileSha(resultPath)===resultSha&&hash.test(proofSha)&&fileSha(proofPath)===proofSha,'semantic result/proof pin mismatch')
  const result=load(resultPath),proof=load(proofPath),plan=load(planPath),prior=load(curriculumResultPath)
  need(result.schema==='dsh-hindsight-tuner/semantic-warm-start@1'&&proof.schema==='dsh-hindsight-tuner/semantic-proof@1'&&plan.schema==='dsh-hindsight-tuner/semantic-bank@1'&&result.semantic_proof_sha256===proofSha&&result.planHash===proof.planHash&&digest(plan)===proof.planHash&&fileSha(planPath)===proof.planFileSha&&fileSha(curriculumResultPath)===result.curriculum_result_sha256,'semantic split or prior pin mismatch')
  need(result.initial_state_sha256===prior.final_state_sha256&&result.frozen_state_sha256===prior.frozen_state_sha256&&result.initial_state_sha256!==result.final_state_sha256&&result.optimizer_updates===1&&hash.test(result.final_state_sha256)&&hash.test(result.adapter_sha256)&&result.semantic_contrast_sha256===proof.contrastFileSha,'invalid semantic checkpoint controls')
  need(plan.train.length===6&&plan.heldout.length===12&&digest(plan.train.map(c=>'revenue-'+c.id))===digest(proof.trainTaskIds)&&digest(plan.heldout.map(c=>'revenue-'+c.id))===digest(proof.heldoutTaskIds)&&!proof.trainTaskIds.some(id=>proof.heldoutTaskIds.includes(id))&&plan.train.every(c=>!plan.heldout.some(h=>digest(c.prompt)===digest(h.prompt)||digest(c.observed)===digest(h.observed))),'invalid or overlapping semantic heldout')
  for(const pair of new Set(plan.heldout.map(c=>c.pair))){const x=plan.heldout.filter(c=>c.pair===pair);need(x.length===2&&x[0].variant!==x[1].variant&&digest(x[0].observed)===digest(x[1].observed)&&x[0].prompt!==x[1].prompt,'invalid matched prompt pair')}
  return {result,proof,plan,prior,resultSha,proofSha}
}
export function verifySemanticIdentity(i,arm,b,decode){
  const r=b.result,prior=b.prior,expected=arm==='frozen'?r.initial_state_sha256:r.final_state_sha256
  need(arms.includes(arm)&&i.kind==='local-semantic-checkpoint'&&i.arm==='mixed_cdup'&&i.curriculum_arm==='targeted'&&i.semantic_arm===arm&&i.state_sha256===expected&&i.original_v13_state_sha256===r.initial_state_sha256&&i.adapter_sha256===(arm==='frozen'?prior.adapter_sha256:r.adapter_sha256)&&i.semantic_result_sha256===b.resultSha&&i.semantic_proof_sha256===b.proofSha&&i.semantic_contrast_sha256===r.semantic_contrast_sha256&&i.semantic_plan_hash===r.planHash&&i.curriculum_result_sha256===r.curriculum_result_sha256&&i.curriculum_proof_sha256===r.curriculum_proof_sha256&&i.factorial_result_sha256===r.original_result_sha256&&i.frozen_state_sha256===r.frozen_state_sha256&&i.seed===r.seed&&i.max_new_tokens===decode&&i.decode==='greedy'&&hash.test(i.decode_config_sha256)&&i.decode_diagnostics==='dsh-hindsight-tuner/decode-diagnostic@1'&&i.path_policy==='fixture-explicit-dot-alias@1'&&i.tokenizer_assets_sha256&&Object.keys(i.tokenizer_assets_sha256).length>0&&Object.values(i.tokenizer_assets_sha256).every(v=>hash.test(v))&&Number.isInteger(i.inference_threads)&&i.inference_threads>=1&&typeof i.torch_version==='string'&&typeof i.transformers_version==='string','policy identity does not match semantic arm')
  const {kind,semantic_arm,state_sha256,adapter_sha256,...common}=i;return common
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
function observed(p,c,spec,arm){const r=readEpisode(p,c,spec);return {...r,arm,initialStateHash:r.infrastructureFailure?null:openRow(join(p,'row-context.json')).captures[0].decisions[0].stateHash}}
export async function evaluateSemantic({out,arm,endpoint,decode=96,maxSteps=4,requestTimeout=300000,timeout=600000,maxNew=12,recoverLock=false,...params}){
  need(arms.includes(arm)&&Number.isInteger(decode)&&decode>=1&&decode<=512&&Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(requestTimeout)&&requestTimeout>=1000&&requestTimeout<=600000&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=12,'invalid bounds')
  const b=semanticBindings(params),i=await identity(endpoint),common=verifySemanticIdentity(i,arm,b,decode),root=resolve(out)
  const spec={schema:'dsh-hindsight-tuner/semantic-rollout@1',resultSha:b.resultSha,proofSha:b.proofSha,planHash:b.proof.planHash,common,decode,maxSteps,requestTimeout,timeout,implementationHashes:codeHashes(),oneAttempt:true,arms}
  if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{directory(root);need(digest(load(join(root,'run.json')))===digest(spec),'resume protocol changed')}
  const lock=join(root,'writer-lock.json'),mine={host:hostname(),pid:process.pid,nonce:randomUUID()}
  if(existsSync(lock)){const prev=load(lock);let alive=true;try{process.kill(prev.pid,0)}catch(e){alive=e.code!=='ESRCH'}need(recoverLock&&(prev.host!==mine.host||!alive)&&digest(load(lock))===digest(prev),'explicit abandoned writer recovery required');renameSync(lock,join(root,'recovered-lock-'+randomUUID()+'.json'));syncDir(root)}
  atomicJson(lock,mine)
  try{const d=join(root,arm),s={...spec,identity:i,arm};if(!existsSync(d)){mkdirSync(d,{mode:0o700});atomicJson(join(d,'arm-run.json'),s);syncDir(root)}else{directory(d);need(digest(load(join(d,'arm-run.json')))===digest(s),'arm spec changed')}
    let n=0;for(const c of b.plan.heldout){const p=join(d,'revenue-'+c.id);if(existsSync(p)){observed(p,c,s,arm);continue}if(n>=maxNew)break;need(digest(await identity(endpoint))===digest(i),'pre-episode policy changed');await episode({p,c,spec:s,endpoint});const r=observed(p,c,s,arm);n++;console.log(JSON.stringify({arm,taskId:r.taskId,variant:r.variant,read:r.readVerified,success:r.success,category:r.first?.category,infra:r.infrastructureFailure}))}
    const rows=[]
    for(const a of arms){const ad=join(root,a);if(!existsSync(ad))continue;directory(ad);const as=load(join(ad,'arm-run.json'));need(digest({...spec,identity:as.identity,arm:a})===digest(as)&&digest(verifySemanticIdentity(as.identity,a,b,decode))===digest(common),'stored arm protocol mismatch');need(readdirSync(ad).every(f=>f==='arm-run.json'||b.proof.heldoutTaskIds.includes(f)),'unexpected attempt directory');for(const c of b.plan.heldout){const p=join(ad,'revenue-'+c.id);if(existsSync(p))rows.push(observed(p,c,as,a))}}
    if(rows.length!==24)return {status:'incomplete',planned:24,attempted:rows.length}
    const summary={schema:'dsh-hindsight-tuner/semantic-rollout-summary@1',scope:'paired V13-frozen vs semantic contrast checkpoint; six new registries crossed with two prior heldout prompts; 12 slots per arm not independent; no rollout optimizer update; no general efficacy claim',runHash:digest(spec),rows,...compareCurriculum(rows,b.plan),optimizerUpdatesDuringRollout:0};const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary changed');else atomicJson(f,summary);return summary
  }finally{need(digest(load(lock))===digest(mine),'writer lock changed');unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const a=process.argv.slice(2),o={};need(a.length%2===0,'expected option pairs');for(let j=0;j<a.length;j+=2){const k=a[j].slice(2);need(['out','arm','endpoint','decode','maxSteps','requestTimeout','timeout','maxNew','recoverLock','resultPath','resultSha','proofPath','proofSha','planPath','curriculumResultPath'].includes(k)&&!Object.hasOwn(o,k),'invalid option');o[k]=['decode','maxSteps','requestTimeout','timeout','maxNew'].includes(k)?Number(a[j+1]):k==='recoverLock'?a[j+1]==='true':a[j+1]}const r=await evaluateSemantic(o);console.log(JSON.stringify(r.status==='incomplete'?r:{byArm:r.byArm,paired:r.paired},null,2))}catch(e){console.error('semantic-rollout:',e.message);process.exitCode=1}}
