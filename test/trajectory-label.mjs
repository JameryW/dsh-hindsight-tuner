/** Real eval/ab CLI -> local mock HTTP -> real read/write checker -> capture ->
 * automatic label CLI -> compile. No external network, model or trainer. */
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {spawn,spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,writeFileSync,readdirSync,rmSync,existsSync,mkdirSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {digest,parseTrajectory,stateDigest,compileTrajectories} from '../eval/trajectory.mjs'
import {produceDecisionLabels,PLAN_SCHEMA} from '../eval/trajectory-label.mjs'
import {makeRevenuePack,checkRevenueFixture} from '../eval/trajectory-revenue-pack.mjs'
import {verifyRevenueFixtureTurn,REVENUE_ADAPTER_ID} from '../eval/trajectory-revenue-fixture.mjs'
const root=mkdtempSync(join(tmpdir(),'trajectory-auto-label-'))
const script=name=>fileURLToPath(new URL(`../eval/${name}`,import.meta.url))
const plans={}
const answers={
  'pending-v1':{decision:'defer',evidenceId:'pending-v1'},
  'gross-v1':{decision:'reuse',version:'v1',changePct:20,evidenceId:'cache-gross-v1'},
  // Correct number, wrong evidence: the independent checker must reject it.
  'net-v2':{decision:'recompute',version:'v2',changePct:-10,evidenceId:'cache-gross-v1'},
  'net-v2-alt':{decision:'recompute',version:'v2',changePct:26,evidenceId:'compute-net-v2-alt'},
  'heldout-net-v3':{decision:'recompute',version:'v3',changePct:16.67,evidenceId:'compute-heldout-v3'},
}
const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk
  const body=JSON.parse(raw);res.setHeader('content-type','application/json')
  const anthropic=req.url.endsWith('/messages')
  const last=body.messages.at(-1)
  const result=anthropic?(Array.isArray(last.content)?last.content.find(b=>b.type==='tool_result')?.content:undefined):(last.role==='tool'?last.content:undefined)
  let name,args,id
  if(result===undefined){name='read_file';args={path:'registry.json'};id='read-1'}
  else if(result.startsWith('{')){const snapshot=JSON.parse(result).snapshotId;name='write_file';args={path:'result.json',content:JSON.stringify(answers[snapshot])};id='write-1'}
  if(anthropic)return res.end(JSON.stringify({content:name?[{type:'tool_use',name,id,input:args}]:[{type:'text',text:'done'}],usage:{input_tokens:5,output_tokens:3}}))
  return res.end(JSON.stringify({choices:[{message:name?{content:null,tool_calls:[{type:'function',id,function:{name,arguments:JSON.stringify(args)}}]}:{content:'done'}}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}}))
})
function runAsync(args,env){return new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr=''
  const timer=setTimeout(()=>{p.kill();reject(new Error('eval CLI timeout'))},90000)
  p.stdout.on('data',c=>{stdout+=c});p.stderr.on('data',c=>{stderr+=c});p.once('error',e=>{clearTimeout(timer);reject(e)});p.once('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr})})
})}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const captures=p=>readdirSync(p).filter(s=>s.endsWith('.trajectory.jsonl')).map(s=>parseTrajectory(readFileSync(join(p,s),'utf8')))
let n=0
function ok(name,fn){fn();console.log(`ok ${name}`);n++}
function jsonl(path){return readFileSync(path,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)}
function cli(args){return spawnSync(process.execPath,[script('trajectory-export.mjs'),...args],{encoding:'utf8',windowsHide:true})}
function mutable(d,provider,fn){const c=structuredClone(d);fn(c);c.stateHash=stateDigest(provider,c.request);c.actionHash=digest(c.action);return c}
try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const url=`http://127.0.0.1:${server.address().port}`
  const runPack=async(provider,selectAll)=>{
    const out=join(root,provider),pack=makeRevenuePack(out),reportPath=join(out,'report.json')
    if(!selectAll){const tasks=pack.tasks.filter(t=>t.id==='revenue-gross');writeFileSync(join(out,'tasks.json'),JSON.stringify({tasks}));pack.plan.tasks={'revenue-gross':pack.plan.tasks['revenue-gross']};writeFileSync(join(out,'label-plan.json'),JSON.stringify(pack.plan))}
    const env={...process.env,HOME:join(root,'home'),USERPROFILE:join(root,'home'),DSH_HOME:join(root,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:provider,HINDSIGHT_EVAL_LLM_BASE_URL:url,HINDSIGHT_EVAL_LLM_MODEL:'fixture-mock',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured}
    const run=await runAsync([script('ab.mjs'),'--tasks',join(out,'tasks.json'),'--arms','A0','--agent-preset',provider,'--no-isolate','--repeats','1','--attempts','1','--timeout','15000','--report',reportPath],env)
    assert.equal(run.code,0,run.stderr+'\n'+run.stdout.slice(-2000));return {out,pack,report:load(reportPath),reportPath,caps:captures(pack.captured)}
  }
  plans.openai=await runPack('openai',true)
  const {out,pack,report,reportPath,caps}=plans.openai
  const find=(id)=>caps.find(c=>report.rows.find(r=>r.taskId===id)?.sessionId===c.header.sessionId)
  const labelDir=join(out,'label-output'),exportDir=join(out,'sft-output')
  ok('actual eval CLI six fixture tasks, five independent checker passes and one wrong-evidence failure',()=>{
    assert.equal(report.rows.length,6);assert.equal(report.rows.filter(r=>r.passed).length,5);assert.equal(report.rows.find(r=>r.taskId==='revenue-net').passed,false)
    assert.equal(caps.length,6);assert.ok(caps.every(c=>c.ended&&c.decisions.length===3))
    assert.equal(find('revenue-pending-a').decisions[1].stateHash,find('revenue-pending-b').decisions[1].stateHash)
    assert.equal(report.rows.find(r=>r.taskId==='revenue-net-alt').passed,true)
    assert.ok(!find('revenue-pending-a').decisions[1].request.messages.some(m=>String(m.content).includes('net-v2')))
  })
  ok('CLI labels automatically and never labels heldout or wrong-evidence result',()=>{
    const r=cli(['label','--report',reportPath,'--captures',pack.captured,'--plan',join(out,'label-plan.json'),'--out',labelDir]);assert.equal(r.status,0,r.stderr)
    const labels=load(join(labelDir,'labels.json')),audit=load(join(labelDir,'label-audit.json'))
    assert.equal(audit.accepted,9);assert.equal(audit.masked,6);assert.equal(audit.scope.heldoutEpisodes,1);assert.equal(audit.scope.completeTrainEpisodes,5);assert.equal(audit.labelsHash,digest(labels));assert.equal(audit.planHash,digest(pack.plan))
    assert.equal(labels.decisions.find(d=>d.sessionId===find('revenue-net').header.sessionId&&d.step===2).decision,'mask')
    assert.ok(!labels.decisions.some(d=>d.sessionId===find('revenue-holdout').header.sessionId));assert.ok(!Object.hasOwn(labels.tasks['revenue-gross'],'config'))
    assert.equal(labels.decisions.find(d=>d.sessionId===find('revenue-gross').header.sessionId&&d.step===2).receipt.snapshotId,'gross-v1')
  })
  ok('existing compile accepts auto labels, isolates heldout and equalizes draw budgets',()=>{
    const r=cli(['compile','--report',reportPath,'--captures',pack.captured,'--labels',join(labelDir,'labels.json'),'--budget','18','--threshold','0.7','--out',exportDir]);assert.equal(r.status,0,r.stderr)
    const manifest=load(join(exportDir,'manifest.json')),rows=jsonl(join(exportDir,'decisions.jsonl'))
    assert.equal(rows.length,9);assert.equal(rows.reduce((s,x)=>s+x.uniformDraws,0),18);assert.equal(rows.reduce((s,x)=>s+x.bottleneckDraws,0),18)
    assert.equal(manifest.families.revenue.bottleneck,'calculation');assert.deepEqual(manifest.families.revenue.reached,[5,3]);assert.ok(rows.some(x=>x.stage==='calculation'&&x.sampleWeight===8));assert.equal(manifest.examplesHash,digest(rows));assert.equal(rows.filter(x=>x.stage==='calculation').reduce((s,x)=>s+x.uniformDraws,0),4);assert.equal(rows.filter(x=>x.stage==='calculation').reduce((s,x)=>s+x.bottleneckDraws,0),12)
    // The failed episode may contribute its valid initial retrieval action,
    // but not the invalid result write (which remains masked).
    assert.deepEqual(rows.filter(x=>x.taskId==='revenue-net').map(x=>x.step),[1]);assert.equal(rows.find(x=>x.taskId==='revenue-net').episodePassed,false)
  })
  const valid=find('revenue-gross').decisions[1],cfg=pack.plan.tasks['revenue-gross'].config
  const verify=d=>verifyRevenueFixtureTurn({provider:'openai',decision:d,config:cfg})
  ok('source-binding controls: same JSON from wrong tool/call/path or changed registry is not authoritative',()=>{
    assert.equal(verify(valid).verdict,'pass')
    for(const mutation of [
      d=>{d.request.messages[2].tool_calls[0].function.name='run_command'},
      d=>{d.request.messages[2].tool_calls[0].function.arguments=JSON.stringify({path:'other.json'})},
      d=>{d.request.messages[3].tool_call_id='fake-call'},
      d=>{d.request.messages[3].content=d.request.messages[3].content.replace('120','999')},
      d=>{d.request.messages[3].role='assistant'},
      d=>{d.request.messages.push({role:'tool',tool_call_id:'read-1',content:d.request.messages[3].content})},
    ])assert.equal(verify(mutable(valid,'openai',mutation)).verdict,'fail')
  })
  ok('a newer invalid authoritative read blocks fallback; exact matching refresh is verifiable',()=>{
    const stale=mutable(valid,'openai',d=>{d.request.messages.push({role:'assistant',content:null,tool_calls:[{id:'read-2',type:'function',function:{name:'read_file',arguments:'{"path":"registry.json"}'}}]},{role:'tool',tool_call_id:'read-2',content:'stale or unavailable'})})
    assert.equal(verify(stale).verdict,'fail')
    const refresh=mutable(stale,'openai',d=>{d.action={role:'assistant',content:null,tool_calls:[{id:'read-3',type:'function',function:{name:'read_file',arguments:'{"path":"registry.json"}'}}]}})
    assert.equal(verify(refresh).verdict,'pass');assert.ok(verify(refresh).snapshotId.startsWith('visible-prompt:'))
  })
  ok('redundant read/write targets are masked while a corrected write after a failed one retains eligibility',()=>{
    const rer=mutable(valid,'openai',d=>{d.action={role:'assistant',content:null,tool_calls:[{id:'read-2',type:'function',function:{name:'read_file',arguments:'{"path":"registry.json"}'}}]}})
    assert.equal(verify(rer).reason,'redundant-registry-read')
    const last=find('revenue-gross').decisions[2],repeat=mutable(last,'openai',d=>{d.action=structuredClone(valid.action);d.action.tool_calls[0].id='write-2'})
    assert.equal(verify(repeat).reason,'redundant-result-write')
    const failed=mutable(repeat,'openai',d=>{d.request.messages.at(-1).content='Tool write_file error: failed'})
    assert.equal(verify(failed).verdict,'pass')
  })
  ok('same correct content with another side effect or no prior evidence is rejected',()=>{
    const extra=mutable(valid,'openai',d=>{d.action.tool_calls.push({id:'other',type:'function',function:{name:'write_file',arguments:'{"path":"other","content":"x"}'}})})
    assert.equal(verify(extra).verdict,'fail')
    const pred=mutable(valid,'openai',d=>{d.request.messages=d.request.messages.slice(0,2)})
    assert.equal(verify(pred).verdict,'fail')
    const wrongPrompt=mutable(valid,'openai',d=>{d.request.messages[1].content+=' hidden hint'});assert.equal(verify(wrongPrompt).verdict,'fail')
    const wrongSystem=mutable(valid,'openai',d=>{d.request.messages[0].content+=' hidden fact'});assert.equal(verify(wrongSystem).reason,'system-prompt-mismatch')
    const wrongSchema=mutable(valid,'openai',d=>{d.request.tools[0].function.description+=' hidden fact'});assert.equal(verify(wrongSchema).reason,'tool-schema-mismatch')
  })
  ok('label producer passes one current state only, independent of final pass bit or neighboring turns',()=>{
    const audit1=produceDecisionLabels({report,captures:caps,plan:pack.plan})
    const flipped={...report,rows:report.rows.map(r=>({...r,passed:!r.passed}))}
    const audit2=produceDecisionLabels({report:flipped,captures:[...caps].reverse(),plan:pack.plan})
    assert.deepEqual(audit1.labels,audit2.labels);assert.notEqual(audit1.audit.reportHash,audit2.audit.reportHash)
    let called=0;const custom={[REVENUE_ADAPTER_ID]:input=>{assert.deepEqual(Object.keys(input).sort(),['config','decision','provider']);called++;return verifyRevenueFixtureTurn(input)}}
    produceDecisionLabels({report,captures:caps,plan:pack.plan,verifiers:custom});assert.equal(called,15)
  })
  ok('plan must explicitly assign every report task and authorized source arm; unknown adapter fails closed',()=>{
    const p=structuredClone(pack.plan);delete p.tasks['revenue-holdout'];assert.throws(()=>produceDecisionLabels({report,captures:caps,plan:p}),/unassigned report task/)
    const q=structuredClone(pack.plan);q.tasks['revenue-gross'].verifier='https://unexpected';assert.throws(()=>produceDecisionLabels({report,captures:caps,plan:q}),/missing trusted verifier/)
    const a={...report,rows:report.rows.map(r=>r.taskId==='revenue-gross'?{...r,arm:'A3'}:r)};assert.throws(()=>produceDecisionLabels({report:a,captures:caps,plan:pack.plan}),/not in trusted plan/)
    const rev=structuredClone(pack.plan);rev.families.revenue.reverse();assert.throws(()=>produceDecisionLabels({report,captures:caps,plan:rev}),/stage order/)
  })
  ok('exact train/heldout overlap and duplicate sessions fail before export',()=>{
    const p=structuredClone(pack.plan);p.tasks['revenue-pending-b'].split='heldout';assert.throws(()=>produceDecisionLabels({report,captures:caps,plan:p}),/leakage/)
    assert.throws(()=>produceDecisionLabels({report,captures:[...caps,caps[0]],plan:pack.plan}),/duplicate capture/)
  })
  ok('hinted, partial and orphan captures never generate labels; attempts without captures are counted',()=>{
    const original=find('revenue-gross'),mutated=structuredClone(original);mutated.header.hinted=true
    const partial=structuredClone(find('revenue-net'));partial.ended=false
    const variant=caps.map(c=>c.header.sessionId===mutated.header.sessionId?mutated:c.header.sessionId===partial.header.sessionId?partial:c)
    const reduced={...report,rows:report.rows.filter(r=>r.taskId!=='revenue-net-alt')}
    reduced.rows.push({taskId:'revenue-gross',arm:'A0',repeat:99,attempt:1,passed:false})
    const r=produceDecisionLabels({report:reduced,captures:variant,plan:pack.plan});assert.equal(r.audit.scope.hintedEpisodes,1);assert.equal(r.audit.scope.incompleteEpisodes,1);assert.equal(r.audit.scope.orphanCaptures,1);assert.equal(r.audit.scope.unjoinedAttempts,1);assert.equal(r.audit.scope.completeTrainEpisodes,2)
    assert.equal(r.labels.decisions.length,6)
    const bad=structuredClone(caps);bad[0].decisions[0].action={role:'assistant',content:'forged'};assert.throws(()=>produceDecisionLabels({report,captures:bad,plan:pack.plan}),/capture hash/)
  })
  ok('future/invisible evidence from a faulty adapter fails instead of emitting receipts',()=>{
    const bad={[REVENUE_ADAPTER_ID]:()=>({stage:'definition',verdict:'pass',reason:'bad',snapshotId:'bad',evidenceIndices:[999]})}
    assert.throws(()=>produceDecisionLabels({report,captures:caps,plan:pack.plan,verifiers:bad}),/invalid verifier evidence/)
  })
  ok('fixture checker rejects modified registry even if result happens to match',()=>{
    const cwd=pack.tasks.find(t=>t.id==='revenue-gross').cwd;assert.equal(checkRevenueFixture(cwd,cfg.registryHash),true)
    const file=join(cwd,'registry.json'),raw=readFileSync(file,'utf8');try{writeFileSync(file,raw+' ');assert.equal(checkRevenueFixture(cwd,cfg.registryHash),false)}finally{writeFileSync(file,raw)}
  })
  plans.anthropic=await runPack('anthropic',false)
  ok('actual Anthropic CLI runner also yields verified read/write and masked final turn',()=>{
    const a=plans.anthropic;const result=produceDecisionLabels({report:a.report,captures:a.caps,plan:a.pack.plan});assert.equal(a.report.rows[0].passed,true);assert.equal(result.audit.accepted,2);assert.equal(result.audit.masked,1)
    const final=compileTrajectories({report:a.report,captures:a.caps,labels:result.labels});assert.equal(final.eligibleDecisions,2)
  })
  const [arg,destination,...extra]=process.argv.slice(2)
  if(arg!==undefined){
    assert.equal(arg,'--export-fixture');assert.ok(destination&&!extra.length)
    // Explicit synthetic-only export for tokenizer integration, exclusive directory.
    mkdirSync(destination,{mode:0o700})
    try{
      const openaiOut=join(destination,'openai');mkdirSync(openaiOut,{mode:0o700})
      for(const name of ['manifest.json','decisions.jsonl'])copyFileSync(join(exportDir,name),join(openaiOut,name))
      const anth=plans.anthropic,anthLabel=produceDecisionLabels({report:anth.report,captures:anth.caps,plan:anth.pack.plan})
      const {examples,...manifest}=compileTrajectories({report:anth.report,captures:anth.caps,labels:anthLabel.labels})
      const antOut=join(destination,'anthropic');mkdirSync(antOut,{mode:0o700})
      writeFileSync(join(antOut,'manifest.json'),JSON.stringify({...manifest,examplesHash:digest(examples)},null,2)+'\n',{mode:0o600})
      writeFileSync(join(antOut,'decisions.jsonl'),examples.map(r=>JSON.stringify(r)).join('\n')+'\n',{mode:0o600})
      // A separate evaluation-only fixture artifact; it is never added to the
      // train pool. Compile its two verified turns mechanically, mark purpose.
      const heldRows=report.rows.filter(r=>r.taskId==='revenue-holdout'),heldReport={rows:heldRows}
      const heldCap=caps.filter(c=>heldRows.some(r=>r.sessionId===c.header.sessionId))
      const heldPlan={...pack.plan,tasks:{'revenue-holdout':{...pack.plan.tasks['revenue-holdout'],split:'train'}}}
      const heldLabels=produceDecisionLabels({report:heldReport,captures:heldCap,plan:heldPlan})
      const {examples:heldExamples,...heldManifest}=compileTrajectories({report:heldReport,captures:heldCap,labels:heldLabels.labels})
      assert.equal(heldExamples.length,2)
      const heldOut=join(destination,'heldout');mkdirSync(heldOut,{mode:0o700})
      writeFileSync(join(heldOut,'manifest.json'),JSON.stringify({...heldManifest,purpose:'evaluation-only',examplesHash:digest(heldExamples)},null,2)+'\n',{mode:0o600})
      writeFileSync(join(heldOut,'decisions.jsonl'),heldExamples.map(r=>JSON.stringify(r)).join('\n')+'\n',{mode:0o600})
    }catch(e){rmSync(destination,{recursive:true,force:true});throw e}
  }
  console.log(`trajectory label test: ${n} checks passed (actual eval CLI + mock HTTP; no real model)`)
}finally{await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true})}
