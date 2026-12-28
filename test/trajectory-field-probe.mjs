import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {freezePromptPairs} from '../eval/trajectory-prompt-diagnostic.mjs'
import {freezeCurriculum} from '../eval/trajectory-curriculum-bank.mjs'
import {freezeSemanticBank} from '../eval/trajectory-semantic-bank.mjs'
import {freezeBalancedBank} from '../eval/trajectory-balanced-bank.mjs'
import {freezeFieldPlan,prepareFieldProbes,evaluateField,verifyFieldIdentity,alternatives} from '../eval/trajectory-field-probe.mjs'
import {observedView,FIELD_ASSIST,deriveArithmetic} from '../eval/trajectory-field-assist.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
const root=mkdtempSync(join(tmpdir(),'field-probe-')),h=x=>x.repeat(64)
const old=makeCampaign(7102,7202),prior=freezeBalancedBank(freezeSemanticBank(freezeCurriculum(old,freezePromptPairs(old,7227)))),plan=freezeFieldPlan(prior),p=join(root,'probes'),out=join(root,'rollout')
const result={schema:'dsh-hindsight-tuner/semantic-warm-start@1',final_state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3')},resultPath=join(root,'semantic.json');writeFileSync(resultPath,JSON.stringify(result))
const identity={kind:'local-semantic-checkpoint',semantic_arm:'targeted',semantic_result_sha256:fileSha(resultPath),state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3'),max_new_tokens:96,decode:'greedy',inference_threads:2,decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1',field_probes:'conditional-first-divergence@1'}
let calls=0,probes=0,assisted=0
const server=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json')
  if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
  let raw='';for await(const b of req)raw+=b;const q=JSON.parse(raw)
  if(req.url==='/field-probe'){probes++;res.end(JSON.stringify({schema:'conditional-first-divergence@1',writeStateHash:q.write.stateHash,finishStateHash:q.finish.stateHash,pairs:q.write.pairs.map(x=>({axis:x.axis,margin:1})),writeEosLogProb:-1,finishEosLogProb:-2,finishMargin:1}));return}
  calls++;let fn,category='final-text',tool='none',path='none';const last=q.messages.at(-1)
  if(last.role==='user'){fn={name:'read_file',arguments:{path:'registry.json'}};category='accepted-tool';tool='read_file';path='registry'}
  else if(q.messages.length===4){
    const obs=JSON.parse(last.content),derived=obs.fixtureComputed
    if(derived){assisted++;assert.deepEqual(derived,deriveArithmetic(obs))}
    const correct=expectedRevenueDecision(obs).expected,bad=!derived&&obs.published&&correct.decision==='recompute'
    fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(bad?alternatives(obs).version:correct)}};category='accepted-tool';tool='write_file';path='result'
  }
  const message=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
  res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 assert.throws(()=>freezeFieldPlan(prior,prior.heldoutSeed),/fresh V16/)
 const c=plan.heldout[0],raw=JSON.stringify(c.observed,null,2)+'\n',read={id:'read',type:'function',function:{name:'read_file',arguments:'{"path":"registry.json"}'}},q={messages:[{role:'user',content:'inspect'},{role:'assistant',content:null,tool_calls:[read]},{role:'tool',tool_call_id:'read',content:raw}]}
 const same=observedView(q,digest(raw),'none');assert.deepEqual(same.request,q);assert.equal(same.receipt.modelStateHash,same.receipt.rawStateHash)
 const assist=observedView(q,digest(raw),FIELD_ASSIST);assert.equal(assist.receipt.augmented,1);assert.notEqual(assist.receipt.modelStateHash,assist.receipt.rawStateHash);assert.equal(q.messages[2].content,raw)
 assert.equal(observedView(q,h('b'),FIELD_ASSIST).receipt.augmented,0)
 const forged=structuredClone(q);forged.messages[1].tool_calls[0].function.name='write_file';assert.equal(observedView(forged,digest(raw),FIELD_ASSIST).receipt.augmented,0)
 const unlinked=structuredClone(q);unlinked.messages[2].tool_call_id='other';assert.equal(observedView(unlinked,digest(raw),FIELD_ASSIST).receipt.augmented,0)
 const premature={messages:[{role:'user',content:raw}]};assert.equal(observedView(premature,digest(raw),FIELD_ASSIST).receipt.augmented,0)
 const pending=plan.heldout.at(-1).observed;assert.equal(deriveArithmetic(pending),null)
 assert.deepEqual(Object.keys(deriveArithmetic(c.observed)),['previousRevenue','currentRevenue','percentChange','cacheChecks'])
 assert.equal(deriveArithmetic(c.observed).cacheChecks.numericMatches,true)
 for(const x of plan.heldout.filter(c=>c.regime==='net-stale-number'))assert.equal(deriveArithmetic(x.observed).cacheChecks.numericMatches,false)
 const data=await prepareFieldProbes(p,plan);assert.equal(data.positiveRunnerChecks,12);assert.equal(data.negativeDirectChecks,42);assert.equal(data.probes.length,12)
 assert.throws(()=>verifyFieldIdentity({...identity,state_sha256:h('4')},result,fileSha(resultPath)),/identity/)
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const planPath=join(p,'plan.json'),probesPath=join(p,'probes.json'),opts={out,planPath,planSha:fileSha(planPath),probesPath,probesSha:fileSha(probesPath),resultPath,resultSha:fileSha(resultPath),endpoint:'http://127.0.0.1:'+server.address().port,timeout:10000,requestTimeout:10000}
 await assert.rejects(evaluateField({...opts,planSha:h('a')}),/pin mismatch/)
 const first=await evaluateField({...opts,maxNew:2});assert.equal(first.attempted,2);const n=calls;await evaluateField({...opts,maxNew:0});assert.equal(n,calls);assert.equal(probes,12)
 const s=await evaluateField(opts);assert.equal(s.rows.length,24);assert.equal(probes,12);assert.equal(assisted,10);assert.equal(s.paired.readVerified.bothPass,12);assert.equal(s.paired.success.gain,8);assert.equal(s.paired.success.loss,0);assert.equal(s.optimizerUpdates,0)
 const row=s.rows.find(r=>r.arm==='assist'&&r.regime==='net-valid'),file=join(out,'assist',row.taskId,'diagnostics','step-2.json'),m=JSON.parse(readFileSync(file));m.observation.modelStateHash=h('0');writeFileSync(file,JSON.stringify(m))
 await assert.rejects(evaluateField(opts),/sealed bytes mismatch/)
 console.log('field probes: 12 actual oracle runner checks, 42 direct negative checker checks, 24 scripted matched evaluator rows; sealed observation-view binding and resume; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
