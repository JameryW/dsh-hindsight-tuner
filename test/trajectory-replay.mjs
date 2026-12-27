import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,writeFileSync,rmSync,mkdirSync,symlinkSync,realpathSync,cpSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {collectDurable,readCleanFinalizedCollection} from '../eval/trajectory-collect-durable.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {calculationCandidate,replayLabel} from '../eval/trajectory-replay.mjs'
import {parseTrajectory,digest,compileTrajectories,recordedExecution,CAPTURE_SCHEMA} from '../eval/trajectory.mjs'
import {fileSha,openRow} from '../eval/trajectory-row-journal.mjs'
const root=mkdtempSync(join(tmpdir(),'v9-replay-')),physical=join(root,'physical'),alias=join(root,'alias')
mkdirSync(physical);symlinkSync(physical,alias,process.platform==='win32'?'junction':'dir')
const source=join(alias,'source'),out=join(root,'replay'),load=p=>JSON.parse(readFileSync(p,'utf8'))
let calls=0
const server=createServer(async(req,res)=>{
  let raw='';for await(const b of req)raw+=b;calls++;const q=JSON.parse(raw),last=q.messages.at(-1);let f=null
  if(last.role==='user')f={name:'read_file',arguments:{path:'registry.json'}}
  else if(last.role==='tool'&&last.content.startsWith('{')){const registry=JSON.parse(last.content),{expected}=expectedRevenueDecision(registry);if(registry.published&&registry.version.endsWith('-2'))f={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}}}
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:f?{content:null,tool_calls:[{id:`call-${q.messages.length}`,type:'function',function:{name:f.name,arguments:JSON.stringify(f.arguments)}}]}:{content:'done',tool_calls:[]}}]}))
})
let n=0
function ok(name,fn){fn();n++;console.log('ok '+name)}
try{
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const s=await collectDurable({out:source,endpoint:`http://127.0.0.1:${server.address().port}`,mock:true,maxAttempts:1,timeout:10000})
  const journalHash=s.progress.journalHash,sourceHash=fileSha(join(source,'final','final-commit.json')),reqs=calls
  const cli=fileURLToPath(new URL('../eval/trajectory-replay.mjs',import.meta.url))
  await new Promise((ok,fail)=>{const p=spawn(process.execPath,[cli,'--source',source,'--journal-hash',journalHash,'--out',out],{stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',b=>err+=b);p.once('error',fail);p.once('close',code=>code===0?ok():fail(Error(err)))})
  const summary=load(join(out,'summary.json')),src=readCleanFinalizedCollection(source,journalHash),labels=load(join(out,'labels.json')),report=load(join(out,'report.json')),audit=load(join(out,'replay-audit.json'))
  const replayCaps=audit.map(a=>{const dir=join(out,`replay-${a.taskId.slice(8)}`,'captures');return parseTrajectory(readFileSync(join(dir,`${a.replaySessionId}.trajectory.jsonl`),'utf8'))})
  const replayOnlySessions=audit.map(a=>a.replaySessionId),caps=[...src.captures,...replayCaps],first=audit[0],original=src.captures.find(c=>c.header.sessionId===first.sourceSessionId).decisions[1],cap=replayCaps[0],row=report.rows.find(r=>r.sessionId===cap.header.sessionId),config=src.plan.tasks[first.taskId].config,candidate=calculationCandidate(original,config)
  const args={original,row,cap,config,...candidate}
  ok('actual CLI: 10 fresh matched replay writes, original 12 behavior rows unchanged',()=>{
    assert.equal(summary.replays,10);assert.equal(summary.sourceStrictPassed,1);assert.equal(summary.sourceEpisodes,12);assert.equal(summary.mixedUnique.calculation,11);assert.equal(summary.sourceUnique.calculation,1);assert.deepEqual(summary.sourceReach,summary.mixedReach);assert.equal(summary.sourceReach.revenue.episodes,12);assert.equal(summary.holdoutExecuted,false);assert.equal(summary.readiness.ready,false);assert.equal(fileSha(join(source,'final','final-commit.json')),sourceHash);assert.equal(calls,reqs)
  })
  ok('last-step runner receipt verifies actual write without a third model request',()=>{
    assert.equal(cap.reason,'step-limit');assert.equal(cap.decisions.length,2);assert.equal(cap.decisions[2],undefined);assert.equal(recordedExecution(cap,cap.decisions[1]).result.content,'Wrote result.json');assert.ok(replayLabel(args));assert.equal(row.passed,true)
  })
  ok('legacy captures parse unchanged and cannot supply runner-owned receipt',()=>{
    const old=src.captures[0];assert.equal(old.header.schema,CAPTURE_SCHEMA);assert.equal(old.executions,undefined);assert.equal(recordedExecution(old,old.decisions[0]),null);assert.equal(replayLabel({...args,cap:{...cap,header:{...cap.header,schema:CAPTURE_SCHEMA}}}),null)
  })
  ok('unseen, pending, stale or altered registry never yields calculation candidate',()=>{
    assert.equal(calculationCandidate(src.captures[0].decisions[0],config),null)
    const pending=src.captures[0].decisions[1],pendingCfg=src.plan.tasks[src.report.rows[0].taskId].config;assert.equal(calculationCandidate(pending,pendingCfg),null)
    assert.equal(calculationCandidate(original,{...config,registryHash:'0'.repeat(64)}),null)
    const d=structuredClone(original);d.request.messages[3].content='{}';assert.equal(calculationCandidate(d,config),null)
  })
  ok('missing event, wrong ack with fresh hash, wrong call ID and unsuccessful checker reject',()=>{
    const missing={...cap,executions:cap.executions.slice(0,1)};assert.equal(replayLabel({...args,cap:missing}),null)
    for(const change of [e=>e.result.content='Tool write_file error: ENOSPC',e=>e.result.tool_call_id='wrong']){
      const bad=structuredClone(cap),event=bad.executions[1];change(event);const {eventHash,...body}=event;event.eventHash=digest(body);assert.equal(replayLabel({...args,cap:bad}),null)
    }
    assert.equal(replayLabel({...args,row:{...row,passed:false}}),null)
    assert.equal(replayLabel({...args,row:{...row,sessionId:'eval-other'}}),null)
    assert.equal(replayLabel({...args,original:{...original,stateHash:'0'.repeat(64)}}),null)
    assert.equal(replayLabel({...args,config:{...config,snapshotId:'wrong'}}),null)
  })
  ok('event hash and order are checked on parsing, not just label production',()=>{
    const path=join(out,`replay-${first.taskId.slice(8)}`,'captures',`${first.replaySessionId}.trajectory.jsonl`),raw=readFileSync(path,'utf8'),lines=raw.trim().split('\n').map(JSON.parse)
    const i=lines.findIndex(l=>l.kind==='execution'&&l.step===2),bad=structuredClone(lines);bad[i].result.content='Forged';assert.throws(()=>parseTrajectory(bad.map(JSON.stringify).join('\n')),/execution event/)
    const order=structuredClone(lines);[order[i-1],order[i]]=[order[i],order[i-1]];assert.throws(()=>parseTrajectory(order.map(JSON.stringify).join('\n')),/execution event/)
  })
  ok('compiler checks replay event hash, result row, exact state and scope independently',()=>{
    const compile=(opts={})=>compileTrajectories({report,captures:caps,labels,replayOnlySessions,threshold:.95,...opts});const good=compile();assert.equal(good.examples.filter(x=>x.source==='replayed').length,10);assert.equal(good.scope.completeTrainEpisodes,12)
    const bad=structuredClone(labels);bad.decisions.find(l=>l.source==='replayed').receipt.replayExecutionHash='0'.repeat(64);assert.equal(compile({labels:bad}).exclusions['unconfirmed-replay-execution'],1)
    const badRow=structuredClone(report);badRow.rows.find(r=>r.sessionId===row.sessionId).passed=false;assert.equal(compile({report:badRow}).exclusions['unconfirmed-replay-execution'],1)
    const badMatch=structuredClone(labels);badMatch.decisions.find(l=>l.source==='replayed').receipt.replaySessionId=replayOnlySessions[1];assert.equal(compile({labels:badMatch}).exclusions['unmatched-recorded-replay'],1)
  })
  ok('finalized journal pin and sealed bytes required; no old artifact is rewritten',()=>{
    assert.throws(()=>readCleanFinalizedCollection(source,'0'.repeat(64)),/final journal hash mismatch/)
    const file=join(source,'final','report.json'),bytes=readFileSync(file);writeFileSync(file,Buffer.concat([bytes,Buffer.from(' ')]));assert.throws(()=>readCleanFinalizedCollection(source,journalHash),/final artifact hash mismatch/);writeFileSync(file,bytes);assert.equal(readCleanFinalizedCollection(source,journalHash).report.rows.length,12)
  })
  const v2dir=join(root,'record-execution'),v2opts={out:v2dir,endpoint:`http://127.0.0.1:${server.address().port}`,mock:true,maxNewAttempts:1,maxAttempts:1,timeout:10000,captureExecution:true}
  await collectDurable(v2opts)
  const v2=openRow(join(v2dir,'episodes','revenue-v7-7101-01','attempt-001','row-context.json')).captures[0]
  ok('durable run pins execution schema; v2 captured read and cannot resume as v1',()=>{
    assert.ok(recordedExecution(v2,v2.decisions[0]));assert.equal(load(join(v2dir,'run.json')).captureExecution,true)
  })
  await assert.rejects(collectDurable({...v2opts,resume:true,captureExecution:false,maxNewAttempts:0}),/resume run identity/)
  ok('canonical ancestor alias opens the same sealed workspace; copied attempt is rejected',()=>{
    assert.notEqual(source,realpathSync(source))
    const originalAttempt=join(source,'episodes','revenue-v7-7101-01','attempt-001')
    assert.equal(openRow(join(originalAttempt,'row-context.json')).commitHash,openRow(join(realpathSync(originalAttempt),'row-context.json')).commitHash)
    assert.equal(digest(readCleanFinalizedCollection(realpathSync(source),journalHash).report),digest(src.report))
    const copied=join(root,'copied-attempt');cpSync(originalAttempt,copied,{recursive:true})
    assert.throws(()=>openRow(join(copied,'row-context.json')),/attempt plan\/task mismatch/)
  })
  console.log(`matched replay integration: ${n} checks; actual isolated tool execution, oracle targets, scripted-source control only`)
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
