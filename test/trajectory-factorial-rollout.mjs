import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {ARMS,bindings,verifyIdentity,evaluateFactorial,factorialSummary} from '../eval/trajectory-factorial-rollout.mjs'
const root=mkdtempSync(join(tmpdir(),'factorial-rollout-')),out=join(root,'rollout'),write=(f,x)=>{const p=join(root,f);writeFileSync(p,JSON.stringify(x));return p}
const h=c=>c.repeat(64),campaign=makeCampaign(7105,7205),campaignPath=write('campaign.json',campaign)
const proof={schema:'dsh-hindsight-tuner/factorial-split@1',campaignFileSha:fileSha(campaignPath),campaignHash:digest(campaign),trainTaskIds:campaign.train.map(x=>'revenue-'+x.id),heldoutTaskIds:campaign.heldout.map(x=>'revenue-'+x.id)}
const proofPath=write('proof.json',proof),plan={schema:'dsh-hindsight-tuner/factorial-plan@1',split_proof_sha256:fileSha(proofPath),campaignHash:proof.campaignHash,source_data_sha256:h('a'),holdout_data_sha256:h('b'),settings:{seed:42,updates:2,supervised_per_update:4000,replay_per_mixed_update:1024}},planPath=write('plan.json',plan)
const result={schema:'dsh-hindsight-tuner/factorial-experiment@1',plan_sha256:fileSha(planPath),source_data_sha256:h('a'),holdout_data_sha256:h('b'),model:{initial_state_sha256:h('c'),frozen_state_sha256:h('d'),dtype:'bfloat16'},updates_per_arm:2,logical_supervised_per_update:4000,replay_supervised_per_mixed_update:1024,arms:Object.fromEntries(ARMS.map((a,j)=>[a,{initial_state_sha256:h('c'),frozen_state_sha256:h('d'),final_state_sha256:h(String(j)),adapter_sha256:h(String(j+4)),by_update:[{logical_supervised_tokens:4000},{logical_supervised_tokens:4000}],heldout:{nll_per_token:0.3-j*.01}}]))}
const resultPath=write('result.json',result),resultSha=fileSha(resultPath),paths={resultPath,resultSha,planPath,proofPath,campaignPath},b=bindings(paths)
const mk=a=>({kind:'local-factorial-checkpoint',arm:a,state_sha256:result.arms[a].final_state_sha256,adapter_sha256:result.arms[a].adapter_sha256,factorial_result_sha256:resultSha,plan_sha256:result.plan_sha256,source_data_sha256:h('a'),holdout_data_sha256:h('b'),campaignHash:proof.campaignHash,seed:42,dtype:'bfloat16',frozen_state_sha256:h('d'),max_new_tokens:64,decode:'greedy',decode_config_sha256:h('e'),path_policy:'fixture-explicit-dot-alias@1',inference_threads:2,torch_version:'scripted',transformers_version:'scripted',tokenizer_assets_sha256:{'tokenizer.json':h('f')}})
let arm=ARMS[0],calls=0
// Scripted control for integration only: fake metadata is deliberately local,
// not a claim of training or actual model generation.
const server=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json')
  if(req.url==='/identity'){res.end(JSON.stringify(mk(arm)));return}
  let body='';for await(const c of req)body+=c;const q=JSON.parse(body),last=q.messages.at(-1);calls++;let fn
  if(last.role==='user')fn={name:'read_file',arguments:{path:'registry.json'}}
  else if(q.messages.length===4){const expected=expectedRevenueDecision(JSON.parse(last.content)).expected;fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}}}
  const a=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
  res.end(JSON.stringify({choices:[{message:a}]}))
})
try{
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const endpoint='http://127.0.0.1:'+server.address().port,o={out,endpoint,...paths}
  assert.throws(()=>bindings({...paths,resultSha:h('0')}),/result pin mismatch/)
  assert.throws(()=>verifyIdentity({...mk(arm),adapter_sha256:h('0')},arm,b,64),/identity/)
  assert.throws(()=>verifyIdentity(mk(arm),arm,b,65),/identity/)
  const first=await evaluateFactorial({...o,arm,maxNew:1,timeout:10000})
  assert.equal(first.attempted,1);const task=proof.heldoutTaskIds[0],commit=join(out,arm,task,'row-commit.json'),before=fileSha(commit)
  const count=calls;await evaluateFactorial({...o,arm,maxNew:0,timeout:10000});assert.equal(calls,count);assert.equal(fileSha(commit),before)
  await assert.rejects(evaluateFactorial({...o,arm,maxNew:0,timeout:12000}),/protocol mismatch/)
  let s
  for(arm of ARMS)s=await evaluateFactorial({...o,arm,timeout:10000})
  assert.equal(s.status,'complete');assert.equal(s.rows.length,24);assert.equal(calls,72);assert.equal(fileSha(commit),before)
  for(const a of ARMS){assert.equal(s.arms[a].successes,6);assert.equal(s.arms[a].runnerVerifiedWrites,6);assert.equal(s.arms[a].infrastructureFailures,0)}
  assert.equal(s.interaction,0);assert.equal(s.optimizerUpdates,0)
  assert.ok(!existsSync(join(out,'candidate-export')))
  const fake=s.rows.map(r=>({...r}));fake[0].infrastructureFailure=true;fake[0].success=false
  assert.equal(factorialSummary(fake,proof.heldoutTaskIds).paired.observed_cdup_vs_observed_uniform.delta,null)
  const file=join(out,ARMS[0],task,'pack','workspaces',task,'result.json');writeFileSync(file,'{}')
  arm=ARMS[0];await assert.rejects(evaluateFactorial({...o,arm,timeout:10000,maxNew:0}),/artifact hash mismatch/)
  console.log('factorial rollout: 24 actual scripted runner rows; resume, policy/protocol, paired infra and tamper checks passed; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
