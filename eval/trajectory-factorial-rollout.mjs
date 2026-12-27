#!/usr/bin/env node
/** V11: fixed four-arm evaluation only, isolated single-task AB invocations.
 * An authoritative row and post-policy receipt are both necessary. No retry
 * of semantic failures, no training export, no model updates. */
import {spawn} from 'node:child_process'
import {hostname} from 'node:os'
import {randomUUID} from 'node:crypto'
import {mkdirSync,existsSync,readFileSync,unlinkSync,readdirSync,lstatSync,renameSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest,EXECUTION_CAPTURE_SCHEMA,recordedExecution} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {validateCampaign,resultFieldAudit} from './trajectory-collect.mjs'
import {makeRevenuePack,checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {verifyRevenueFixtureTurn} from './trajectory-revenue-fixture.mjs'
import {localEndpoint,scoreEpisode,compareRows} from './trajectory-rollout.mjs'
export const ARMS=['observed_uniform','observed_cdup','mixed_uniform','mixed_cdup']
const need=(v,m)=>{if(!v)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8'))
const here=dirname(fileURLToPath(import.meta.url)),script=join(here,'ab.mjs'),model='factorial-heldout-policy'
const hash=/^[a-f0-9]{64}$/
function dir(p){const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe journal directory')}
const implementation=()=>Object.fromEntries(['ab.mjs','harness.mjs','agents/openai-compatible.mjs','trajectory.mjs','trajectory-row-journal.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-collect.mjs','trajectory-rollout.mjs','trajectory-factorial-rollout.mjs','trajectory_policy.py','trajectory_factorial_policy.py','trajectory_factorial.py','trajectory_lora.py','trajectory_train.py','trajectory_tokenize.py'].map(f=>[f,fileSha(join(here,f))]))
export function bindings({resultPath,resultSha,planPath,proofPath,campaignPath}){
  need(hash.test(resultSha)&&fileSha(resultPath)===resultSha,'explicit factorial result pin mismatch')
  const result=load(resultPath),plan=load(planPath),proof=load(proofPath),campaign=load(campaignPath);validateCampaign(campaign)
  need(result.schema==='dsh-hindsight-tuner/factorial-experiment@1'&&plan.schema==='dsh-hindsight-tuner/factorial-plan@1'&&proof.schema==='dsh-hindsight-tuner/factorial-split@1'&&fileSha(planPath)===result.plan_sha256&&fileSha(proofPath)===plan.split_proof_sha256&&fileSha(campaignPath)===proof.campaignFileSha&&digest(campaign)===plan.campaignHash&&plan.campaignHash===proof.campaignHash,'factorial plan or frozen split mismatch')
  for(const split of ['train','heldout'])need(digest(campaign[split].map(c=>'revenue-'+c.id))===digest(proof[split+'TaskIds']),'split task mismatch')
  need(result.source_data_sha256===plan.source_data_sha256&&result.holdout_data_sha256===plan.holdout_data_sha256&&Object.keys(result.arms).sort().join()===ARMS.slice().sort().join()&&result.updates_per_arm===plan.settings.updates&&result.logical_supervised_per_update===plan.settings.supervised_per_update&&result.replay_supervised_per_mixed_update===plan.settings.replay_per_mixed_update,'factorial arm or budget mismatch')
  need(new Set(ARMS.map(a=>result.arms[a].final_state_sha256)).size===4&&ARMS.every(a=>{const r=result.arms[a];return hash.test(r.final_state_sha256)&&hash.test(r.adapter_sha256)&&r.initial_state_sha256===result.model.initial_state_sha256&&r.frozen_state_sha256===result.model.frozen_state_sha256&&r.by_update.length===result.updates_per_arm&&r.by_update.every(s=>s.logical_supervised_tokens===result.logical_supervised_per_update)}),'invalid checkpoint controls')
  return {result,plan,proof,campaign,resultSha}
}
export function verifyIdentity(i,arm,b,decode){
  const r=b.result.arms[arm],m=b.result.model
  need(r&&i.kind==='local-factorial-checkpoint'&&i.arm===arm&&i.state_sha256===r.final_state_sha256&&i.adapter_sha256===r.adapter_sha256&&i.factorial_result_sha256===b.resultSha&&i.plan_sha256===b.result.plan_sha256&&i.source_data_sha256===b.result.source_data_sha256&&i.holdout_data_sha256===b.result.holdout_data_sha256&&i.campaignHash===b.plan.campaignHash&&i.seed===b.plan.settings.seed&&i.dtype===m.dtype&&i.frozen_state_sha256===m.frozen_state_sha256&&i.max_new_tokens===decode&&i.decode==='greedy'&&hash.test(i.decode_config_sha256)&&i.path_policy==='fixture-explicit-dot-alias@1'&&Number.isInteger(i.inference_threads)&&i.inference_threads>=1&&i.inference_threads<=64&&typeof i.torch_version==='string'&&typeof i.transformers_version==='string'&&i.tokenizer_assets_sha256&&Object.keys(i.tokenizer_assets_sha256).length>0&&Object.values(i.tokenizer_assets_sha256).every(v=>hash.test(v)),'endpoint identity does not bind factorial checkpoint')
  return {decode:i.decode,max_new_tokens:i.max_new_tokens,seed:i.seed,dtype:i.dtype,decode_config_sha256:i.decode_config_sha256,path_policy:i.path_policy,tokenizer_assets_sha256:i.tokenizer_assets_sha256,inference_threads:i.inference_threads,torch_version:i.torch_version,transformers_version:i.transformers_version}
}
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
function ctxFor(p,c,spec,arm){
  const pack=join(p,'pack'),plan=load(join(pack,'label-plan.json')),tasks=load(join(pack,'tasks.json')).tasks,taskId='revenue-'+c.id,registryHash=digest(JSON.stringify(c.observed,null,2)+'\n')
  need(tasks.length===1&&tasks[0].id===taskId&&tasks[0].prompt===c.prompt&&plan.tasks[taskId].split==='heldout'&&plan.tasks[taskId].config.promptHash===digest(c.prompt)&&plan.tasks[taskId].config.registryHash===registryHash,'attempt differs from frozen heldout')
  return {schema:'dsh-hindsight-tuner/episode-row-context@1',split:'heldout',runHash:digest({spec,arm}),taskId,ordinal:1,model,maxSteps:spec.maxSteps,timeoutMs:spec.timeout,planHash:digest(plan),tasksFileSha:fileSha(join(pack,'tasks.json')),planFileSha:fileSha(join(pack,'label-plan.json')),registryHash}
}
function run(args,env){return new Promise((ok,fail)=>{let p=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});p.stderr.on('data',()=>{});p.once('error',fail);p.once('close',(code,signal)=>ok({code,signal:signal??null}))})}
function readEpisode(p,c,spec,arm,armIdentity){
  const taskId='revenue-'+c.id,base={arm,taskId,regime:c.regime},cp=join(p,'row-context.json'),post=join(p,'post-policy.json')
  dir(p)
  if(!existsSync(post))return {...base,checkerPassed:null,success:false,infrastructureFailure:true,reason:'interrupted-or-no-post-policy-receipt'}
  const receipt=load(post);need(receipt.identityHash===digest(armIdentity)&&receipt.runHash===digest({spec,arm}),'post policy receipt mismatch')
  if(!existsSync(join(p,'row-commit.json'))){need(receipt.commitHash===null,'authoritative row removed');return {...base,checkerPassed:null,success:false,infrastructureFailure:true,reason:'no-authoritative-row'}}
  const x=openRow(cp);need(digest(x.context)===digest(ctxFor(p,c,spec,arm))&&receipt.commitHash===x.commitHash,'sealed row/context mismatch')
  const cap=x.captures[0],r=x.row
  if(receipt.cli.code!==0||x.captureErrors.length||x.captures.length!==1||!cap?.ended||cap.header.schema!==EXECUTION_CAPTURE_SCHEMA||cap.header.hinted||cap.header.sessionId!==r.sessionId||cap.header.provider!=='openai'||!cap.decisions.length||cap.decisions.length>spec.maxSteps||!cap.decisions.every(d=>d.request.model===model&&d.request.temperature===0)||(!r.passed&&r.failureSignature!=='check-exit-1'))return {...base,checkerPassed:null,success:false,infrastructureFailure:true,reason:'runner-or-incomplete-capture'}
  need(digest(readFileSync(join(x.workspace,'registry.json'),'utf8'))===x.context.registryHash&&checkRevenueFixture(x.workspace,x.context.registryHash)===r.passed,'sealed registry/checker mismatch')
  const config=x.plan.tasks[taskId].config
  const actualWrite=cap.decisions.some(d=>{const v=verifyRevenueFixtureTurn({provider:'openai',decision:d,config});return v.verdict==='pass'&&v.reason==='verified-result-write'&&recordedExecution(cap,d)?.result.content==='Wrote result.json'})
  return {...base,...scoreEpisode(r,cap,config),runnerVerifiedWrite:actualWrite,initialStateHash:cap.decisions[0].stateHash,fieldAudit:resultFieldAudit({train:[c]},x.tasks).rows[0],usage:r.usage??null,commitHash:x.commitHash}
}
export function factorialSummary(rows,ids){
  const common=compareRows(rows,ids,ARMS)
  const pairs={};for(const [a,b] of [['observed_uniform','observed_cdup'],['mixed_uniform','mixed_cdup'],['observed_uniform','mixed_uniform'],['observed_cdup','mixed_cdup']]){
    const pair={bothPass:0,bothFail:0,gain:0,loss:0,infraPairs:0}
    for(const id of ids){const x=rows.find(r=>r.arm===a&&r.taskId===id),y=rows.find(r=>r.arm===b&&r.taskId===id);if(x.infrastructureFailure||y.infrastructureFailure){pair.infraPairs++;continue}pair[x.success?(y.success?'bothPass':'loss'):(y.success?'gain':'bothFail')]++}
    pairs[b+'_vs_'+a]={...pair,delta:pair.infraPairs?null:(pair.gain-pair.loss)/ids.length}
  }
  for(const id of ids)need(new Set(rows.filter(r=>r.taskId===id&&r.initialStateHash).map(r=>r.initialStateHash)).size<=1,'initial visible states differ across arms')
  for(const arm of ARMS){const rr=rows.filter(r=>r.arm===arm),a=common.arms[arm];a.runnerVerifiedWrites=rr.filter(r=>r.runnerVerifiedWrite).length;a.complete=rr.filter(r=>!r.infrastructureFailure).length;a.fields=Object.fromEntries(['decision','version','changePct','evidenceId'].map(k=>[k,{matched:rr.filter(r=>r.fieldAudit?.fields[k]===true).length,applicable:rr.filter(r=>Object.hasOwn(r.fieldAudit?.fields??{},k)).length}]))}
  const x=pairs.observed_cdup_vs_observed_uniform.delta,y=pairs.mixed_cdup_vs_mixed_uniform.delta
  return {arms:common.arms,paired:pairs,interaction:x===null||y===null?null:y-x}
}
export async function evaluateFactorial({out,arm,endpoint,decode=64,maxSteps=4,timeout=600000,requestTimeout=300000,maxNew=6,recoverLock=false,...paths}){
  need(ARMS.includes(arm)&&Number.isInteger(decode)&&decode>=1&&decode<=512&&Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(requestTimeout)&&requestTimeout>=1000&&requestTimeout<=600000&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=6,'invalid rollout bounds')
  const b=bindings(paths),i=await identity(endpoint),common=verifyIdentity(i,arm,b,decode),root=resolve(out)
  const spec={schema:'dsh-hindsight-tuner/factorial-rollout@1',resultSha:b.resultSha,planSha:b.result.plan_sha256,campaignHash:b.plan.campaignHash,common,decode,maxSteps,timeout,requestTimeout,model,implementationHashes:implementation(),taskIds:b.proof.heldoutTaskIds,arms:ARMS,oneAttempt:true}
  if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else{dir(root);need(digest(load(join(root,'run.json')))===digest(spec),'resume identity, code or protocol mismatch')}
  const lock=join(root,'writer-lock.json'),mine={host:hostname(),pid:process.pid,nonce:randomUUID()}
  if(existsSync(lock)){const prev=load(lock);let alive=true;try{process.kill(prev.pid,0)}catch(e){alive=e.code!=='ESRCH'}need(recoverLock&&(prev.host!==mine.host||!alive)&&digest(load(lock))===digest(prev),'writer lock exists; explicitly recover only after orphan processes stop');renameSync(lock,join(root,'recovered-lock-'+randomUUID()+'.json'));syncDir(root)}
  atomicJson(lock,mine)
  try{
    const ad=join(root,arm);if(!existsSync(ad)){mkdirSync(ad,{mode:0o700});atomicJson(join(ad,'identity.json'),i);syncDir(root)}else{dir(ad);need(digest(load(join(ad,'identity.json')))===digest(i),'arm identity changed')}
    let n=0
    for(const c of b.campaign.heldout){const p=join(ad,'revenue-'+c.id);if(existsSync(p)){readEpisode(p,c,spec,arm,i);continue}if(n>=maxNew)break
      need(digest(await identity(endpoint))===digest(i),'pre-episode policy changed');mkdirSync(p,{mode:0o700});syncDir(ad)
      const pack=makeRevenuePack(join(p,'pack'),{campaignCases:[[c.id,c.observed,c.prompt,'heldout']]});const cp=join(p,'row-context.json');atomicJson(cp,ctxFor(p,c,spec,arm))
      const env={...process.env,HOME:join(p,'home'),USERPROFILE:join(p,'home'),DSH_HOME:join(p,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:'openai',HINDSIGHT_EVAL_LLM_BASE_URL:localEndpoint(endpoint),HINDSIGHT_EVAL_LLM_MODEL:model,HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_MAX_STEPS:String(maxSteps),HINDSIGHT_EVAL_LLM_REQUEST_TIMEOUT_MS:String(requestTimeout),HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'true'}
      const cli=await run([script,'--tasks',join(p,'pack','tasks.json'),'--arms','A0','--agent-preset','openai','--no-isolate','--no-rubric','--repeats','1','--attempts','1','--timeout',String(timeout),'--report',join(p,'pack','report.json'),'--durable-row-context',cp],env)
      need(digest(await identity(endpoint))===digest(i),'post-episode policy changed');const commitHash=existsSync(join(p,'row-commit.json'))?openRow(cp).commitHash:null
      atomicJson(join(p,'post-policy.json'),{identityHash:digest(i),runHash:digest({spec,arm}),commitHash,cli});const r=readEpisode(p,c,spec,arm,i);n++;console.log(JSON.stringify({arm,taskId:r.taskId,success:r.success,infrastructureFailure:r.infrastructureFailure}))
    }
    const rows=[]
    for(const a of ARMS){const d=join(root,a);if(!existsSync(d))continue;dir(d);const ident=load(join(d,'identity.json'));need(digest(verifyIdentity(ident,a,b,decode))===digest(common),'stored policy protocol mismatch');need(readdirSync(d).every(f=>f==='identity.json'||spec.taskIds.includes(f)),'unexpected task directory');for(const c of b.campaign.heldout){const p=join(d,'revenue-'+c.id);if(existsSync(p))rows.push(readEpisode(p,c,spec,a,ident))}}
    if(rows.length!==24)return {status:'incomplete',planned:24,attempted:rows.length}
    const summary={schema:'dsh-hindsight-tuner/factorial-rollout-summary@1',scope:'same six synthetic frozen heldout tasks already used for oracle teacher-forced diagnostics; actual policy rollouts, not fresh external benchmark; no new training; local endpoint identities are not remote attestation',runHash:digest(spec),rows,...factorialSummary(rows,spec.taskIds),teacherForcedNll:Object.fromEntries(ARMS.map(a=>[a,b.result.arms[a].heldout.nll_per_token])),optimizerUpdates:0}
    const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary changed');else atomicJson(f,summary);return {status:'complete',...summary}
  }finally{need(digest(load(lock))===digest(mine),'writer lock ownership changed');unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const a=process.argv.slice(2),o={};need(a.length%2===0,'expected option pairs');for(let j=0;j<a.length;j+=2){const k=a[j].slice(2);need(['out','arm','endpoint','decode','maxSteps','timeout','requestTimeout','maxNew','resultPath','resultSha','planPath','proofPath','campaignPath','recoverLock'].includes(k)&&!Object.hasOwn(o,k),'invalid option');o[k]=['decode','maxSteps','timeout','requestTimeout','maxNew'].includes(k)?Number(a[j+1]):k==='recoverLock'?a[j+1]==='true':a[j+1]}const r=await evaluateFactorial(o);console.log(JSON.stringify({status:r.status,arms:r.arms,attempted:r.attempted},null,2))}catch(e){console.error('factorial-rollout:',e.message);process.exitCode=1}}
