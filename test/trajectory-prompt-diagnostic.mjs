import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {ARMS,bindings} from '../eval/trajectory-factorial-rollout.mjs'
import {freezePromptPairs,validateDiagnostic,evaluatePromptPairs,summarizePairs} from '../eval/trajectory-prompt-diagnostic.mjs'
import {auditCacheOutcome,auditSealedPromptRun} from '../eval/trajectory-cache-diagnostic.mjs'
const root=mkdtempSync(join(tmpdir(),'factorial-rollout-')),out=join(root,'rollout'),write=(f,x)=>{const p=join(root,f);writeFileSync(p,JSON.stringify(x));return p}
const h=c=>c.repeat(64),campaign=makeCampaign(7105,7205),campaignPath=write('campaign.json',campaign)
const proof={schema:'dsh-hindsight-tuner/factorial-split@1',campaignFileSha:fileSha(campaignPath),campaignHash:digest(campaign),trainTaskIds:campaign.train.map(x=>'revenue-'+x.id),heldoutTaskIds:campaign.heldout.map(x=>'revenue-'+x.id)}
const proofPath=write('proof.json',proof),plan={schema:'dsh-hindsight-tuner/factorial-plan@1',split_proof_sha256:fileSha(proofPath),campaignHash:proof.campaignHash,source_data_sha256:h('a'),holdout_data_sha256:h('b'),settings:{seed:42,updates:2,supervised_per_update:4000,replay_per_mixed_update:1024}},planPath=write('plan.json',plan)
const result={schema:'dsh-hindsight-tuner/factorial-experiment@1',plan_sha256:fileSha(planPath),source_data_sha256:h('a'),holdout_data_sha256:h('b'),model:{initial_state_sha256:h('c'),frozen_state_sha256:h('d'),dtype:'bfloat16'},updates_per_arm:2,logical_supervised_per_update:4000,replay_supervised_per_mixed_update:1024,arms:Object.fromEntries(ARMS.map((a,j)=>[a,{initial_state_sha256:h('c'),frozen_state_sha256:h('d'),final_state_sha256:h(String(j)),adapter_sha256:h(String(j+4)),by_update:[{logical_supervised_tokens:4000},{logical_supervised_tokens:4000}],heldout:{nll_per_token:0.3-j*.01}}]))}
const resultPath=write('result.json',result),resultSha=fileSha(resultPath),paths={resultPath,resultSha,planPath,proofPath,campaignPath},b=bindings(paths)
const mk=a=>({kind:'local-factorial-checkpoint',arm:a,state_sha256:result.arms[a].final_state_sha256,adapter_sha256:result.arms[a].adapter_sha256,factorial_result_sha256:resultSha,plan_sha256:result.plan_sha256,source_data_sha256:h('a'),holdout_data_sha256:h('b'),campaignHash:proof.campaignHash,seed:42,dtype:'bfloat16',frozen_state_sha256:h('d'),max_new_tokens:96,decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1',decode:'greedy',decode_config_sha256:h('e'),path_policy:'fixture-explicit-dot-alias@1',inference_threads:2,torch_version:'scripted',transformers_version:'scripted',tokenizer_assets_sha256:{'tokenizer.json':h('f')}})
const selected='mixed_cdup',seed=7229,frozen=freezePromptPairs(campaign,seed);let calls=0
const prompts=[...new Set(campaign.heldout.map(c=>c.prompt))]
assert.equal(frozen.cases.length,12)
assert.equal(new Set(frozen.cases.map(c=>digest(c.observed))).size,6)
for(let j=0;j<12;j+=2){assert.equal(digest(frozen.cases[j].observed),digest(frozen.cases[j+1].observed));assert.notEqual(frozen.cases[j].prompt,frozen.cases[j+1].prompt)}
assert.throws(()=>freezePromptPairs(campaign,campaign.heldoutSeed),/fresh heldout/)
const server=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json')
  if(req.url==='/identity'){res.end(JSON.stringify(mk(selected)));return}
  let body='';for await(const c of req)body+=c
  const q=JSON.parse(body),last=q.messages.at(-1);calls++
  const aVariant=q.messages[1].content===prompts[0];let fn,category='final-text',tool='none',path='none'
  if(last.role==='user'&&!aVariant){fn={name:'read_file',arguments:{path:'registry.json'}};category='accepted-tool';tool='read_file';path='registry'}
  else if(last.role==='user'){category='disallowed-path';tool='read_file';path='other'}
  else if(q.messages.length===4){const reg=JSON.parse(last.content),expected=expectedRevenueDecision(reg).expected;
    if(reg.cache&&reg.cache.version!==reg.version)expected.decision='reuse'
    fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}};category='accepted-tool';tool='write_file';path='result'}
  const a=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:category==='disallowed-path'?'[invalid generation]':'done',tool_calls:[]}
  const diag={schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:22,eos:true,budget_exhausted:false}
  res.end(JSON.stringify({choices:[{message:a}],usage:{prompt_tokens:100,completion_tokens:22,total_tokens:122},trajectory_diagnostic:diag}))
})
try{
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const endpoint='http://127.0.0.1:'+server.address().port,o={out,endpoint,...paths,seed,timeout:10000}
  const first=await evaluatePromptPairs({...o,maxNew:1});assert.equal(first.attempted,1)
  const id='revenue-'+frozen.cases[0].id,commit=join(out,id,'row-commit.json'),before=fileSha(commit),oldCalls=calls
  await evaluatePromptPairs({...o,maxNew:0});assert.equal(calls,oldCalls);assert.equal(fileSha(commit),before)
  await assert.rejects(evaluatePromptPairs({...o,decode:64,maxNew:0}),/identity/)
  const s=await evaluatePromptPairs(o);assert.equal(s.rows.length,12);assert.equal(s.optimizerUpdates,0);assert.equal(calls,24);assert.equal(fileSha(commit),before)
  assert.equal(s.variants.A.reads,0);assert.equal(s.variants.A.firstCategories['disallowed-path'],6);assert.equal(s.variants.B.reads,6);assert.equal(s.variants.B.strict,5);assert.equal(s.variants.B.fields.decision.matched,5)
  assert.equal(s.contrasts.readVerified.BOnly,6);assert.equal(s.contrasts.success.BOnly,5);assert.equal(s.contrasts.readVerified.delta,1)
  assert.ok(!existsSync(join(out,'candidate-export')))
  const pin=fileSha(join(out,'summary.json')),audit=auditSealedPromptRun(out,pin)
  assert.equal(audit.rows.filter(r=>r.status==='not-read').length,6)
  const stale=audit.rows.find(r=>r.variant==='B'&&r.regime==='net-stale-version')
  assert.equal(stale.cacheStatus,'stale');assert.deepEqual(stale.invalidReasons,['version']);assert.equal(stale.expectedDecision,'recompute');assert.equal(stale.actualDecision,'reuse');assert.equal(stale.numericMatch,true);assert.equal(stale.evidenceRole,'compute');assert.equal(stale.decisionMatch,false)
  const number=frozen.cases.find(c=>c.regime==='gross-stale-number').observed
  const wrong={decision:'reuse',version:number.version,changePct:number.cache.changePct,evidenceId:number.cache.receiptId}
  const detail=auditCacheOutcome(number,wrong,true);assert.deepEqual(detail.invalidReasons,['number']);assert.equal(detail.numericMatch,false);assert.equal(detail.evidenceRole,'cache')
  assert.equal(auditCacheOutcome(number,wrong,false).actualDecision,null)
  assert.throws(()=>auditSealedPromptRun(out,h('0')),/summary pin mismatch/)

  const f=join(out,id,'diagnostics','step-1.json'),m=JSON.parse(readFileSync(f,'utf8'))
  assert.throws(()=>validateDiagnostic({...m.diagnostic,raw:'secret'},{content:'[invalid generation]',tool_calls:[]},m.usage,96),/bounded diagnostic/)
  assert.throws(()=>validateDiagnostic({...m.diagnostic,category:'accepted-tool'},{content:'[invalid generation]',tool_calls:[]},m.usage,96),/accepted action mismatch/)
  const fake=s.rows.map(r=>({...r}));fake[0].infrastructureFailure=true
  assert.equal(summarizePairs(fake,frozen).contrasts.readVerified.delta,null)
  writeFileSync(f,JSON.stringify({...m,step:2}))
  await assert.rejects(evaluatePromptPairs({...o,maxNew:0}),/sealed bytes mismatch/)
  assert.throws(()=>auditSealedPromptRun(out,pin),/diagnostic artifact mismatch/)
  console.log('prompt diagnostic: 12 actual scripted runner rows, six matched prompt pairs, category/usage/row join, resume and tamper controls; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
