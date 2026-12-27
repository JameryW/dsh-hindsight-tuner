import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {freezePromptPairs} from '../eval/trajectory-prompt-diagnostic.mjs'
import {freezeCurriculum} from '../eval/trajectory-curriculum-bank.mjs'
import {freezeSemanticBank} from '../eval/trajectory-semantic-bank.mjs'
import {freezeBalancedBank,prepareBalancedBank,balancedCounterfactual} from '../eval/trajectory-balanced-bank.mjs'
import {balancedBindings,verifyBalancedIdentity,evaluateBalanced,localControlGate} from '../eval/trajectory-balanced-rollout.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
const root=mkdtempSync(join(tmpdir(),'semantic-')),write=(name,x)=>{const p=join(root,name);writeFileSync(p,JSON.stringify(x));return p},h=x=>x.repeat(64)
const old=makeCampaign(7102,7202),prior=freezeSemanticBank(freezeCurriculum(old,freezePromptPairs(old,7227))),priorPath=write('prior.json',prior),bankDir=join(root,'bank'),out=join(root,'rollout')
let current='frozen',calls=0,identities=null,plan=null
const server=createServer(async(req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/identity'){res.end(JSON.stringify(identities[current]));return}
 let raw='';for await(const c of req)raw+=c;const q=JSON.parse(raw),last=q.messages.at(-1);calls++;let fn,category='final-text',tool='none',path='none'
 if(last.role==='user'){fn={name:'read_file',arguments:{path:'registry.json'}};category='accepted-tool';tool='read_file';path='registry'}
 else if(q.messages.length===4){const observed=JSON.parse(last.content),expected=expectedRevenueDecision(observed).expected;fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(current==='frozen'&&expected.decision!=='reuse'?balancedCounterfactual(observed,'decision'):expected)}};category='accepted-tool';tool='write_file';path='result'}
 const message=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 assert.throws(()=>freezeBalancedBank(prior,7146,7251),/fresh balanced bank/)
 const proof=await prepareBalancedBank({out:bankDir,priorPath,priorSha:fileSha(priorPath)})
 const proofPath=join(bankDir,'proof.json'),planPath=join(bankDir,'plan.json'),proofSha=fileSha(proofPath);plan=JSON.parse(readFileSync(planPath,'utf8'))
 assert.equal(proof.positiveCheckerRuns,12);assert.equal(proof.negativeCheckerRuns,24);assert.equal(proof.readAnchors,4)
 const data=JSON.parse(readFileSync(join(bankDir,'contrast.json')))
 for(const pair of data.pairs){const pos=data.positives.find(p=>p.taskId===pair.taskId);assert.equal(pos.stateHash,pair.stateHash);assert.equal(pair.rejectedCheckerPassed,false);const pp=JSON.parse(JSON.parse(pos.target.tool_calls[0].function.arguments).content),nn=JSON.parse(JSON.parse(pair.rejected.tool_calls[0].function.arguments).content);assert.deepEqual(Object.keys(pp).filter(k=>pp[k]!==nn[k]),[pair.axis==='decision'?'decision':pair.axis==='receipt'?'evidenceId':'changePct'])}
 const semantic={schema:'dsh-hindsight-tuner/semantic-warm-start@1',final_state_sha256:h('1'),frozen_state_sha256:h('c'),adapter_sha256:h('2')},semanticResultPath=write('semantic.json',semantic),semanticSha=fileSha(semanticResultPath),result={schema:'dsh-hindsight-tuner/balanced-warm-start@1',original_result_sha256:h('a'),curriculum_result_sha256:h('b'),curriculum_proof_sha256:h('d'),semantic_result_sha256:semanticSha,semantic_proof_sha256:h('e'),balanced_proof_sha256:proofSha,balanced_contrast_sha256:proof.contrastFileSha,planHash:proof.planHash,initial_state_sha256:h('1'),final_state_sha256:h('3'),adapter_sha256:h('4'),frozen_state_sha256:h('c'),optimizer_updates:1,seed:42}
 const resultPath=write('balanced.json',result),resultSha=fileSha(resultPath),paths={resultPath,resultSha,proofPath,proofSha,planPath,semanticResultPath},b=balancedBindings(paths)
 identities=Object.fromEntries(['frozen','targeted'].map(a=>[a,{kind:'local-balanced-checkpoint',arm:'mixed_cdup',curriculum_arm:'targeted',semantic_arm:'targeted',balanced_arm:a,state_sha256:a==='frozen'?h('1'):h('3'),original_v14_state_sha256:h('1'),adapter_sha256:a==='frozen'?h('2'):h('4'),balanced_result_sha256:resultSha,balanced_proof_sha256:proofSha,balanced_contrast_sha256:proof.contrastFileSha,balanced_plan_hash:proof.planHash,semantic_result_sha256:semanticSha,semantic_proof_sha256:h('e'),curriculum_result_sha256:h('b'),curriculum_proof_sha256:h('d'),factorial_result_sha256:h('a'),frozen_state_sha256:h('c'),dtype:'bfloat16',seed:42,max_new_tokens:96,decode:'greedy',decode_config_sha256:h('f'),decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1',path_policy:'fixture-explicit-dot-alias@1',tokenizer_assets_sha256:{'tokenizer.json':h('f')},inference_threads:2,torch_version:'scripted',transformers_version:'scripted'}]))
 assert.throws(()=>verifyBalancedIdentity({...identities.frozen,state_sha256:h('3')},'frozen',b,96),/identity/)
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const endpoint='http://127.0.0.1:'+server.address().port,o={out,endpoint,...paths,timeout:10000}
 let s=await evaluateBalanced({...o,arm:'frozen',maxNew:1});assert.equal(s.attempted,1);const n=calls
 await evaluateBalanced({...o,arm:'frozen',maxNew:0});assert.equal(calls,n)
 current='frozen';await evaluateBalanced({...o,arm:'frozen'});current='targeted';s=await evaluateBalanced({...o,arm:'targeted'})
 assert.equal(s.rows.length,24);assert.equal(s.paired.readVerified.bothPass,12);assert.equal(s.paired.success.gain,10);assert.equal(s.paired.success.loss,0);assert.equal(s.optimizerUpdatesDuringRollout,0);assert.equal(s.localControlGate.localControlsPassed,true);const regressed=s.rows.map(r=>({...r}));regressed.find(r=>r.arm==='targeted'&&r.regime==='net-valid').success=false;assert.equal(localControlGate(regressed,s).checks.validCache2of2,false);assert.equal(localControlGate(regressed,s).localControlsPassed,false)
 console.log('balanced bank: 12 actual positive / 24 actual negative checker runs; 24 actual scripted paired evaluator rows; numeric/decision/receipt, pin/resume and positive-control gate passed; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
