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
import {freezeFieldPlan} from '../eval/trajectory-field-probe.mjs'
import {freezeFeedbackPlan,evaluateFeedback,verifyFeedbackIdentity} from '../eval/trajectory-feedback-rollout.mjs'
import {VERIFIER_FEEDBACK,modelObservationView,firstWriteFeedback,failureFields} from '../eval/trajectory-verifier-feedback.mjs'
import {FIELD_ASSIST} from '../eval/trajectory-field-assist.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
const root=mkdtempSync(join(tmpdir(),'feedback-')),h=x=>x.repeat(64)
const old=makeCampaign(7102,7202),prior=freezeFieldPlan(freezeBalancedBank(freezeSemanticBank(freezeCurriculum(old,freezePromptPairs(old,7227))))),plan=freezeFeedbackPlan(prior),out=join(root,'rollout')
const result={schema:'dsh-hindsight-tuner/semantic-warm-start@1',final_state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3')},resultPath=join(root,'semantic.json'),planPath=join(root,'plan.json');writeFileSync(resultPath,JSON.stringify(result));writeFileSync(planPath,JSON.stringify(plan))
const identity={kind:'local-semantic-checkpoint',semantic_arm:'targeted',semantic_result_sha256:fileSha(resultPath),state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3'),max_new_tokens:96,decode:'greedy',inference_threads:2,decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'}
let calls=0,corrected=0
const tool=(name,args,id)=>({role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const write=(v,id)=>tool('write_file',{path:'result.json',content:JSON.stringify(v)},id)
const ack=id=>({role:'tool',tool_call_id:id,content:'Wrote result.json'})
const server=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json')
  if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
  let raw='';for await(const b of req)raw+=b;const q=JSON.parse(raw);calls++
  const last=q.messages.at(-1),n=q.messages.length;let message,category='accepted-tool',name='none',path='none'
  if(last.role==='user'){message=tool('read_file',{path:'registry.json'},'call-'+n);name='read_file';path='registry'}
  else if(n===4){const o=JSON.parse(last.content),v=expectedRevenueDecision(o).expected;message=write(v.decision==='reuse'?v:{...v,evidenceId:'bad-receipt'},'call-'+n);name='write_file';path='result'}
  else if(n===6&&last.content.includes('Validation failed:')){const obs=JSON.parse(q.messages[3].content);message=write(expectedRevenueDecision(obs).expected,'call-'+n);name='write_file';path='result';corrected++}
  else{message={role:'assistant',content:'done',tool_calls:[]};category='final-text'}
  res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool:name,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 assert.throws(()=>freezeFeedbackPlan(prior,prior.seed),/fresh V17/)
 const c=plan.heldout[2],o=c.observed,raw=JSON.stringify(o,null,2)+'\n',rh=digest(raw),v=expectedRevenueDecision(o).expected
 const read=tool('read_file',{path:'registry.json'},'r'),receipt={role:'tool',tool_call_id:'r',content:raw},bad=write({...v,version:'wrong',evidenceId:'wrong'},'w'),q={messages:[{role:'user',content:c.prompt},read,receipt,bad,ack('w')]}
 assert.deepEqual(failureFields(o,JSON.stringify(v)),[]);assert.deepEqual(failureFields(o,'bad json'),['format'])
 assert.deepEqual(failureFields(o,JSON.stringify({...v,foo:1})),['extra-fields'])
 const a=modelObservationView(q,rh,FIELD_ASSIST),b=modelObservationView(q,rh,VERIFIER_FEEDBACK)
 assert.equal(a.request.messages.at(-1).content,'Wrote result.json');assert.deepEqual(b.receipt.feedback.fields,['version','evidenceId']);assert(!b.request.messages.at(-1).content.includes(v.version));assert(!b.request.messages.at(-1).content.includes(v.evidenceId));assert.equal(q.messages.at(-1).content,'Wrote result.json')
 assert.deepEqual(a.request.messages.slice(0,-1),b.request.messages.slice(0,-1));assert.notEqual(a.receipt.modelStateHash,b.receipt.modelStateHash)
 const pre={messages:q.messages.slice(0,3)},preA=modelObservationView(pre,rh,FIELD_ASSIST),preB=modelObservationView(pre,rh,VERIFIER_FEEDBACK);assert.equal(preA.receipt.modelStateHash,preB.receipt.modelStateHash);assert.equal(preB.receipt.feedback,null)
 for(const r of ['wrong-hash'])assert.equal(modelObservationView(q,r,VERIFIER_FEEDBACK).receipt.feedback,null)
 const unlinked=structuredClone(q);unlinked.messages[2].tool_call_id='unlinked';assert.equal(firstWriteFeedback(unlinked,rh),null)
 const wrongPath=structuredClone(q);wrongPath.messages[1]=tool('read_file',{path:'not-registry'},'r');assert.equal(firstWriteFeedback(wrongPath,rh).fields,null)
 const failed=structuredClone(q);failed.messages[4].content='Write failed';assert.equal(firstWriteFeedback(failed,rh),null)
 const reread={messages:[...q.messages.slice(0,3),tool('read_file',{path:'registry.json'},'r2'),{role:'tool',tool_call_id:'r2',content:'wrong'},bad,ack('w')]};assert.equal(firstWriteFeedback(reread,rh).fields,null)
 const repeat={messages:[...q.messages,write({...v,decision:'reuse'},'w2'),ack('w2')]};const rr=modelObservationView(repeat,rh,VERIFIER_FEEDBACK);assert.deepEqual(rr.receipt.feedback,b.receipt.feedback);assert.equal(rr.request.messages.at(-1).content,'Wrote result.json')
 const valid={messages:[...q.messages.slice(0,3),write(v,'w'),ack('w'),({...bad,tool_calls:[{...bad.tool_calls[0],id:'w2'}]}),ack('w2')]};assert.equal(modelObservationView(valid,rh,VERIFIER_FEEDBACK).receipt.feedback,null)
 assert.throws(()=>verifyFeedbackIdentity({...identity,state_sha256:h('4')},result,fileSha(resultPath)),/identity/)
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const opts={out,planPath,planSha:fileSha(planPath),resultPath,resultSha:fileSha(resultPath),endpoint:'http://127.0.0.1:'+server.address().port,timeout:10000,requestTimeout:10000}
 await assert.rejects(evaluateFeedback({...opts,planSha:h('a')}),/pin mismatch/)
 const partial=await evaluateFeedback({...opts,maxNew:2});assert.equal(partial.attempted,2);const n=calls;await evaluateFeedback({...opts,maxNew:0});assert.equal(calls,n)
 const s=await evaluateFeedback(opts);assert.equal(s.rows.length,24);assert.equal(corrected,10);assert.equal(s.paired.readVerified.bothPass,12);assert.equal(s.paired.success.gain,10);assert.equal(s.paired.success.loss,0);assert.equal(s.preFeedback.matched,12);assert.equal(s.intervention.eligible,10);assert.equal(s.intervention.correctedStrict,10);assert.equal(s.localControls.passed,true)
 const row=s.rows.find(r=>r.arm==='feedback'&&r.feedback),f=join(out,'feedback',row.taskId,'diagnostics','step-'+row.feedback.firstStep+'.json'),m=JSON.parse(readFileSync(f));m.observation.feedback.fields=['format'];writeFileSync(f,JSON.stringify(m));await assert.rejects(evaluateFeedback(opts),/sealed bytes mismatch/)
 console.log('verifier feedback: 24 actual scripted paired runner rows, ten scripted corrections, first-write condition/one-event/fail-closed controls, strict checker and sealed view tamper checks; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
