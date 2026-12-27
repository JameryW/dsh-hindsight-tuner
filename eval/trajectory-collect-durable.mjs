#!/usr/bin/env node
/** V8 resumable V7 collection. A0, one task/AB invocation, fresh attempt
 * workspace, atomic authoritative row from evaluator onRow. Never salvage
 * a capture without a row, and never retry a completed semantic failure. */
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {hostname} from 'node:os'
import {mkdirSync,readFileSync,writeFileSync,readdirSync,existsSync,lstatSync,renameSync,unlinkSync} from 'node:fs'
import {resolve,join,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest,compileTrajectories,CAPTURE_SCHEMA,EXECUTION_CAPTURE_SCHEMA} from './trajectory.mjs'
import {makeRevenuePack,checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {makeCampaign,validateCampaign,filterVerified,identity,resultFieldAudit} from './trajectory-collect.mjs'
import {localEndpoint,scoreEpisode} from './trajectory-rollout.mjs'
import {atomicJson,fileSha,syncDir,openRow} from './trajectory-row-journal.mjs'
const need=(b,m)=>{if(!b)throw Error(m)}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const script=fileURLToPath(new URL('./ab.mjs',import.meta.url))
const codeDir=dirname(script),RUN_SCHEMA='dsh-hindsight-tuner/durable-collection@1'
const files=['ab.mjs','harness.mjs','agents/openai-compatible.mjs','trajectory.mjs','trajectory-label.mjs','trajectory-revenue-fixture.mjs','trajectory-revenue-pack.mjs','trajectory-collect.mjs','trajectory-rollout.mjs','trajectory-row-journal.mjs','trajectory-collect-durable.mjs']
const fsHashes=()=>Object.fromEntries(files.map(f=>[f,fileSha(join(codeDir,f))]))
const rowContextPath=p=>join(p,'row-context.json')
const rowCommitPath=p=>join(p,'row-commit.json')
const attemptName=i=>`attempt-${String(i).padStart(3,'0')}`
function exactDirectory(p){const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe journal directory')}
function processAlive(pid){try{process.kill(pid,0);return true}catch(e){if(e.code==='ESRCH')return false;return true}}
function lock(out,recover){const p=join(out,'writer-lock.json'),mine={pid:process.pid,host:hostname(),nonce:randomUUID()}
  if(existsSync(p)){
    const prev=load(p);need(recover,'writer lock exists; explicit stale-lock recovery required');need(typeof prev.host==='string'&&Number.isInteger(prev.pid)&&typeof prev.nonce==='string','malformed writer lock');need(prev.host!==mine.host||!processAlive(prev.pid),'existing local writer is still live')
    // Explicit recovery also asserts no orphan worker remains on the old host.
    need(digest(load(p))===digest(prev),'writer lock changed');renameSync(p,join(out,`recovered-lock-${randomUUID()}.json`));syncDir(out)
  }
  atomicJson(p,mine);return ()=>{need(digest(load(p))===digest(mine),'writer lock ownership changed');unlinkSync(p);syncDir(out)}
}
function spawnEval(args,env){return new Promise((ok,fail)=>{const p=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',b=>{err=(err+b).slice(-3000)});p.once('error',fail);p.once('close',(code,signal)=>ok({code,signal,errorTail:err}))})}
function expectedCtx(dir,runHash,c,ordinal,model,maxSteps,timeoutMs){const pack=join(dir,'pack'),plan=load(join(pack,'label-plan.json')),t=load(join(pack,'tasks.json')).tasks,taskId=`revenue-${c.id}`;need(t.length===1&&t[0].id===taskId&&t[0].prompt===c.prompt&&plan.tasks[taskId].config.promptHash===digest(c.prompt)&&plan.tasks[taskId].config.snapshotId===c.observed.snapshotId&&plan.tasks[taskId].config.registryHash===digest(JSON.stringify(c.observed,null,2)+'\n'),'attempt plan does not match frozen fixture');return {schema:'dsh-hindsight-tuner/episode-row-context@1',runHash,taskId:`revenue-${c.id}`,ordinal,model,maxSteps,timeoutMs,planHash:digest(plan),tasksFileSha:fileSha(join(pack,'tasks.json')),planFileSha:fileSha(join(pack,'label-plan.json')),registryHash:digest(JSON.stringify(c.observed,null,2)+'\n')}}
function contextMatches(p,spec,runHash,c,i){const ctx=load(rowContextPath(p));need(digest(ctx)===digest(expectedCtx(p,runHash,c,i,spec.model,spec.maxSteps,spec.timeout)),'attempt context does not bind campaign/ordinal');return ctx}
function classify(dir,spec,runHash,c,i){
  const taskId=`revenue-${c.id}`,cliPath=join(dir,'cli-outcome.json'),rejectedPath=join(dir,'policy-rejected.json'),cli=existsSync(cliPath)?load(cliPath):null,binding={schema:'dsh-hindsight-tuner/episode-disposition@1',runHash,taskId,ordinal:i,cliOutcomeHash:cli?digest(cli):null,policyRejectedHash:existsSync(rejectedPath)?digest(load(rejectedPath)):null}
  if(!existsSync(rowCommitPath(dir))){if(existsSync(rowContextPath(dir)))contextMatches(dir,spec,runHash,c,i);return {disposition:{...binding,status:'infrastructure',reason:'no-authoritative-row',commitHash:null},opened:null}}
  contextMatches(dir,spec,runHash,c,i);const x=openRow(rowContextPath(dir)),r=x.row,cap=x.captures[0];const base={...binding,commitHash:x.commitHash};let reason=null
  if(binding.policyRejectedHash)reason='post-episode-policy-not-verified'
  else if(cli&&Number.isInteger(cli.code)&&cli.code!==0)reason='evaluator-explicit-error-after-row'
  else if(x.captureErrors.length||x.captures.length!==1||!cap?.ended||cap.header.hinted||cap.header.provider!=='openai'||cap.header.schema!==(spec.captureExecution?EXECUTION_CAPTURE_SCHEMA:CAPTURE_SCHEMA)||cap.header.sessionId!==r.sessionId||cap.decisions.length===0||cap.decisions.length>spec.maxSteps||!cap.decisions.every(d=>d.request.model===spec.model&&d.request.temperature===0))reason='unjoined-or-incomplete-capture'
  else if(!r.passed&&r.failureSignature!=='check-exit-1')reason='runner-or-check-infrastructure-failure'
  else if(x.receipt.artifacts.registryFileSha===null||digest(readFileSync(join(x.workspace,'registry.json'),'utf8'))!==x.context.registryHash)reason='registry-integrity-failure'
  else need(checkRevenueFixture(x.workspace,x.context.registryHash)===r.passed,'sealed checker row disagrees with sealed result')
  if(existsSync(join(x.pack,'report.json'))){let report;try{report=load(join(x.pack,'report.json'))}catch(e){if(!(e instanceof SyntaxError))throw e}if(report)need(report.rows?.length===1&&digest(report.rows[0])===digest(r),'final report disagrees with authoritative row')}
  return {disposition:{...base,status:reason?'infrastructure':'complete',reason:reason??'authoritative-row-and-capture'},opened:x}
}
function checkedDisposition(dir,spec,runHash,c,i){const v=classify(dir,spec,runHash,c,i),p=join(dir,'disposition.json');if(existsSync(p))need(digest(load(p))===digest(v.disposition),'stored attempt disposition changed');else atomicJson(p,v.disposition);return v}
function taskHistory(root,spec,runHash,c){const dir=join(root,'episodes',`revenue-${c.id}`);if(!existsSync(dir))return {dir,attempts:[]};exactDirectory(dir);const entries=readdirSync(dir).sort();need(entries.length<=spec.maxAttempts&&entries.every((x,i)=>x===attemptName(i+1)),'unexpected or noncontiguous attempt directories');const attempts=[]
  for(const [j,name] of entries.entries()){const p=join(dir,name);exactDirectory(p);const v=checkedDisposition(p,spec,runHash,c,j+1);need(!attempts.some(x=>x.disposition.status==='complete'),'attempt appears after terminal semantic row');attempts.push({...v,dir:p})}return {dir,attempts}
}
function progress(root,spec,runHash,campaign){const states=campaign.train.map(c=>({case:c,...taskHistory(root,spec,runHash,c)}));const complete=states.filter(s=>s.attempts.at(-1)?.disposition.status==='complete'),exhausted=states.filter(s=>s.attempts.length===spec.maxAttempts&&s.attempts.at(-1)?.disposition.status!=='complete');const dispositions=states.flatMap(s=>s.attempts.map(v=>v.disposition));return {states,complete,exhausted,dispositions,summary:{planned:states.length,complete:complete.length,exhausted:exhausted.length,pending:states.length-complete.length-exhausted.length,physicalAttempts:dispositions.length,infrastructureAttempts:dispositions.filter(x=>x.status==='infrastructure').length,journalHash:digest(dispositions)}}}
function verifyFinal(root,journalHash){const dir=join(root,'final'),c=load(join(dir,'final-commit.json'));need(c.schema==='dsh-hindsight-tuner/durable-final@1'&&c.journalHash===journalHash,'final journal hash mismatch');const expected=['report.json','labels.json','execution-receipts.json','candidate-export/manifest.json','candidate-export/decisions.jsonl','collection-summary.json'];need(Object.keys(c.files).sort().join()===expected.sort().join(),'unexpected final file set');for(const f of expected)need(fileSha(join(dir,f))===c.files[f],'final artifact hash mismatch');return load(join(dir,'collection-summary.json'))}
function finalize(root,spec,runHash,campaign,progress){
  if(existsSync(join(root,'final')))return verifyFinal(root,progress.summary.journalHash)
  const actualRows=[],caps=[],tasks=[],plan={schema:'dsh-hindsight-tuner/label-plan@1',tasks:{},families:{revenue:['definition','calculation']}},rows=[]
  // The label-plan schema is obtained from the actual one-task packs below;
  // no synthetic row is inserted for an exhausted task.
  for(const s of progress.states){const {case:c,attempts}=s,v=attempts.at(-1),taskId=`revenue-${c.id}`;if(v.disposition.status!=='complete'){rows.push({taskId,regime:c.regime,physicalAttempts:attempts.length,success:false,infrastructureFailure:true,checkerPassed:null,reason:'attempt-budget-exhausted',source:'journal-terminal-not-eval-row'});continue}
    const x=v.opened;actualRows.push(x.row);caps.push(x.captures[0]);tasks.push(x.tasks[0]);plan.schema=x.plan.schema;plan.families=x.plan.families;plan.tasks[taskId]=x.plan.tasks[taskId];rows.push({taskId,regime:c.regime,physicalAttempts:attempts.length,selectedOrdinal:v.disposition.ordinal,...scoreEpisode(x.row,x.captures[0],x.plan.tasks[taskId].config),usage:x.row.usage??null,durationMs:x.row.durationMs??null,failureSignature:x.row.failureSignature??null})
  }
  const report={rows:actualRows};const filtered=filterVerified({report,captures:caps,plan});const {examples,...compiled}=compileTrajectories({report,captures:caps,labels:filtered.labels,threshold:spec.threshold,ratio:spec.ratio});need(examples.length===filtered.audit.counts.uniqueAccepted,'candidate count mismatch');const reasons=[]
  if(spec.policy.mode==='scripted-control')reasons.push('scripted-control-not-model-data');if(progress.summary.infrastructureAttempts)reasons.push('infrastructure-attempts-observed');if(progress.summary.complete!==campaign.train.length)reasons.push('campaign-has-exhausted-unconfirmed-tasks');if(!examples.some(e=>e.uniformDraws!==e.bottleneckDraws))reasons.push('no-distinct-cdup-draw-schedule');if(['definition','calculation'].some(s=>examples.filter(e=>e.stage===s).length<2))reasons.push('insufficient-unique-correct-stage-targets');const readiness={ready:reasons.length===0,reasons,scope:'minimal engineering gate only; retries/infra make comparison eval-only; not statistical adequacy'}
  const stage=join(root,`.final-${randomUUID()}.tmp`);mkdirSync(stage,{mode:0o700});atomicJson(join(stage,'report.json'),report);atomicJson(join(stage,'labels.json'),filtered.labels);atomicJson(join(stage,'execution-receipts.json'),filtered.execution);const ex=join(stage,'candidate-export');mkdirSync(ex,{mode:0o700});writeFileSync(join(ex,'decisions.jsonl'),examples.map(x=>JSON.stringify(x)).join('\n')+(examples.length?'\n':''),{mode:0o600,flag:'wx'});atomicJson(join(ex,'manifest.json'),{...compiled,examplesHash:digest(examples),purpose:readiness.ready?'training':'evaluation-only',campaignHash:spec.campaignHash,behaviorPolicy:spec.policy,comparisonReadiness:readiness})
  const summary={schema:'dsh-hindsight-tuner/durable-collection-summary@1',scope:'actual authoritative completed rows only; exhausted tasks separately accounted; no training',runHash,campaignHash:spec.campaignHash,policy:spec.policy,progress:progress.summary,dispositions:progress.dispositions,episodes:{planned:rows.length,authoritativeRows:actualRows.length,strictPassed:rows.filter(r=>r.success).length,checkerPassed:rows.filter(r=>r.checkerPassed===true).length,infrastructureExhausted:progress.exhausted.length},rows,labelAudit:filtered.audit,cohorts:compiled.cohorts,eligibleDecisions:compiled.eligibleDecisions,decisionBudget:compiled.decisionBudget,readiness,holdoutExecuted:false,fieldAudit:{...resultFieldAudit({...campaign,train:campaign.train.filter(c=>tasks.some(t=>t.id===`revenue-${c.id}`))},tasks),scope:'authoritative complete rows only; unconfirmed workspaces not scored'},exportPurpose:readiness.ready?'training':'evaluation-only'};atomicJson(join(stage,'collection-summary.json'),summary)
  const fileNames=['report.json','labels.json','execution-receipts.json','candidate-export/manifest.json','candidate-export/decisions.jsonl','collection-summary.json'];const hashes=Object.fromEntries(fileNames.map(f=>[f,fileSha(join(stage,f),{sync:true})]));syncDir(ex);atomicJson(join(stage,'final-commit.json'),{schema:'dsh-hindsight-tuner/durable-final@1',journalHash:progress.summary.journalHash,files:hashes});syncDir(stage);renameSync(stage,join(root,'final'));syncDir(root);return verifyFinal(root,progress.summary.journalHash)
}
/** Read-only inspection of a clean finalized journal, including older v1
 * capture runs. Unlike resume, this never launches a policy or rewrites a
 * disposition, and deliberately does not require today's runner code hash.
 * Caller pins the original journal hash; this is local integrity, not signature.
 */
export function readCleanFinalizedCollection(out,expectedJournalHash){
  const root=resolve(out);exactDirectory(root);need(!existsSync(join(root,'writer-lock.json')),'journal writer still active')
  need(/^[a-f0-9]{64}$/.test(expectedJournalHash??''),'explicit journal hash required')
  const spec=load(join(root,'run.json')),campaign=load(join(root,'frozen-campaign.json')),runHash=digest(spec)
  validateCampaign(campaign);need(spec.schema===RUN_SCHEMA&&digest(campaign)===spec.campaignHash,'source run/campaign mismatch')
  const summary=verifyFinal(root,expectedJournalHash);need(summary.runHash===runHash&&summary.campaignHash===spec.campaignHash&&digest(summary.policy)===digest(spec.policy)&&
    summary.progress.journalHash===expectedJournalHash&&summary.progress.complete===campaign.train.length&&
    summary.progress.physicalAttempts===campaign.train.length&&summary.progress.infrastructureAttempts===0,'only clean complete source journals supported')
  const rows=[],captures=[],dispositions=[],plan={schema:'dsh-hindsight-tuner/label-plan@1',tasks:{},families:{revenue:['definition','calculation']}}
  const episodes=join(root,'episodes');exactDirectory(episodes)
  need(digest(readdirSync(episodes).sort())===digest(campaign.train.map(c=>`revenue-${c.id}`).sort()),'unexpected episode directories')
  for(const c of campaign.train){
    const taskDir=join(episodes,`revenue-${c.id}`);exactDirectory(taskDir);need(digest(readdirSync(taskDir))===digest(['attempt-001']),'source has non-single attempt')
    const dir=join(taskDir,'attempt-001');exactDirectory(dir);const v=classify(dir,spec,runHash,c,1)
    need(v.disposition.status==='complete'&&digest(v.disposition)===digest(load(join(dir,'disposition.json'))),'source disposition mismatch')
    const x=v.opened;rows.push(x.row);captures.push(x.captures[0]);dispositions.push(v.disposition);plan.tasks[x.context.taskId]=x.plan.tasks[x.context.taskId]
  }
  const report={rows};need(digest(dispositions)===expectedJournalHash&&digest(report)===digest(load(join(root,'final','report.json'))),'source report/journal mismatch')
  const filtered=filterVerified({report,captures,plan});need(digest(filtered.labels)===digest(load(join(root,'final','labels.json')))&&digest(filtered.execution)===digest(load(join(root,'final','execution-receipts.json'))),'source labels/execution mismatch')
  return {spec,campaign,summary,report,captures,plan,filtered}
}
/** maxNewAttempts is a tranche boundary, not a smaller campaign. Test hooks
 * are trusted library-call fault injection only, never CLI flags. */
export async function collectDurable({out,endpoint,trainSeed=7101,heldoutSeed=7201,mock=false,manifestPath,behaviorArm,expectedDecode=128,maxSteps=4,timeout=180000,maxAttempts=2,maxNewAttempts=12,resume=false,recoverLock=false,captureExecution=false,hooks={}}){
  need(Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(expectedDecode)&&expectedDecode>=1&&expectedDecode<=512&&Number.isInteger(maxAttempts)&&maxAttempts>=1&&maxAttempts<=3&&Number.isInteger(maxNewAttempts)&&maxNewAttempts>=0&&maxNewAttempts<=36,'invalid durable bounds');need(!mock||!manifestPath&&!behaviorArm,'mock cannot claim trained identity');need(!recoverLock||resume,'recover lock requires explicit resume');need(typeof captureExecution==='boolean','invalid capture execution flag')
  const campaign=makeCampaign(trainSeed,heldoutSeed);validateCampaign(campaign);endpoint=localEndpoint(endpoint);const identityOptions={mock,manifestPath,behaviorArm,expectedDecode},policy=await identity(endpoint,identityOptions);const spec={schema:RUN_SCHEMA,campaignHash:digest(campaign),policy,model:`collection-${policy.state_sha256}`,expectedDecode,maxSteps,timeout,maxAttempts,captureExecution,threshold:0.7,ratio:8,implementationHashes:fsHashes()};const runHash=digest(spec);const root=resolve(out)
  if(resume)exactDirectory(root);else mkdirSync(root,{mode:0o700});const release=lock(root,recoverLock)
  try{
    if(resume){need(digest(load(join(root,'run.json')))===runHash&&digest(load(join(root,'frozen-campaign.json')))===spec.campaignHash,'resume run identity, code, plan, policy or budgets mismatch');exactDirectory(join(root,'episodes'))}
    else{atomicJson(join(root,'frozen-campaign.json'),campaign);atomicJson(join(root,'run.json'),spec);mkdirSync(join(root,'episodes'),{mode:0o700});syncDir(root)}
    let launched=0,p=progress(root,spec,runHash,campaign)
    for(const c of campaign.train){while(launched<maxNewAttempts){const h=taskHistory(root,spec,runHash,c);if(h.attempts.at(-1)?.disposition.status==='complete'||h.attempts.length===maxAttempts)break
      need(digest(await identity(endpoint,identityOptions))===digest(policy),'behavior identity changed before episode');if(!existsSync(h.dir)){mkdirSync(h.dir,{mode:0o700});syncDir(dirname(h.dir))}const i=h.attempts.length+1,dir=join(h.dir,attemptName(i));mkdirSync(dir,{mode:0o700});syncDir(h.dir);const pack=makeRevenuePack(join(dir,'pack'),{campaignCases:[[c.id,c.observed,c.prompt,c.split]]});atomicJson(rowContextPath(dir),expectedCtx(dir,runHash,c,i,spec.model,maxSteps,spec.timeout));await hooks.afterPrepared?.({dir,taskId:`revenue-${c.id}`,ordinal:i})
      const env={...process.env,HOME:join(dir,'home'),USERPROFILE:join(dir,'home'),DSH_HOME:join(dir,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:'openai',HINDSIGHT_EVAL_LLM_BASE_URL:endpoint,HINDSIGHT_EVAL_LLM_MODEL:spec.model,HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_MAX_STEPS:String(maxSteps),HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:String(spec.captureExecution)}
      const child=await spawnEval([script,'--tasks',join(dir,'pack','tasks.json'),'--arms','A0','--agent-preset','openai','--no-isolate','--no-rubric','--repeats','1','--attempts','1','--timeout',String(timeout),'--report',join(dir,'pack','report.json'),'--durable-row-context',rowContextPath(dir)],env);launched++
      // A nonzero CLI exit after onRow does not erase the authoritative row.
      // Do not infer a row from a successful result file or CLI exit alone.
      atomicJson(join(dir,'cli-outcome.json'),{code:child.code,signal:child.signal??null});await hooks.afterRow?.({dir,taskId:`revenue-${c.id}`,ordinal:i});try{need(digest(await identity(endpoint,identityOptions))===digest(policy),'behavior identity changed after episode')}catch(e){atomicJson(join(dir,'policy-rejected.json'),{reason:'post-episode-policy-not-verified'});checkedDisposition(dir,spec,runHash,c,i);throw e}checkedDisposition(dir,spec,runHash,c,i)
    }}p=progress(root,spec,runHash,campaign);return p.summary.pending?{status:'incomplete',runHash,campaignHash:spec.campaignHash,...p.summary,holdoutExecuted:false,trainingExported:false}:{status:'complete',...finalize(root,spec,runHash,campaign,p)}
  }finally{release()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const args=process.argv.slice(2),o={};need(args.length%2===0,'expected option pairs');for(let i=0;i<args.length;i+=2){const k=args[i].slice(2);need(args[i].startsWith('--')&&['out','endpoint','train-seed','heldout-seed','mock','training-manifest','behavior-arm','max-new-tokens','max-steps','timeout','max-attempts','max-new-attempts','resume','recover-lock','record-execution'].includes(k)&&!Object.hasOwn(o,k),'invalid/duplicate argument');o[k]=args[i+1]}need(o.out&&o.endpoint,'required --out --endpoint');for(const b of ['mock','resume','recover-lock','record-execution'])need(o[b]===undefined||['true','false'].includes(o[b]),'invalid boolean');const s=await collectDurable({out:o.out,endpoint:o.endpoint,trainSeed:Number(o['train-seed']??7101),heldoutSeed:Number(o['heldout-seed']??7201),mock:o.mock==='true',manifestPath:o['training-manifest'],behaviorArm:o['behavior-arm'],expectedDecode:Number(o['max-new-tokens']??128),maxSteps:Number(o['max-steps']??4),timeout:Number(o.timeout??180000),maxAttempts:Number(o['max-attempts']??2),maxNewAttempts:Number(o['max-new-attempts']??12),resume:o.resume==='true',recoverLock:o['recover-lock']==='true',captureExecution:o['record-execution']==='true'});console.log(JSON.stringify(s.status==='incomplete'?s:{status:s.status,progress:s.progress,episodes:s.episodes,readiness:s.readiness},null,2))}catch(e){console.error('trajectory-durable:',e.message);process.exitCode=1}}
