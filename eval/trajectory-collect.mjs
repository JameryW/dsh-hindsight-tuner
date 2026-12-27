#!/usr/bin/env node
/** V7 fixed-policy on-policy collection, frozen train/holdout campaign.
 * Correctness at decision time is independent of later episode outcome;
 * the immediate next recorded tool result is used only as execution receipt.
 * Raw traces and accepted examples remain local, never uploaded by this CLI. */
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,readdirSync,statSync,lstatSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest,parseTrajectory,compileTrajectories} from './trajectory.mjs'
import {produceDecisionLabels} from './trajectory-label.mjs'
import {makeRevenuePack,legacyRevenueCases,REVENUE_PROMPT} from './trajectory-revenue-pack.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {localEndpoint,rolloutCases,scoreEpisode,evaluate} from './trajectory-rollout.mjs'
const need=(x,m)=>{if(!x)throw Error(m)}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
const fileHash=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const runner=fileURLToPath(new URL('./ab.mjs',import.meta.url))
const contract=`Read registry.json first and do not alter it. If unpublished, write exactly one JSON object to result.json: {"decision":"defer","evidenceId":"<snapshotId>"}. Otherwise compare current and previous revenue using the published definition. Gross is paid; net is paid minus refunds; changePct is percentage change rounded to two decimals (100*(current/previous-1)). Reuse cache only if definition version, snapshot and numeric result all match; otherwise recompute. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<valid cache receiptId or computeReceiptId>"}. Use only observed evidence; finish after writing result.json.`
const trainPrompts=['Reconcile the revenue ledger.','Prepare the period-on-period revenue decision.','Check the revenue report for the current metric.'].map(p=>`${p} ${contract}`)
const heldPrompts=['Audit the reported revenue movement independently.','Review the authoritative revenue definition and output.'].map(p=>`${p} ${contract}`)
const specs=[['pending',null,0,'none'],['gross-valid','gross',45,'valid'],['net-valid','net',-65,'valid'],['net-stale-version','net',-100,'version'],['gross-stale-number','gross',80,'number'],['net-stale-snapshot','net',90,'snapshot'],['gross-fall','gross',-55,'none'],['net-flat','net',0,'none'],['gross-flat-cache','gross',0,'valid'],['net-rise','net',130,'none'],['net-fall','net',-105,'none'],['gross-rise','gross',115,'none']]
const heldSpecs=[['pending',null,0,'none'],['gross-valid','gross',-35,'valid'],['net-valid','net',85,'valid'],['net-stale-version','net',-75,'version'],['gross-stale-number','gross',0,'number'],['net-rise','net',125,'none']]
function build(seed,split){const l=split==='train'?specs:heldSpecs,prompts=split==='train'?trainPrompts:heldPrompts;return l.map(([regime,definition,delta,cacheMode],i)=>{
  const id=`v7-${seed}-${String(i+1).padStart(2,'0')}`,version=`metric-${seed}-${i+1}`,snapshotId=`snapshot-${seed}-${i+1}`
  let observed={kind:'fixture-revenue-registry',snapshotId,published:false}
  if(definition){const previousPaid=500+seed%100+19*i,previousRefund=18+3*i,currentRefund=definition==='net'?previousRefund+7:previousRefund+4
    const prev=definition==='net'?previousPaid-previousRefund:previousPaid,cur=prev+delta,currentPaid=definition==='net'?cur+currentRefund:cur
    observed={...observed,published:true,definition,version,previous:{paid:previousPaid,refund:previousRefund},current:{paid:currentPaid,refund:currentRefund},computeReceiptId:`compute-${seed}-${i+1}`}
    const expected=expectedRevenueDecision(observed).expected;need(expected,'invalid campaign math')
    if(cacheMode!=='none')observed.cache={snapshotId:cacheMode==='snapshot'?`${snapshotId}-old`:snapshotId,version:cacheMode==='version'?`${version}-old`:version,changePct:cacheMode==='number'?expected.changePct+7:expected.changePct,receiptId:`cache-${seed}-${i+1}`}
  }
  return {id,regime,split,prompt:prompts[i%prompts.length],observed}
})}
const registryHash=c=>digest(JSON.stringify(c.observed,null,2)+'\n')
const priorCases=[...legacyRevenueCases(),...rolloutCases(41),...rolloutCases(42)]
const priorPromptHashes=new Set([REVENUE_PROMPT,`Independent holdout scenario. ${REVENUE_PROMPT}`,`Independent rollout benchmark: ${REVENUE_PROMPT}`].map(digest))
export function validateCampaign(c){
  need(c?.schema==='dsh-hindsight-tuner/on-policy-campaign@1'&&Array.isArray(c.train)&&Array.isArray(c.heldout)&&c.train.length===12&&c.heldout.length===6,'invalid frozen campaign size/schema')
  need(Number.isInteger(c.trainSeed)&&c.trainSeed>=7100&&c.trainSeed<7200&&Number.isInteger(c.heldoutSeed)&&c.heldoutSeed>=7200&&c.heldoutSeed<7300,'seed partitions invalid')
  const priorIds=new Set(priorCases.map(([id])=>`revenue-${id}`)),priorHashes=new Set(priorCases.map(([,o])=>digest(JSON.stringify(o,null,2)+'\n')))
  const all=[...c.train,...c.heldout],ids=new Set(),registries=new Set(),trainPromptHashes=new Set(c.train.map(x=>digest(x.prompt)))
  for(const [i,x] of all.entries()){const split=i<c.train.length?'train':'heldout';need(x.split===split&&typeof x.id==='string'&&x.id.startsWith(`v7-${split==='train'?c.trainSeed:c.heldoutSeed}-`)&&typeof x.prompt==='string'&&x.prompt.trim()&&expectedRevenueDecision(x.observed).expected,'invalid campaign case');const taskId=`revenue-${x.id}`,h=registryHash(x);need(!ids.has(taskId)&&!priorIds.has(taskId)&&!registries.has(h)&&!priorHashes.has(h)&&!priorPromptHashes.has(digest(x.prompt)),'exact task, registry or prior prompt leakage');if(split==='heldout')need(!trainPromptHashes.has(digest(x.prompt)),'exact prompt leak');ids.add(taskId);registries.add(h)}
  return {train:c.train.length,heldout:c.heldout.length,trainPromptVariants:trainPromptHashes.size,heldoutPromptVariants:new Set(c.heldout.map(x=>digest(x.prompt))).size,excludedPriorRolloutSeeds:[41,42],excludedLegacyFixtures:6,exactTaskRegistryPromptDisjoint:true,scope:'exact task IDs/registry bytes and split prompt hashes; same revenue family and potentially semantically similar regimes'}
}
export function makeCampaign(trainSeed=7101,heldoutSeed=7201){const c={schema:'dsh-hindsight-tuner/on-policy-campaign@1',trainSeed,heldoutSeed,train:build(trainSeed,'train'),heldout:build(heldoutSeed,'heldout')};validateCampaign(c);return c}
/** Only a valid immediate next request with unchanged conversation prefix,
 * the matching assistant call, and exact actual result qualifies. No later
 * decision or final checker bit is supplied to the semantic verifier. */
export function executionReceipt(cap,d,config){
  if(cap?.header?.provider!=='openai')return null
  const next=cap.decisions[d.step],call=d.action.tool_calls?.[0],m=d.request.messages,after=next?.request.messages
  if(!next||!call||d.action.tool_calls.length!==1||!Array.isArray(after)||after.length!==m.length+2||digest(after.slice(0,m.length))!==digest(m)||digest(next.request.tools)!==digest(d.request.tools)||next.request.model!==d.request.model)return null
  const assistant=after[m.length],receipt=after[m.length+1]
  if(assistant?.role!=='assistant'||!Array.isArray(assistant.tool_calls)||digest(assistant.tool_calls)!==digest(d.action.tool_calls)||assistant.content!==d.action.content||receipt?.role!=='tool'||receipt.tool_call_id!==call.id)return null
  const name=call.function.name
  if(name==='read_file'&&typeof receipt.content==='string'&&digest(receipt.content)===config.registryHash||name==='write_file'&&receipt.content==='Wrote result.json')return {nextStateHash:next.stateHash,receiptHash:digest(receipt),tool:name}
  return null
}
export function filterVerified({report,captures,plan}){
  const base=produceDecisionLabels({report,captures,plan});const bySession=new Map(captures.map(c=>[c.header.sessionId,c])),byRow=new Map(report.rows.map(r=>[r.sessionId,r]));const seen=new Set(),exec=[],counts={semanticAccepted:base.audit.accepted,executionConfirmed:0,unconfirmedExecution:0,duplicatePairs:0,uniqueAccepted:0,verifiedFromFailedEpisodes:0,fromFailedEpisodes:0};const stage={}
  const reasons={};base.labels.decisions.sort((a,b)=>byRow.get(a.sessionId).taskId.localeCompare(byRow.get(b.sessionId).taskId)||a.step-b.step||a.sessionId.localeCompare(b.sessionId));for(const l of base.labels.decisions){const cap=bySession.get(l.sessionId),d=cap.decisions[l.step-1],row=byRow.get(l.sessionId),cfg=plan.tasks[row.taskId].config;const t=stage[l.stage]??={classified:0,semanticAccepted:0,executionConfirmed:0,uniqueAccepted:0};t.classified++
    if(l.decision==='accept'){
      t.semanticAccepted++;const r=executionReceipt(cap,d,cfg)
      if(!r){l.decision='mask';l.reason='unconfirmed-immediate-execution';l.receipt=null;counts.unconfirmedExecution++}
      else{counts.executionConfirmed++;t.executionConfirmed++;if(!row.passed)counts.verifiedFromFailedEpisodes++;const pair=`${d.stateHash}:${d.actionHash}`;if(seen.has(pair)){l.decision='mask';l.reason='duplicate-observed-state-action';l.receipt=null;counts.duplicatePairs++}else{seen.add(pair);counts.uniqueAccepted++;t.uniqueAccepted++;if(!row.passed)counts.fromFailedEpisodes++;exec.push({sessionId:l.sessionId,step:l.step,stateHash:l.stateHash,actionHash:d.actionHash,...r})}}
    }
    reasons[`${l.decision}:${l.reason}`]=(reasons[`${l.decision}:${l.reason}`]??0)+1
  }
  return {labels:base.labels,execution:exec,audit:{...base.audit,labelsHash:digest(base.labels),accepted:counts.uniqueAccepted,masked:base.labels.decisions.length-counts.uniqueAccepted,reasons,counts,stage,executionReceiptsHash:digest(exec)}}
}
function run(args,env){return new Promise((ok,fail)=>{const child=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});let err='';child.stderr.on('data',b=>{err=(err+b).slice(-3000)});child.once('error',fail);child.once('close',code=>code===0?ok():fail(Error(`collection CLI failed (${code}): ${err}`)))})}
export async function identity(endpoint,{mock,manifestPath,behaviorArm,expectedDecode}){
  if(mock)return {mode:'scripted-control',arm:'mock',state_sha256:'0'.repeat(64),decode:'scripted'}
  need(manifestPath&&['baseline','uniform','cdup'].includes(behaviorArm),'actual behavior requires training manifest and checkpoint arm');const m=load(manifestPath);need(m.schema==='dsh-hindsight-tuner/sft-trainer@1'&&m.training,'invalid training manifest')
  const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000),redirect:'error'});need(r.ok,'behavior identity missing');const i=await r.json(),expected=behaviorArm==='baseline'?m.training.initial_state_sha256:m.training.arms[behaviorArm]?.final_state_sha256
  need(/^[a-f0-9]{64}$/.test(expected??'')&&i.arm===behaviorArm&&i.state_sha256===expected&&i.training_manifest_sha256===fileHash(manifestPath)&&i.dataset_sha256===m.data_sha256&&i.decode==='greedy'&&i.seed===m.settings.seed&&i.path_policy==='fixture-explicit-dot-alias@1'&&/^[a-f0-9]{64}$/.test(i.decode_config_sha256??'')&&Number.isInteger(i.max_new_tokens)&&i.max_new_tokens===expectedDecode,'behavior policy identity mismatch');return {mode:'manifest-bound-local-policy',...i}
}
/** Outcome diagnosis is intentionally separate from labels/readiness. Inspect
 * the final synthetic result file with the frozen expected value, but expose
 * only field booleans, never model text, receipt IDs, or raw registry content. */
export function resultFieldAudit(campaign,tasks){
  const rows=[];const taskById=new Map(tasks.map(t=>[t.id,t]));for(const c of campaign.train){const id=`revenue-${c.id}`,t=taskById.get(id);need(t,'missing diagnosis task');const expected=expectedRevenueDecision(c.observed).expected;let actual=null,format='missing';const f=join(t.cwd,'result.json')
    try{const st=lstatSync(f);if(st.isFile()&&!st.isSymbolicLink()&&st.size<=16384){const v=load(f);if(v&&typeof v==='object'&&!Array.isArray(v)){actual=v;format='object'}else format='non-object'}else format='invalid-file'}catch(e){if(e.code!=='ENOENT')format='invalid-json-or-file'}
    const fields=Object.fromEntries(Object.keys(expected).map(k=>[k,actual!==null&&Object.hasOwn(actual,k)&&actual[k]===expected[k]]));const noExtra=actual!==null&&Object.keys(actual).length===Object.keys(expected).length&&Object.keys(actual).every(k=>Object.hasOwn(expected,k));rows.push({taskId:id,regime:c.regime,format,fields,exactMatch:noExtra&&Object.values(fields).every(Boolean)})
  }
  const fields={};for(const k of ['decision','version','changePct','evidenceId']){const a=rows.filter(r=>Object.hasOwn(r.fields,k));fields[k]={matched:a.filter(r=>r.fields[k]).length,applicable:a.length}}return {scope:'post-episode field diagnostics only; not input to labels or readiness',resultObjects:rows.filter(r=>r.format==='object').length,exactMatches:rows.filter(r=>r.exactMatch).length,fields,rows}
}
export async function collect({out,endpoint,trainSeed=7101,heldoutSeed=7201,mock=false,manifestPath,behaviorArm,expectedDecode=128,maxSteps=4,timeout=180000,threshold=0.7,ratio=8}){
  need(Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(expectedDecode)&&expectedDecode>=1&&expectedDecode<=512,'invalid collection budgets');need(!mock||!manifestPath&&!behaviorArm,'mock mode cannot claim checkpoint identity')
  const campaign=makeCampaign(trainSeed,heldoutSeed),splitAudit=validateCampaign(campaign),campaignHash=digest(campaign);endpoint=localEndpoint(endpoint);const policy=await identity(endpoint,{mock,manifestPath,behaviorArm,expectedDecode});out=resolve(out);mkdirSync(out,{mode:0o700});write(join(out,'frozen-campaign.json'),campaign)
  // Only train workspaces exist. Heldout case payloads are stored solely in the
  // frozen campaign, outside the agent workspaces and excluded from the runner.
  const dir=join(out,'train'),pack=makeRevenuePack(dir,{campaignCases:campaign.train.map(x=>[x.id,x.observed,x.prompt,x.split])});const planHash=digest(pack.plan),model=`collection-${policy.state_sha256}`
  const env={...process.env,HOME:join(dir,'home'),USERPROFILE:join(dir,'home'),DSH_HOME:join(dir,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:'openai',HINDSIGHT_EVAL_LLM_BASE_URL:endpoint,HINDSIGHT_EVAL_LLM_MODEL:model,HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_MAX_STEPS:String(maxSteps),HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured}
  const reportPath=join(dir,'report.json');await run([runner,'--tasks',join(dir,'tasks.json'),'--arms','A0','--agent-preset','openai','--no-isolate','--repeats','1','--attempts','1','--timeout',String(timeout),'--report',reportPath],env)
  need(digest(load(join(out,'frozen-campaign.json')))===campaignHash&&digest(load(join(dir,'label-plan.json')))===planHash,'frozen campaign or plan changed');need(digest(await identity(endpoint,{mock,manifestPath,behaviorArm,expectedDecode}))===digest(policy),'behavior identity changed during collection')
  const report=load(reportPath),expected=new Set(campaign.train.map(x=>`revenue-${x.id}`)),seen=new Set(),caps=readdirSync(pack.captured,{withFileTypes:true}).filter(f=>f.isFile()&&f.name.endsWith('.trajectory.jsonl')).map(f=>{const c=parseTrajectory(readFileSync(join(pack.captured,f.name),'utf8'));need(f.name===`${c.header.sessionId}.trajectory.jsonl`&&c.header.provider==='openai'&&c.decisions.length<=maxSteps&&c.decisions.every(d=>d.request.model===model&&d.request.temperature===0),'capture policy/budget mismatch');return c})
  for(const r of report.rows){need(expected.has(r.taskId)&&!seen.has(r.taskId)&&r.arm==='A0'&&r.repeat===0&&r.attempt===1,'unexpected collected episode');seen.add(r.taskId)}need(seen.size===expected.size,'missing campaign task')
  const filtered=filterVerified({report,captures:caps,plan:pack.plan});const {examples,...compiled}=compileTrajectories({report,captures:caps,labels:filtered.labels,threshold,ratio});const decisions=examples.map(x=>[x.stateHash,x.actionHash]);need(new Set(decisions.map(x=>x.join(':'))).size===examples.length&&examples.length===filtered.audit.counts.uniqueAccepted,'dedup/export mismatch')
  const capMap=new Map(caps.map(c=>[c.header.sessionId,c])),rows=report.rows.map(r=>{const cap=capMap.get(r.sessionId);return {taskId:r.taskId,regime:campaign.train.find(x=>`revenue-${x.id}`===r.taskId).regime,...scoreEpisode(r,cap,pack.plan.tasks[r.taskId].config),usage:r.usage??null,durationMs:r.durationMs??null,failureSignature:r.failureSignature??null}})
  const stageUnique=compiled.cohorts?Object.values(compiled.cohorts).flatMap(c=>c.trainingByStage):[];const reasons=[]
  if(mock)reasons.push('scripted-control-not-model-data');if(rows.some(r=>r.infrastructureFailure)||filtered.audit.scope.orphanCaptures||filtered.audit.scope.hintedEpisodes||filtered.audit.scope.incompleteEpisodes)reasons.push('incomplete-or-untrusted-episode')
  if(!examples.some(e=>e.uniformDraws!==e.bottleneckDraws))reasons.push('no-distinct-cdup-draw-schedule')
  if(['definition','calculation'].some(s=>examples.filter(e=>e.stage===s).length<2))reasons.push('insufficient-unique-correct-stage-targets')
  if(stageUnique.some(s=>s.eligible===0))reasons.push('stage-has-no-verified-target')
  const readiness={ready:reasons.length===0,reasons,scope:'minimal engineering gate only; not proof of efficacy or sample size adequacy'}
  write(join(out,'labels.json'),filtered.labels);write(join(out,'execution-receipts.json'),filtered.execution)
  // A verified candidate pool is preserved even when it is too weak for a
  // meaningful comparison. Only an eligible real-data pool is emitted with
  // training purpose; mocks cannot be promoted by the tokenizer.
  const exportDir=join(out,'candidate-export');mkdirSync(exportDir,{mode:0o700});writeFileSync(join(exportDir,'decisions.jsonl'),examples.map(x=>JSON.stringify(x)).join('\n')+(examples.length?'\n':''),{mode:0o600,flag:'wx'});write(join(exportDir,'manifest.json'),{...compiled,examplesHash:digest(examples),purpose:readiness.ready?'training':'evaluation-only',campaignHash,behaviorPolicy:policy,comparisonReadiness:readiness})
  const summary={schema:'dsh-hindsight-tuner/on-policy-collection@1',scope:mock?'actual CLI with scripted control, not model data':'fixed actual manifest-bound greedy behavior policy; synthetic revenue regimes; no training performed',campaignHash,planHash,splitAudit,policy,maxSteps,expectedDecode,episodes:{total:rows.length,checkerPassed:rows.filter(r=>r.checkerPassed).length,strictPassed:rows.filter(r=>r.success).length,failed:rows.filter(r=>!r.success).length,infrastructureFailures:rows.filter(r=>r.infrastructureFailure).length,verifiedReads:rows.filter(r=>r.readVerified).length,verifiedWrites:rows.filter(r=>r.writeVerified).length,toolCalls:rows.reduce((n,r)=>n+(r.toolCalls??0),0)},rows,labelAudit:filtered.audit,cohorts:compiled.cohorts,families:compiled.families,eligibleDecisions:compiled.eligibleDecisions,uniqueDecisionPairs:compiled.uniqueDecisionPairs,decisionBudget:compiled.decisionBudget,readiness,holdoutExecuted:false,fieldAudit:resultFieldAudit(campaign,pack.tasks),exportPurpose:readiness.ready?'training':'evaluation-only'};write(join(out,'collection-summary.json'),summary);return summary
}
export function frozenHoldout(campaignPath,expectedHash){
  need(/^[a-f0-9]{64}$/.test(expectedHash??''),'explicit frozen campaign hash required');const c=load(campaignPath);validateCampaign(c);need(digest(c)===expectedHash,'frozen campaign hash mismatch');return {seed:c.heldoutSeed,heldoutCases:c.heldout.map(x=>[x.id,x.observed,x.prompt,x.split]),frozenCampaignHash:expectedHash,trainTaskIds:c.train.map(x=>`revenue-${x.id}`)}
}
export function verifyFrozenTrainingDataset(frozen,manifestPath,datasetPath){
  need(manifestPath&&datasetPath,'frozen holdout requires identity-bound trained arms');const tf=join(datasetPath,'token-manifest.json'),jf=join(datasetPath,'tokenized.jsonl'),t=load(tf),m=load(manifestPath)
  need(statSync(jf).size<=128*1024*1024&&m.schema==='dsh-hindsight-tuner/sft-trainer@1'&&m.manifest_sha256===fileHash(tf)&&m.data_sha256===fileHash(jf)&&t.files_sha256?.['tokenized.jsonl']===m.data_sha256&&t.source?.campaignHash===frozen.frozenCampaignHash&&t.source.purpose==='training'&&t.source.campaignComparisonReady===true,'training dataset not bound to ready frozen campaign')
  const rows=readFileSync(jf,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),ids=new Set(frozen.trainTaskIds);need(rows.length&&rows.every(r=>ids.has(r.taskId)),'training task outside frozen collection split')
}
export async function evaluateFrozen({campaignPath,campaignHash,out,endpoints,manifestPath,datasetPath,maxSteps=4,timeout=180000}){
  const frozen=frozenHoldout(campaignPath,campaignHash);verifyFrozenTrainingDataset(frozen,manifestPath,datasetPath);return evaluate({out,endpoints,manifestPath,datasetPath,maxSteps,timeout,...frozen})
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const args=process.argv.slice(2),o={};need(args.length%2===0,'expected option pairs');for(let i=0;i<args.length;i+=2){const k=args[i].slice(2);need(args[i].startsWith('--')&&['out','endpoint','train-seed','heldout-seed','mock','training-manifest','behavior-arm','max-new-tokens','max-steps','timeout','frozen-campaign','campaign-hash','baseline','uniform','cdup','training-dataset'].includes(k)&&!Object.hasOwn(o,k),'invalid/duplicate argument');o[k]=args[i+1]}if(o['frozen-campaign']){need(o.out&&o['campaign-hash']&&o.baseline&&o.uniform&&o.cdup&&o['training-manifest']&&o['training-dataset']&&!o.mock&&!o.endpoint,'required frozen campaign/hash, three endpoints, training manifest/dataset and out');const s=await evaluateFrozen({campaignPath:o['frozen-campaign'],campaignHash:o['campaign-hash'],out:o.out,endpoints:o,manifestPath:o['training-manifest'],datasetPath:o['training-dataset'],maxSteps:Number(o['max-steps']??4),timeout:Number(o.timeout??180000)});console.log(JSON.stringify({arms:s.arms,paired:s.paired},null,2))}else{need(o.out&&o.endpoint&&(!o.mock||o.mock==='true'),'required --out --endpoint; mock explicitly true');const s=await collect({out:o.out,endpoint:o.endpoint,trainSeed:Number(o['train-seed']??7101),heldoutSeed:Number(o['heldout-seed']??7201),mock:o.mock==='true',manifestPath:o['training-manifest'],behaviorArm:o['behavior-arm'],expectedDecode:Number(o['max-new-tokens']??128),maxSteps:Number(o['max-steps']??4),timeout:Number(o.timeout??180000)});console.log(JSON.stringify({episodes:s.episodes,labelAudit:s.labelAudit.counts,readiness:s.readiness,exportPurpose:s.exportPurpose},null,2))}}catch(e){console.error('trajectory-collect:',e.message);process.exitCode=1}}
