import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {freezePromptPairs} from '../eval/trajectory-prompt-diagnostic.mjs'
import {freezeCurriculum,prepareCurriculum} from '../eval/trajectory-curriculum-bank.mjs'
import {curriculumBindings,verifyCurriculumIdentity,evaluateCurriculum,compareCurriculum} from '../eval/trajectory-curriculum-rollout.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
const root=mkdtempSync(join(tmpdir(),'curriculum-')),write=(name,x)=>{const p=join(root,name);writeFileSync(p,JSON.stringify(x));return p},h=x=>x.repeat(64)
const prior=makeCampaign(7102,7202),v12=freezePromptPairs(prior,7227),campaignPath=write('prior.json',prior),v12Path=write('v12.json',v12),bankDir=join(root,'bank'),out=join(root,'rollout')
let current='frozen',calls=0,identities=null,plan=null
const server=createServer(async(req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/identity'){res.end(JSON.stringify(identities[current]));return}
 let raw='';for await(const c of req)raw+=c;const q=JSON.parse(raw),last=q.messages.at(-1);calls++;let fn,category='final-text',tool='none',path='none'
 if(last.role==='user'){if(current==='frozen'&&q.messages[1].content===plan.heldout[0].prompt){category='disallowed-tool';tool='other';path='missing-or-nonstring'}else{fn={name:'read_file',arguments:{path:'registry.json'}};category='accepted-tool';tool='read_file';path='registry'}}
 else if(q.messages.length===4){fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expectedRevenueDecision(JSON.parse(last.content)).expected)}};category='accepted-tool';tool='write_file';path='result'}
 const message=fn?{content:null,tool_calls:[{id:'call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:category==='disallowed-tool'?'[invalid generation]':'done',tool_calls:[]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 assert.throws(()=>freezeCurriculum(prior,v12,7102,7241),/fresh seeds/)
 const proof=await prepareCurriculum({out:bankDir,campaignPath,campaignSha:fileSha(campaignPath),v12Path,v12Sha:fileSha(v12Path)})
 const proofPath=join(bankDir,'proof.json'),planPath=join(bankDir,'plan.json'),proofSha=fileSha(proofPath);plan=JSON.parse(readFileSync(planPath,'utf8'));assert.equal(proof.verifiedOracleEpisodes,12);assert.equal(proof.uniqueReads,4);assert.equal(proof.uniqueWrites,12);assert.ok(!existsSync(join(bankDir,'heldout')))
 const trainIds=new Set(proof.trainTaskIds),examples=readFileSync(join(bankDir,'candidate-export','decisions.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
 assert.ok(examples.every(r=>trainIds.has(r.taskId)));assert.equal(examples.length,16)
 for(const g of [plan.train.slice(0,5),plan.train.slice(5,10)]){const registry=g.map(c=>{const {cache,...r}=c.observed;return digest(r)});assert.equal(new Set(registry).size,1);assert.equal(expectedRevenueDecision(g[0].observed).expected.decision,'reuse');assert.ok(g.slice(1).every(c=>expectedRevenueDecision(c.observed).expected.decision==='recompute'))}
 const original={schema:'dsh-hindsight-tuner/factorial-experiment@1',model:{dtype:'bfloat16',frozen_state_sha256:h('c')},plan_sha256:h('b'),source_data_sha256:h('a'),holdout_data_sha256:h('d'),arms:{mixed_cdup:{final_state_sha256:h('1'),adapter_sha256:h('2')}}}
 const originalResultPath=write('original.json',original),originalSha=fileSha(originalResultPath),result={schema:'dsh-hindsight-tuner/curriculum-warm-start@1',original_result_sha256:originalSha,original_plan_sha256:original.plan_sha256,proof_sha256:proofSha,planHash:proof.planHash,source_data_sha256:h('e'),initial_state_sha256:h('1'),final_state_sha256:h('3'),adapter_sha256:h('4'),frozen_state_sha256:h('c'),optimizer_updates:1,seed:42}
 const resultPath=write('warm.json',result),resultSha=fileSha(resultPath),paths={resultPath,resultSha,proofPath,proofSha,planPath,originalResultPath},b=curriculumBindings(paths)
 identities=Object.fromEntries(['frozen','targeted'].map(a=>[a,{kind:'local-curriculum-checkpoint',arm:'mixed_cdup',curriculum_arm:a,state_sha256:a==='frozen'?h('1'):h('3'),original_state_sha256:h('1'),adapter_sha256:a==='frozen'?h('2'):h('4'),curriculum_result_sha256:resultSha,curriculum_proof_sha256:proofSha,curriculum_data_sha256:h('e'),curriculum_plan_hash:proof.planHash,factorial_result_sha256:originalSha,plan_sha256:h('b'),source_data_sha256:h('a'),holdout_data_sha256:h('d'),frozen_state_sha256:h('c'),dtype:'bfloat16',seed:42,max_new_tokens:96,decode:'greedy',decode_config_sha256:h('f'),decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1',path_policy:'fixture-explicit-dot-alias@1',tokenizer_assets_sha256:{'tokenizer.json':h('f')},inference_threads:2,torch_version:'scripted',transformers_version:'scripted'}]))
 assert.throws(()=>verifyCurriculumIdentity({...identities.frozen,state_sha256:h('3')},'frozen',b,96),/identity/)
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const endpoint='http://127.0.0.1:'+server.address().port,o={out,endpoint,...paths,timeout:10000}
 let s=await evaluateCurriculum({...o,arm:'frozen',maxNew:1});assert.equal(s.attempted,1);const n=calls
 await evaluateCurriculum({...o,arm:'frozen',maxNew:0});assert.equal(calls,n)
 current='frozen';await evaluateCurriculum({...o,arm:'frozen'});current='targeted';s=await evaluateCurriculum({...o,arm:'targeted'})
 assert.equal(s.rows.length,24);assert.equal(s.paired.readVerified.gain,6);assert.equal(s.paired.success.gain,6);assert.equal(s.paired.success.loss,0);assert.equal(s.optimizerUpdatesDuringRollout,0)
 const bad=s.rows.map(r=>({...r}));bad[0].infrastructureFailure=true;assert.equal(compareCurriculum(bad,plan).paired.success.delta,null)
 console.log('curriculum bank: 12 actual oracle checker rows, 4 read/12 write unique targets; 24 actual paired scripted runner rows, no model; split/resume/checkpoint/paired contracts passed')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
