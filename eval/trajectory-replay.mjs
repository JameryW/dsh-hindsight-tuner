#!/usr/bin/env node
/** V9: fixture-oracle counterfactual targets at exact recorded behavior states.
 * Only first post-registry-read calculation states are eligible. No future
 * turns, heldout materialization, model generation, or inferred execution. */
import {createServer} from 'node:http'
import {mkdirSync,readFileSync,writeFileSync,readdirSync,realpathSync} from 'node:fs'
import {join,resolve,relative,isAbsolute,sep,dirname,basename} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createRunner} from './ab.mjs'
import {buildRow} from './harness.mjs'
import {digest,stateDigest,validAction,parseTrajectory,compileTrajectories,recordedExecution} from './trajectory.mjs'
import {expectedRevenueDecision,verifyRevenueFixtureTurn} from './trajectory-revenue-fixture.mjs'
import {makeRevenuePack,checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {executionReceipt} from './trajectory-collect.mjs'
import {readCleanFinalizedCollection} from './trajectory-collect-durable.mjs'
const need=(ok,m)=>{if(!ok)throw Error(m)}
const write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
const runner=fileURLToPath(new URL('./agents/openai-compatible.mjs',import.meta.url))

/** Only current visible request is used to construct the candidate. The
 * pinned verifier checks the registry receipt, system, prompt and tool schema. */
export function calculationCandidate(d,config){
  if(d?.step!==2||d.request.messages.length!==4||d.stateHash!==stateDigest('openai',d.request))return null
  const m=d.request.messages.at(-1)
  if(m?.role!=='tool'||typeof m.content!=='string'||digest(m.content)!==config.registryHash)return null
  let observed;try{observed=JSON.parse(m.content)}catch{return null}
  const {stage,expected}=expectedRevenueDecision(observed)
  if(stage!=='calculation'||!expected)return null
  const action={role:'assistant',content:null,tool_calls:[{id:'call-replay-calculation',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'result.json',content:JSON.stringify(expected)})}}]}
  if(m.tool_call_id===action.tool_calls[0].id||!validAction('openai',d.request,action))return null
  const verdict=verifyRevenueFixtureTurn({provider:'openai',decision:{...d,action},config})
  return verdict.verdict==='pass'&&verdict.stage==='calculation'?{action,verdict}:null
}
/** Verify an isolated, executed replay; no success from checker alone. */
export function replayLabel({original,row,cap,config,action,verdict}){
  const d=cap?.decisions[1],first=cap?.decisions[0],event=d&&recordedExecution(cap,d),read=first&&recordedExecution(cap,first)
  if(!row.passed||row.sessionId!==cap?.header.sessionId||cap.header.provider!=='openai'||cap.header.hinted||cap.header.sessionId===original.sessionId||
    cap.reason!=='step-limit'||cap.decisions.length!==2||!d||d.stateHash!==original.stateHash||digest(d.request)!==digest(original.request)||d.actionHash!==digest(action)||
    !read||digest(read.result.content)!==config.registryHash||executionReceipt(cap,first,config)?.receiptHash!==digest(read.result)||!event||event.result.content!=='Wrote result.json')return null
  const verified=verifyRevenueFixtureTurn({provider:'openai',decision:d,config})
  if(verified.verdict!=='pass'||verified.stage!=='calculation'||digest(verified)!==digest(verdict))return null
  return {sessionId:original.sessionId,step:original.step,stateHash:original.stateHash,stage:'calculation',decision:'accept',source:'replayed',reason:'fixture-oracle-executed-matched-state',action,
    receipt:{verdict:'pass',observability:'verified',verifierId:'fixture-revenue-matched-replay-v9',receiptId:`replay:${original.sessionId}:${original.step}`,sessionId:original.sessionId,step:original.step,stateHash:original.stateHash,actionHash:d.actionHash,snapshotId:verified.snapshotId,
      replaySessionId:d.sessionId,replayStep:d.step,replaySnapshotId:verified.snapshotId,replayExecutionHash:event.eventHash,evidence:verified.evidenceIndices.map(i=>({messageIndex:i,hash:digest(original.request.messages[i])}))}}
}
async function runMatched({dir,c,source,candidate,config}){
  const pack=makeRevenuePack(dir,{campaignCases:[[c.id,c.observed,c.prompt,'train']]})
  const first=source.decisions[0],target=source.decisions[1],task=pack.tasks[0]
  need(digest(pack.plan.tasks[task.id].config)===digest(config),'fresh replay fixture config mismatch')
  let cursor=0,mismatch=false
  const server=createServer(async(req,res)=>{
    try{
      let raw='';for await(const b of req){raw+=b;need(raw.length<1048576,'oversize replay request')}
      const q=JSON.parse(raw),d=source.decisions[cursor]
      need(req.method==='POST'&&req.url.endsWith('/chat/completions')&&cursor<2&&stateDigest('openai',q)===d.stateHash&&digest(q)===digest(d.request),'exact replay request mismatch')
      const action=cursor++===0?first.action:candidate.action
      res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:action}]}))
    }catch{mismatch=true;res.statusCode=409;res.end('replay request rejected')}
  })
  try{
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
    const endpoint=`http://127.0.0.1:${server.address().port}`,arm={name:'A0',env:{HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_RETAIN_SESSIONS:'false'}}
    const normalized={...task,check:{command:task.check[0],args:task.check.slice(1)},env:{HOME:join(dir,'home'),USERPROFILE:join(dir,'home'),DSH_HOME:join(dir,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'true'}}
    const run=createRunner({agent:[process.execPath,runner,'--provider','openai','--api-base',endpoint,'--model',target.request.model,'--max-steps','2','--no-shell'],timeoutMs:10000})
    const outcome=await run({task:normalized,arm,attempt:1}),row=buildRow({task:normalized,arm,repeat:1,attempt:1,outcome})
    write(join(dir,'replay-row.json'),row)
    need(!mismatch&&cursor===2&&row.passed&&row.sessionId&&checkRevenueFixture(task.cwd,config.registryHash),'replay execution/check failed')
    const files=readdirSync(pack.captured);need(files.length===1&&files[0]===`${row.sessionId}.trajectory.jsonl`,'replay capture mismatch')
    const cap=parseTrajectory(readFileSync(join(pack.captured,files[0]),'utf8'))
    const label=replayLabel({original:target,row,cap,config,...candidate})
    need(label,'unconfirmed replay execution')
    return {row,cap,label}
  }finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
}
export async function replayCollection({source,out,journalHash}){
  const root=realpathSync(source),requested=resolve(out),dest=join(realpathSync(dirname(requested)),basename(requested)),rel=relative(root,dest)
  need(rel==='..'||rel.startsWith(`..${sep}`)||isAbsolute(rel),'output must be outside source journal')
  const src=readCleanFinalizedCollection(root,journalHash),{campaign,spec,filtered,plan}=src
  mkdirSync(dest,{mode:0o700})
  const labels=structuredClone(filtered.labels),rows=[...src.report.rows],captures=[...src.captures],replayOnlySessions=[],replayAudit=[]
  const bySession=new Map(captures.map(c=>[c.header.sessionId,c])),byLabel=new Map(labels.decisions.map(l=>[`${l.sessionId}:${l.step}`,l]))
  let reached=0,alreadyCorrect=0,noCandidate=0
  for(const row of src.report.rows){
    const cap=bySession.get(row.sessionId),config=plan.tasks[row.taskId].config,c=campaign.train.find(x=>`revenue-${x.id}`===row.taskId),d=cap.decisions[1]
    // First read must have been a valid in-state action. The immediate next
    // request is already part of source evidence, not the replay's oracle.
    if(!d||!validAction('openai',cap.decisions[0].request,cap.decisions[0].action)||verifyRevenueFixtureTurn({provider:'openai',decision:cap.decisions[0],config}).reason!=='verified-read-registry'){noCandidate++;continue}
    const candidate=calculationCandidate(d,config);if(!candidate){noCandidate++;continue}reached++
    const l=byLabel.get(`${d.sessionId}:${d.step}`);need(l&&l.stage==='calculation','source stage mismatch')
    if(l.decision==='accept'){alreadyCorrect++;continue}
    const result=await runMatched({dir:join(dest,`replay-${c.id}`),c,source:cap,candidate,config})
    rows.push(result.row);captures.push(result.cap);replayOnlySessions.push(result.row.sessionId)
    Object.assign(l,result.label)
    replayAudit.push({taskId:row.taskId,sourceSessionId:d.sessionId,sourceStep:d.step,stateHash:d.stateHash,actionHash:digest(candidate.action),replaySessionId:result.row.sessionId,replayExecutionHash:result.label.receipt.replayExecutionHash,sourceEpisodePassed:row.passed})
  }
  const report={rows},compiled=compileTrajectories({report,captures,labels,replayOnlySessions,threshold:spec.threshold,ratio:spec.ratio})
  const {examples,...manifest}=compiled
  const base=compileTrajectories({report:src.report,captures:src.captures,labels:filtered.labels,threshold:spec.threshold,ratio:spec.ratio})
  need(digest(base.families)===digest(compiled.families)&&compiled.scope.completeTrainEpisodes===base.scope.completeTrainEpisodes,'replay contaminated behavior reach')
  need(examples.length===base.examples.length+replayAudit.length&&examples.length===compiled.uniqueDecisionPairs,'replay compiler or dedup mismatch')
  const exportDir=join(dest,'candidate-export');mkdirSync(exportDir,{mode:0o700})
  // Mixed oracle/behavior is deliberately eval-only until a new explicit
  // experimental protocol controls source mixture and exact token budgets.
  const readiness={ready:false,reasons:['mixed-fixture-oracle-replay-not-on-policy'],scope:'candidate audit only; no optimizer updates'}
  writeFileSync(join(exportDir,'decisions.jsonl'),examples.map(x=>JSON.stringify(x)).join('\n')+'\n',{mode:0o600,flag:'wx'})
  write(join(exportDir,'manifest.json'),{...manifest,examplesHash:digest(examples),purpose:'evaluation-only',campaignHash:spec.campaignHash,behaviorPolicy:spec.policy,comparisonReadiness:readiness,sourceJournalHash:journalHash,replayOnlySessions})
  write(join(dest,'report.json'),report);write(join(dest,'labels.json'),labels);write(join(dest,'replay-audit.json'),replayAudit)
  const stageCounts=e=>Object.fromEntries(['definition','calculation'].map(s=>[s,e.filter(x=>x.stage===s).length]))
  const summary={schema:'dsh-hindsight-tuner/matched-replay@1',scope:'actual matched-state tool execution; target from deterministic fixture oracle, not behavior model',sourceJournalHash:journalHash,sourcePolicy:spec.policy,sourceEpisodes:src.report.rows.length,sourceStrictPassed:src.summary.episodes.strictPassed,
    reachedFirstCalculation:reached,alreadyCorrect,noCandidate,replays:replayAudit.length,sourceUnique:stageCounts(base.examples),mixedUnique:stageCounts(examples),replaySourceCount:examples.filter(x=>x.source==='replayed').length,
    sourceReach:base.families,mixedReach:compiled.families,cohorts:compiled.cohorts,decisionBudget:compiled.decisionBudget,readiness,holdoutExecuted:false}
  write(join(dest,'summary.json'),summary);return summary
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{const a=process.argv.slice(2);need(a.length===6,'required --source DIR --journal-hash SHA --out NEW_DIR');const o={};for(let i=0;i<a.length;i+=2){need(['--source','--journal-hash','--out'].includes(a[i])&&!Object.hasOwn(o,a[i]),'invalid replay arguments');o[a[i]]=a[i+1]}console.log(JSON.stringify(await replayCollection({source:o['--source'],out:o['--out'],journalHash:o['--journal-hash']}),null,2))}
  catch(e){console.error('trajectory-replay:',e.message);process.exitCode=1}
}
