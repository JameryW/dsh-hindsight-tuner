import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {freezeChoicePlan,evaluateChoice} from '../eval/trajectory-choice-rollout.mjs'
import {assessChoice,firstSelection} from '../eval/trajectory-choice.mjs'
import {checkRevenueFixture} from '../eval/trajectory-revenue-pack.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
const root=mkdtempSync(join(tmpdir(),'choice-')),h=x=>x.repeat(64),prior={schema:'dsh-hindsight-tuner/feedback-plan@1',seed:7271,heldout:Array.from({length:12},(_,i)=>({id:'old'+i,observed:{old:i}}))}
const plan=freezeChoicePlan(prior),result={schema:'dsh-hindsight-tuner/semantic-warm-start@1',final_state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3')},resultPath=join(root,'semantic.json'),planPath=join(root,'plan.json');writeFileSync(resultPath,JSON.stringify(result));writeFileSync(planPath,JSON.stringify(plan))
const i={kind:'local-semantic-checkpoint',semantic_arm:'targeted',semantic_result_sha256:fileSha(resultPath),state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3'),max_new_tokens:96,decode:'greedy',inference_threads:2,decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'}
const o=plan.heldout[0].observed,stale=plan.heldout[2].observed,swap=plan.heldout[1].observed
const choice=(o,decision,kind)=>JSON.stringify({decision,handle:o.evidenceMenu.find(x=>x.kind===kind)?.handle})
assert.equal(digest(plan.heldout[10].observed),digest(plan.heldout[11].observed))
assert.equal(digest(o.evidenceMenu),digest(stale.evidenceMenu))
assert.notEqual(o.evidenceMenu[0].kind,swap.evidenceMenu[0].kind)
assert.equal(o.evidenceMenu[0].handle,swap.evidenceMenu[0].handle)
const reuse=choice(o,'reuse','cache')
assert.equal(assessChoice(o,reuse,'typed').selectionCorrect,true)
assert.equal(assessChoice(stale,reuse,'typed').rejection,'stale-cache')
assert.equal(assessChoice(swap,reuse,'typed').rejection,'decision-handle-mismatch')
assert.equal(assessChoice(o,choice(o,'recompute','compute'),'typed').selectionCorrect,false)
assert.equal(assessChoice(o,choice(o,'recompute','compute'),'typed').projected.decision,'recompute')
assert.equal(assessChoice(o,JSON.stringify({decision:'reuse',handle:'another-session'}),'typed').rejection,'unknown-handle')
assert.equal(assessChoice(o,JSON.stringify({decision:'reuse',handle:o.evidenceMenu[0].handle,version:o.version}),'typed').rejection,'invalid-shape-or-menu')
assert.equal(assessChoice({...o,evidenceMenu:[...o.evidenceMenu,o.evidenceMenu[0]]},reuse,'typed').rejection,'invalid-shape-or-menu')
assert.equal(assessChoice(o,'null','typed').parsed,false)
const checker=join(root,'checker');(await import('node:fs')).mkdirSync(checker)
const rawRegistry=JSON.stringify(o,null,2)+'\n';writeFileSync(join(checker,'registry.json'),rawRegistry)
writeFileSync(join(checker,'result.json'),JSON.stringify(assessChoice(o,choice(o,'recompute','compute'),'typed').projected))
assert.equal(checkRevenueFixture(checker,digest(rawRegistry)),false)
writeFileSync(join(checker,'result.json'),JSON.stringify(assessChoice(o,reuse,'typed').projected))
assert.equal(checkRevenueFixture(checker,digest(rawRegistry)),true)
const tool=(name,args,id)=>({role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const raw=JSON.stringify(o,null,2)+'\n',read=tool('read_file',{path:'registry.json'},'r'),write=tool('write_file',{path:'result.json',content:reuse},'w'),ack=(id,content)=>({role:'tool',tool_call_id:id,content})
const d=(step,action,messages)=>({step,action,actionHash:digest(action),request:{messages}}),done={role:'assistant',content:'done',tool_calls:[]}
const cap={reason:'final',decisions:[d(1,read,[]),d(2,write,[ack('r',raw)]),d(3,done,[ack('w','Wrote result.json')])]}
assert.equal(firstSelection(cap,digest(raw),'typed').terminal,true)
assert.equal(firstSelection(cap,'wrong','typed').first.assessment,null)
assert.equal(firstSelection({...cap,decisions:[cap.decisions[0],cap.decisions[1],d(3,done,[ack('wrong','Wrote result.json')])]},digest(raw),'typed'),null)
assert.equal(firstSelection({...cap,reason:'max-steps'},digest(raw),'typed').terminal,false)
const again=tool('write_file',{path:'result.json',content:reuse},'w2')
const repeated={...cap,decisions:[cap.decisions[0],cap.decisions[1],d(3,again,[ack('w','Wrote result.json')]),d(4,done,[ack('w2','Wrote result.json')])]}
assert.equal(firstSelection(repeated,digest(raw),'typed').writes,2)
assert.equal(firstSelection(repeated,digest(raw),'typed').terminal,false)
const badRead=tool('read_file',{path:'registry.json'},'r2')
const reread={...cap,decisions:[cap.decisions[0],d(2,badRead,[ack('r',raw)]),d(3,write,[ack('r2','bad')]),d(4,done,[ack('w','Wrote result.json')])]}
assert.equal(firstSelection(reread,digest(raw),'typed').first.assessment,null)
let calls=0
const server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json');if(req.url==='/identity'){res.end(JSON.stringify(i));return}
 let raw='';for await(const b of req)raw+=b;const q=JSON.parse(raw),last=q.messages.at(-1),n=q.messages.length;calls++;let message,category='accepted-tool',name='none',path='none'
 if(last.role==='user'){message=tool('read_file',{path:'registry.json'},'call-'+n);name='read_file';path='registry'}
 else if(n===4){const obs=JSON.parse(last.content),v=expectedRevenueDecision(obs).expected,isTyped=q.messages[1].content.includes('Only these two fields');const kind={reuse:'cache',recompute:'compute',defer:'snapshot'}[v.decision];let content=isTyped?choice(obs,v.decision,kind):JSON.stringify(v);if(isTyped&&obs.cache?.version!==obs.version&&obs.cache&&obs.evidenceMenu[0].kind==='cache')content=choice(obs,'reuse','cache');message=tool('write_file',{path:'result.json',content},'call-'+n);name='write_file';path='result'}
 else{message=done;category='final-text'}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool:name,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const out=join(root,'rollout'),opts={out,planPath,planSha:fileSha(planPath),resultPath,resultSha:fileSha(resultPath),endpoint:'http://127.0.0.1:'+server.address().port,timeout:10000,requestTimeout:10000}
 await assert.rejects(evaluateChoice({...opts,planSha:h('a')}),/pin mismatch/)
 const partial=await evaluateChoice({...opts,maxNew:2});assert.equal(partial.attempted,2);let n=calls;await evaluateChoice({...opts,maxNew:0});assert.equal(calls,n)
 const s=await evaluateChoice(opts);assert.equal(s.rows.length,24);assert.equal(s.byArm.literal.delivery,12);assert.equal(s.byArm.typed.rawStrict,0);assert.equal(s.byArm.typed.selectionCorrect,11);assert.equal(s.byArm.typed.projectedChecker,11);assert.equal(s.byArm.typed.delivery,11);assert.equal(s.paired.selectionCorrect.loss,1);assert.equal(s.canary.typed.validVersionFlipA,false);assert.equal(s.canary.typed.validVersionFlipB,true);assert.equal(s.modelFreeComparator.correct,12)
 const f=join(out,'typed',s.rows.find(x=>x.arm==='typed').taskId,'diagnostics','step-2.json'),m=JSON.parse(readFileSync(f));m.actionHash=h('0');writeFileSync(f,JSON.stringify(m));await assert.rejects(evaluateChoice(opts),/sealed bytes mismatch/)
 console.log('typed choice: 24 actual scripted paired runner rows, unchanged raw checker, separate projection, stale and swapped handles, pending twins, resume and tamper; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
