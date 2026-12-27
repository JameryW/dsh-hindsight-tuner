/** No real API or model. Exercise actual HTTP runner, report join, export CLI,
 * deterministic fixtures, rejecting forged/stale/unavailable evidence. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTrajectoryCapture, parseTrajectory, compileTrajectories, digest, allocate, LABEL_SCHEMA, validAction } from '../eval/trajectory.mjs'
import { createRunner } from '../eval/ab.mjs'
import { buildRow } from '../eval/harness.mjs'
import { runOpenAiCompatibleAgent } from '../eval/agents/openai-compatible.mjs'
import { verifyRevenueDecision } from '../eval/trajectory-revenue-fixture.mjs'

const dir=mkdtempSync(join(tmpdir(),'tuner-trajectory-test-'))
const workspace=join(dir,'work'), capturesDir=join(dir,'captures')
mkdirSync(workspace,{mode:0o700}); mkdirSync(capturesDir,{mode:0o700})
process.env.DSH_HOME=join(dir,'dsh'); process.env.HOME=join(dir,'home'); process.env.USERPROFILE=process.env.HOME
const runnerFile=fileURLToPath(new URL('../eval/agents/openai-compatible.mjs',import.meta.url))
const cli=fileURLToPath(new URL('../eval/trajectory-export.mjs',import.meta.url))
const requests=[]
const server=createServer(async (req,res)=>{
  let raw=''; for await(const chunk of req) raw+=chunk
  const body=JSON.parse(raw); requests.push(body)
  res.setHeader('content-type','application/json')
  if(req.url.endsWith('/messages')) {
    if(body.messages.length===1) return res.end(JSON.stringify({content:[{type:'tool_use',id:'ant-1',name:'read_file',input:{path:'proof.txt'}}],usage:{input_tokens:4,output_tokens:2}}))
    return res.end(JSON.stringify({content:[{type:'text',text:'checked'}],usage:{input_tokens:7,output_tokens:1}}))
  }
  if(body.messages.length===2) return res.end(JSON.stringify({choices:[{message:{content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'proof.txt',content:'ok'})}}]}}],usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}}))
  return res.end(JSON.stringify({choices:[{message:{content:'done'}}],usage:{prompt_tokens:7,completion_tokens:1,total_tokens:8}}))
})
const baseTask={id:'real-runner',cwd:workspace,prompt:'Write proof.txt with ok',check:{command:process.execPath,args:['-e',"if(require('node:fs').readFileSync('proof.txt','utf8')!=='ok') process.exit(1)"]}}
const arm={name:'A0',env:{HINDSIGHT_AUTO_INJECT:'none'}}
const readCap=id=>parseTrajectory(readFileSync(join(capturesDir,`${id}.trajectory.jsonl`),'utf8'))
const makeReceipt=(d,action=d.action,extra={})=>({verdict:'pass',observability:'verified',verifierId:'fixture-verifier',snapshotId:'synthetic-snapshot',receiptId:`receipt-${d.sessionId}-${d.step}`,sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,actionHash:digest(action),evidence:[{messageIndex:d.request.messages.length-1,hash:digest(d.request.messages.at(-1))}],...extra})
const label=(d,stage,extra={})=>({sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,stage,decision:'accept',source:'observed',receipt:makeReceipt(d),...extra})
const envelope=(task,families,decisions)=>({schema:LABEL_SCHEMA,tasks:task,families,decisions})
const row=(sessionId,taskId='task',repeat=0,passed=true)=>({sessionId,taskId,arm:'A0',repeat,attempt:1,passed})
const clone=x=>structuredClone(x)
let n=0
function ok(name,fn){fn();n++;console.log(`ok ${name}`)}

try {
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const url=`http://127.0.0.1:${server.address().port}`
  const task={...baseTask,env:{HINDSIGHT_EVAL_TRAJECTORY_DIR:capturesDir}}
  const runner=createRunner({agent:[process.execPath,runnerFile,'--provider','openai','--api-base',url,'--model','fixture','--no-shell'],timeoutMs:10000})
  const outcome=await runner({task,arm,attempt:1})
  assert.equal(outcome.passed,true,JSON.stringify(outcome)); assert.ok(outcome.sessionId)
  const r=buildRow({task,arm,repeat:0,attempt:1,outcome})
  const cap=readCap(r.sessionId)
  ok('actual eval runner captures exact provider request and joins checked outcome',()=>{
    assert.equal(cap.ended,true);assert.equal(cap.reason,'final');assert.equal(cap.decisions.length,2)
    assert.deepEqual(cap.decisions[0].request,requests[0]);assert.deepEqual(cap.decisions[1].request,requests[1]);
    assert.equal(cap.decisions[0].request.messages.some(m=>m.role==='tool'),false)
    assert.ok(cap.decisions[1].request.messages.some(m=>m.role==='tool'&&m.tool_call_id==='call-1'))
    assert.equal(readFileSync(join(workspace,'proof.txt'),'utf8'),'ok')
    if(process.platform!=='win32')assert.equal(statSync(join(capturesDir,`${r.sessionId}.trajectory.jsonl`)).mode&0o777,0o600)
  })
  const noCapture=await runner({task:baseTask,arm,attempt:1})
  ok('capture off by default; no report/session change',()=>{assert.equal(noCapture.passed,true);assert.equal(noCapture.sessionId,undefined);assert.equal(readdirSync(capturesDir).length,1)})
  const ant=await runOpenAiCompatibleAgent({prompt:'read proof',cwd:workspace,env:{...process.env,HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_TRAJECTORY_DIR:capturesDir},provider:'anthropic',apiBase:url,model:'fixture',allowShell:false})
  const ac=readCap(ant.sessionId)
  ok('Anthropic tool result remains in next state; public action normalized',()=>{assert.equal(ac.decisions.length,2);assert.equal(ac.decisions[1].request.messages.at(-1).content[0].type,'tool_result');assert.equal(validAction('anthropic',ac.decisions[0].request,ac.decisions[0].action),true)})
  ok('output path cannot be inside the tool workspace or relative',()=>{
    assert.throws(()=>createTrajectoryCapture({directory:workspace,rootDir:workspace,sessionId:'eval-bad',provider:'openai'}),/outside/)
    assert.throws(()=>createTrajectoryCapture({directory:'captures',rootDir:workspace,sessionId:'eval-bad',provider:'openai'}),/absolute/)
  })
  ok('capture corruption rejected; capture cannot overwrite a session',()=>{
    const raw=readFileSync(join(capturesDir,`${r.sessionId}.trajectory.jsonl`),'utf8');assert.throws(()=>parseTrajectory(raw.replace('Write proof.txt with ok','Altered query')),/hash mismatch/)
    assert.throws(()=>createTrajectoryCapture({directory:capturesDir,rootDir:workspace,sessionId:r.sessionId,provider:'openai'}),/EEXIST/)
  })
  const mk=(id,{late=false,hinted=false,ended=true,question='What is the revenue change?'}={})=>{
    const w=createTrajectoryCapture({directory:capturesDir,rootDir:workspace,sessionId:id,provider:'openai',hinted})
    const request={model:'fixture',messages:[{role:'user',content:question}],tools:[]}
    w.decision(request,{role:'assistant',content:'Check the metric definition.',tool_calls:[]})
    if(late)w.decision({...request,messages:[...request.messages,{role:'assistant',content:'Check definition'},{role:'tool',content:'Definition: net; paid=120 refund=30; previous=100'}]},{role:'assistant',content:'Net revenue decreased 10%.',tool_calls:[]})
    if(ended)w.finish('final');w.close();return readCap(id)
  }
  const bank=Array.from({length:11},(_,i)=>mk(`eval-synthetic-${i}`,{late:i===10}))
  const report={rows:bank.map((c,i)=>row(c.header.sessionId,'task',i,i===10))}
  const labels=envelope({task:{split:'train',family:'revenue'}},{revenue:['definition','calculation']},bank.flatMap(c=>c.decisions.map(d=>label(d,d.step===1?'definition':'calculation'))))
  const compile=(patch={})=>compileTrajectories({report,captures:bank,labels,budget:24,...patch})
  const good=compile()
  ok('bottleneck uses all complete train episodes, including failed attempts',()=>{assert.deepEqual(good.families.revenue.reached,[11,1]);assert.equal(good.families.revenue.bottleneck,'calculation');assert.equal(good.eligibleDecisions,12);assert.equal(good.scope.completeTrainEpisodes,11);assert.equal(good.examples.filter(e=>!e.episodePassed).length,10)})
  ok('same examples, same fixed decision-draw budget; rare state gets more draws',()=>{
    assert.equal(good.examples.reduce((s,e)=>s+e.uniformDraws,0),24);assert.equal(good.examples.reduce((s,e)=>s+e.bottleneckDraws,0),24)
    const rare=good.examples.find(e=>e.stage==='calculation');assert.equal(rare.uniformDraws,2);assert.equal(rare.sampleWeight,8);assert.ok(rare.bottleneckDraws>2)
    assert.deepEqual(compile({report:{rows:[...report.rows].reverse()},captures:[...bank].reverse()}).examples,good.examples)
  })
  ok('bottleneck allocation is stratified by model/provider/arm and flags missing targets',()=>{
    const mixed={rows:report.rows.map((r,i)=>i===10?{...r,arm:'A3'}:r)};const out=compile({report:mixed})
    const groups=Object.values(out.cohorts);assert.equal(groups.length,2);assert.ok(groups.some(g=>g.needsBottleneckCoverage));assert.equal(out.examples.find(e=>e.stage==='calculation').sampleWeight,1)
  })
  ok('allocation rejects impossible budget and deterministically handles zero draws',()=>{assert.deepEqual(allocate([1,1,8],10),[1,1,8]);assert.deepEqual(allocate([1,1],1),[1,0]);assert.throws(()=>allocate([],1),/without eligible/);assert.throws(()=>allocate([1],-1),/budget/)})
  ok('passing episode alone cannot admit a target; masked prior turns remain context',()=>{
    const altered=clone(labels);const last=altered.decisions.at(-1);last.receipt=null
    const result=compile({labels:altered});assert.equal(result.eligibleDecisions,11);assert.equal(result.exclusions['unverified-receipt'],1)
    const altered2=clone(labels);altered2.decisions.at(-2).decision='mask';const out=compile({labels:altered2});const later=out.examples.find(e=>e.stage==='calculation');assert.equal(out.eligibleDecisions,11);assert.equal(later.request.messages.length,3);assert.deepEqual(later.lossMask,{request:0,target:1})
  })
  ok('future evidence and hash mismatch are rejected, even if answer is correct',()=>{
    const altered=clone(labels);altered.decisions[0].receipt.evidence=[{messageIndex:2,hash:digest(bank.at(-1).decisions[1].request.messages[2])}];altered.decisions[1].receipt.evidence[0].hash='stale'
    const out=compile({labels:altered});assert.equal(out.exclusions['invisible-or-mismatched-evidence'],2)
  })
  ok('receipt cannot be laundered to another session or changed action',()=>{
    const altered=clone(labels);altered.decisions[0].receipt.sessionId=bank[1].header.sessionId;altered.decisions[1].receipt.actionHash=digest({role:'assistant',content:'-10%'})
    assert.equal(compile({labels:altered}).exclusions['receipt-binding-mismatch'],2)
  })
  ok('duplicate receipt IDs fail both labels',()=>{const altered=clone(labels);altered.decisions[1].receipt.receiptId=altered.decisions[0].receipt.receiptId;assert.equal(compile({labels:altered}).exclusions['duplicate-receipt'],2)})
  ok('unexecuted teacher suggestion excluded; replayed candidate requires independent receipt',()=>{
    const altered=clone(labels);altered.decisions[0].source='teacher';const d=bank[1].decisions[0],alternative={role:'assistant',content:'Defer until the definition is published.'}
    altered.decisions[1]={...altered.decisions[1],source:'replayed',action:alternative,receipt:makeReceipt(d,alternative)}
    let result=compile({labels:altered});assert.equal(result.exclusions['unexecuted-or-unknown-source'],1);assert.equal(result.exclusions['missing-independent-replay'],1)
    Object.assign(altered.decisions[1].receipt,{replaySessionId:'eval-independent-replay',replayStep:1,snapshotId:'snapshot-a',replaySnapshotId:'snapshot-a'})
    result=compile({labels:altered});assert.equal(result.exclusions['unmatched-recorded-replay'],1)
    const w=createTrajectoryCapture({directory:capturesDir,rootDir:workspace,sessionId:'eval-independent-replay',provider:'openai',hinted:false})
    w.decision(d.request,alternative);w.finish('final');w.close();const replay=readCap('eval-independent-replay')
    altered.decisions.push({...label(replay.decisions[0],'definition'),decision:'mask'})
    result=compile({labels:altered,report:{rows:[...report.rows,row(replay.header.sessionId,'task',30)]},captures:[...bank,replay]});assert.equal(result.examples.find(e=>e.source==='replayed').target.content,alternative.content)
    altered.decisions[1].receipt.replaySnapshotId='snapshot-b';result=compile({labels:altered,report:{rows:[...report.rows,row(replay.header.sessionId,'task',30)]},captures:[...bank,replay]});assert.equal(result.exclusions['missing-independent-replay'],1)
  })
  ok('unclassified, wrong-state and duplicate labels fail closed',()=>{
    const altered=clone(labels);altered.decisions.shift();assert.throws(()=>compile({labels:altered}),/unclassified/)
    const bad=clone(labels);bad.decisions[0].stateHash='wrong';assert.throws(()=>compile({labels:bad}),/mismatched/)
    const dupe=clone(labels);dupe.decisions.push(dupe.decisions[0]);assert.throws(()=>compile({labels:dupe}),/duplicate decision/)
  })
  ok('heldout tasks never export and exact state overlap fails',()=>{
    const hold=mk('eval-holdout',{question:'Different heldout query'});const variant=clone(labels);variant.tasks.hold={split:'heldout',family:'revenue'}
    const result=compile({report:{rows:[...report.rows,row(hold.header.sessionId,'hold')]},captures:[...bank,hold],labels:variant});assert.equal(result.eligibleDecisions,12);assert.equal(result.exclusions['heldout-episode'],1)
    const overlap=mk('eval-overlap');assert.throws(()=>compile({report:{rows:[...report.rows,row(overlap.header.sessionId,'hold')]},captures:[...bank,overlap],labels:variant}),/leakage/)
  })
  ok('hinted/incomplete/orphan and missing-session rows explicitly excluded',()=>{
    const hint=mk('eval-hint',{hinted:true}),partial=mk('eval-partial',{ended:false}),orphan=mk('eval-orphan');const rows=[...report.rows,row(hint.header.sessionId,'task',20),row(partial.header.sessionId,'task',21),row('eval-missing','task',22),{taskId:'task',arm:'A0',repeat:23,attempt:1,passed:false}]
    const out=compile({report:{rows},captures:[...bank,hint,partial,orphan]});assert.equal(out.scope.orphanCaptures,1);assert.equal(out.scope.unjoinedReportAttempts,2);assert.equal(out.scope.completeTrainEpisodes,11);assert.equal(out.exclusions['hinted-episode'],1);assert.equal(out.exclusions['incomplete-capture'],1);assert.equal(out.exclusions['missing-capture'],1)
  })
  ok('malformed and unknown tool actions cannot be targets',()=>{
    const d=cap.decisions[0], invalid=clone(d.action);invalid.tool_calls[0].function.arguments='{';assert.equal(validAction('openai',d.request,invalid),false);invalid.tool_calls[0].function.arguments='{}';invalid.tool_calls[0].function.name='unknown';assert.equal(validAction('openai',d.request,invalid),false)
  })
  ok('independent deterministic revenue verifier: delayed twins, reuse, recompute and lucky answer controls',()=>{
    const pending={kind:'fixture-revenue-registry',snapshotId:'unpublished',published:false}
    const gross={kind:'fixture-revenue-registry',snapshotId:'s-gross',published:true,definition:'gross',version:'v1',previous:{paid:100,refund:0},current:{paid:120,refund:30},cache:{snapshotId:'s-gross',version:'v1',changePct:20,receiptId:'cache-v1'}}
    const net={...gross,snapshotId:'s-net',definition:'net',version:'v2',computeReceiptId:'compute-v2'}
    const dec=(obs,answer)=>{const req={model:'fixture',messages:[{role:'user',content:'Calculate revenue change'},{role:'tool',content:JSON.stringify(obs)}],tools:[]};const action={role:'assistant',content:JSON.stringify(answer)};return {sessionId:'eval-revenue',step:1,request:req,stateHash:digest({provider:'openai',request:req}),action,actionHash:digest(action)}}
    const defer={decision:'defer',evidenceId:'unpublished'},reuse={decision:'reuse',version:'v1',changePct:20,evidenceId:'cache-v1'},recompute={decision:'recompute',version:'v2',changePct:-10,evidenceId:'compute-v2'}
    assert.equal(verifyRevenueDecision(dec(pending,defer)).verdict,'pass')
    assert.equal(verifyRevenueDecision(dec(pending,recompute)).verdict,'fail')
    assert.equal(verifyRevenueDecision(dec(pending,reuse)).verdict,'fail')
    assert.equal(verifyRevenueDecision(dec(gross,reuse)).verdict,'pass')
    assert.equal(verifyRevenueDecision(dec(net,recompute)).verdict,'pass')
    assert.equal(verifyRevenueDecision(dec(net,reuse)).verdict,'fail')
    assert.equal(verifyRevenueDecision(dec(net,{...recompute,evidenceId:'cache-v1'})).verdict,'fail')
    assert.equal(verifyRevenueDecision(dec(net,defer)).verdict,'fail')
    const alternate={...net,snapshotId:'s-net2',previous:{paid:120,refund:20},current:{paid:150,refund:24},computeReceiptId:'compute-v2b'}
    assert.equal(verifyRevenueDecision(dec(alternate,{...recompute,changePct:26,evidenceId:'compute-v2b'})).verdict,'pass')
    assert.equal(verifyRevenueDecision(dec(alternate,recompute)).verdict,'fail')
  })
  ok('fixture verifier produces actual bound receipts that the compiler admits; wrong answer is masked',()=>{
    const registry={kind:'fixture-revenue-registry',snapshotId:'fixture-pending',published:false}
    const request={model:'fixture',messages:[{role:'user',content:'Fixture income trend'},{role:'tool',content:JSON.stringify(registry)}],tools:[]}
    const entries=[{decision:'defer',evidenceId:'fixture-pending'},{decision:'recompute',version:'net-v2',changePct:-10,evidenceId:'future'}]
    const cs=entries.map((answer,i)=>{const sid='eval-revenue-capture-'+i;const w=createTrajectoryCapture({directory:capturesDir,rootDir:workspace,sessionId:sid,provider:'openai',hinted:false});w.decision(request,{role:'assistant',content:JSON.stringify(answer)});w.finish('final');w.close();return readCap(sid)})
    const ls=cs.map(c=>{const d=c.decisions[0],v=verifyRevenueDecision(d);return {sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,stage:'definition',source:'observed',decision:v.verdict==='pass'?'accept':'mask',receipt:v.receipt??null}})
    const result=compileTrajectories({report:{rows:cs.map((c,i)=>row(c.header.sessionId,'fixture-revenue',i,i===0))},captures:cs,labels:envelope({'fixture-revenue':{split:'train',family:'revenue'}},{revenue:['definition','calculation']},ls)})
    assert.equal(result.eligibleDecisions,1);assert.equal(result.examples[0].verifierId,'fixture-revenue-v1');assert.equal(result.examples[0].snapshotId,'fixture-pending');assert.equal(result.exclusions['masked-or-unlabelled-decision'],1)
  })
  ok('CLI inspect emits masked template; compile writes manifest and JSONL; no overwrite',()=>{
    const reportFile=join(dir,'report.json'),labelsFile=join(dir,'labels.json');writeFileSync(reportFile,JSON.stringify(report));writeFileSync(labelsFile,JSON.stringify(labels))
    const invoke=(mode,out,...extra)=>spawnSync(process.execPath,[cli,mode,'--report',reportFile,'--captures',capturesDir,'--out',out,...extra],{encoding:'utf8'})
    const inspectDir=join(dir,'inspect');let p=invoke('inspect',inspectDir);assert.equal(p.status,0,p.stderr);const template=JSON.parse(readFileSync(join(inspectDir,'labels.template.json'),'utf8'));assert.equal(template.decisions.length,12);assert.ok(template.decisions.every(d=>d.decision==='mask'&&d.receipt===null))
    const resultDir=join(dir,'result');p=invoke('compile',resultDir,'--labels',labelsFile,'--budget','24');assert.equal(p.status,0,p.stderr)
    const manifest=JSON.parse(readFileSync(join(resultDir,'manifest.json'),'utf8')),exampleRows=readFileSync(join(resultDir,'decisions.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(manifest.examplesHash,digest(exampleRows));assert.equal(manifest.decisionBudget,24);assert.equal(exampleRows.length,12);assert.notEqual(invoke('compile',resultDir,'--labels',labelsFile).status,0)
  })
  console.log(`trajectory test: ${n} checks passed (mock HTTP + synthetic verifier receipts; no real model)`)
} finally { await new Promise(resolve=>server.close(resolve)); rmSync(dir,{recursive:true,force:true}) }
