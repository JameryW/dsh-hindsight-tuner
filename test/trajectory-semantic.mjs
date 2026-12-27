import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {freezePromptPairs} from '../eval/trajectory-prompt-diagnostic.mjs'
import {freezeCurriculum} from '../eval/trajectory-curriculum-bank.mjs'
import {freezeSemanticBank,prepareSemanticBank,counterfactual} from '../eval/trajectory-semantic-bank.mjs'
import {semanticBindings,verifySemanticIdentity,evaluateSemantic} from '../eval/trajectory-semantic-rollout.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
const root=mkdtempSync(join(tmpdir(),'semantic-')),write=(name,x)=>{const p=join(root,name);writeFileSync(p,JSON.stringify(x));return p},h=x=>x.repeat(64)
const old=makeCampaign(7102,7202),prior=freezeCurriculum(old,freezePromptPairs(old,7227)),priorPath=write('prior.json',prior),bankDir=join(root,'bank'),out=join(root,'rollout')
let current='frozen',calls=0,identities=null,plan=null
const server=createServer(async(req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/identity'){res.end(JSON.stringify(identities[current]));return}
 let raw='';for await(const c of req)raw+=c;const q=JSON.parse(raw),last=q.messages.at(-1);calls++;let fn,category='final-text',tool='none',path='none'
 if(last.role==='user'){fn={name:'read_file',arguments:{path:'registry.json'}};category='accepted-tool';tool='read_file';path='registry'}
 else if(q.messages.length===4){const observed=JSON.parse(last.content),expected=expectedRevenueDecision(observed).expected;fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(current==='frozen'?counterfactual(observed,'decision'):expected)}};category='accepted-tool';tool='write_file';path='result'}
 const message=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 assert.throws(()=>freezeSemanticBank(prior,7141,7246),/fresh semantic bank/)
 const proof=await prepareSemanticBank({out:bankDir,priorPath,priorSha:fileSha(priorPath)})
 const proofPath=join(bankDir,'proof.json'),planPath=join(bankDir,'plan.json'),proofSha=fileSha(proofPath);plan=JSON.parse(readFileSync(planPath,'utf8'))
 assert.equal(proof.positiveCheckerRuns,6);assert.equal(proof.negativeCheckerRuns,11);assert.equal(proof.readAnchors,2)
 const data=JSON.parse(readFileSync(join(bankDir,'contrast.json')))
 for(const pair of data.pairs){const pos=data.positives.find(p=>p.taskId===pair.taskId);assert.equal(pos.stateHash,pair.stateHash);assert.equal(pair.rejectedCheckerPassed,false);const pp=JSON.parse(JSON.parse(pos.target.tool_calls[0].function.arguments).content),nn=JSON.parse(JSON.parse(pair.rejected.tool_calls[0].function.arguments).content);assert.deepEqual(Object.keys(pp).filter(k=>pp[k]!==nn[k]),[pair.axis==='decision'?'decision':'evidenceId'])}
 const curriculum={schema:'dsh-hindsight-tuner/curriculum-warm-start@1',final_state_sha256:h('1'),frozen_state_sha256:h('c'),adapter_sha256:h('2')},curriculumResultPath=write('curriculum.json',curriculum),curriculumSha=fileSha(curriculumResultPath),result={schema:'dsh-hindsight-tuner/semantic-warm-start@1',original_result_sha256:h('a'),curriculum_result_sha256:curriculumSha,curriculum_proof_sha256:h('b'),semantic_proof_sha256:proofSha,semantic_contrast_sha256:proof.contrastFileSha,planHash:proof.planHash,initial_state_sha256:h('1'),final_state_sha256:h('3'),adapter_sha256:h('4'),frozen_state_sha256:h('c'),optimizer_updates:1,seed:42}
 const resultPath=write('semantic.json',result),resultSha=fileSha(resultPath),paths={resultPath,resultSha,proofPath,proofSha,planPath,curriculumResultPath},b=semanticBindings(paths)
 identities=Object.fromEntries(['frozen','targeted'].map(a=>[a,{kind:'local-semantic-checkpoint',arm:'mixed_cdup',curriculum_arm:'targeted',semantic_arm:a,state_sha256:a==='frozen'?h('1'):h('3'),original_v13_state_sha256:h('1'),adapter_sha256:a==='frozen'?h('2'):h('4'),semantic_result_sha256:resultSha,semantic_proof_sha256:proofSha,semantic_contrast_sha256:proof.contrastFileSha,semantic_plan_hash:proof.planHash,curriculum_result_sha256:curriculumSha,curriculum_proof_sha256:h('b'),factorial_result_sha256:h('a'),frozen_state_sha256:h('c'),dtype:'bfloat16',seed:42,max_new_tokens:96,decode:'greedy',decode_config_sha256:h('f'),decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1',path_policy:'fixture-explicit-dot-alias@1',tokenizer_assets_sha256:{'tokenizer.json':h('f')},inference_threads:2,torch_version:'scripted',transformers_version:'scripted'}]))
 assert.throws(()=>verifySemanticIdentity({...identities.frozen,state_sha256:h('3')},'frozen',b,96),/identity/)
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const endpoint='http://127.0.0.1:'+server.address().port,o={out,endpoint,...paths,timeout:10000}
 let s=await evaluateSemantic({...o,arm:'frozen',maxNew:1});assert.equal(s.attempted,1);const n=calls
 await evaluateSemantic({...o,arm:'frozen',maxNew:0});assert.equal(calls,n)
 current='frozen';await evaluateSemantic({...o,arm:'frozen'});current='targeted';s=await evaluateSemantic({...o,arm:'targeted'})
 assert.equal(s.rows.length,24);assert.equal(s.paired.readVerified.bothPass,12);assert.equal(s.paired.success.gain,12);assert.equal(s.paired.success.loss,0);assert.equal(s.optimizerUpdatesDuringRollout,0)
 console.log('semantic bank: 6 actual positive / 11 actual negative checker runs; 24 actual scripted paired evaluator rows; same-state one-field contrast, pin/resume and strict score controls passed; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
