import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {freezeGatePlan,evaluateGate} from '../eval/trajectory-gate-rollout.mjs'
import {createRevenueGate,gateConfig,resolveRevenue} from '../eval/trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
import {digest} from '../eval/trajectory.mjs'
import {fileSha} from '../eval/trajectory-row-journal.mjs'
const root=mkdtempSync(join(tmpdir(),'gate-')),h=x=>x.repeat(64),prior={schema:'dsh-hindsight-tuner/choice-plan@1',seed:7281,heldout:Array.from({length:12},(_,i)=>({id:'old'+i,observed:{old:i}}))}
const plan=freezeGatePlan(prior),result={schema:'dsh-hindsight-tuner/semantic-warm-start@1',final_state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3')},resultPath=join(root,'semantic.json'),planPath=join(root,'plan.json');writeFileSync(resultPath,JSON.stringify(result));writeFileSync(planPath,JSON.stringify(plan))
const i={kind:'local-semantic-checkpoint',semantic_arm:'targeted',semantic_result_sha256:fileSha(resultPath),state_sha256:h('1'),adapter_sha256:h('2'),frozen_state_sha256:h('3'),max_new_tokens:96,decode:'greedy',inference_threads:2,decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'}
const tool=(name,args,id)=>({role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const write=(v,id)=>tool('write_file',{path:'result.json',content:JSON.stringify(v)},id),read=tool('read_file',{path:'registry.json'},'read'),done={role:'assistant',content:'done',tool_calls:[]}
for(const c of plan.heldout)assert.deepEqual(resolveRevenue(c.observed),expectedRevenueDecision(c.observed).expected)
assert.equal(digest(plan.heldout[6].observed),digest(plan.heldout[7].observed))
assert.throws(()=>resolveRevenue({...plan.heldout[6].observed,version:'hidden'}),/pending payload/)
let num=0
function make(mode='guard',c=plan.heldout[0]){
 const dir=join(root,'direct-'+num++),pack=join(dir,'pack'),captureDir=join(pack,'captures'),taskId='revenue-'+c.id,rootDir=join(pack,'workspaces',taskId),raw=JSON.stringify(c.observed,null,2)+'\n';mkdirSync(captureDir,{recursive:true});mkdirSync(rootDir,{recursive:true});writeFileSync(join(rootDir,'registry.json'),raw)
 const opts={config:gateConfig(mode,taskId,digest(raw),digest(c.prompt)),rootDir,captureDir,sessionId:'eval-test',prompt:c.prompt,provider:'openai',allowShell:false,memoryActive:false,recordExecution:true}
 const g=createRevenueGate(opts),turn=(step,action,executeRead=async()=>raw)=>g.turn({step,action,executeRead})
 return {g,turn,dir,rootDir,raw,opts,result:join(rootDir,'result.json')}
}
const o=plan.heldout[0].observed,good=resolveRevenue(o),bad={...good,decision:'recompute',evidenceId:o.computeReceiptId}
try{
 let z=make();assert.equal((await z.turn(1,write(good,'w'))).terminal,'harness-blocked');assert(!existsSync(z.result))
 z=make();await z.turn(1,read);assert.equal((await z.turn(2,write(bad,'w'))).terminal,null);assert(!existsSync(z.result));assert.equal((await z.turn(3,write(good,'w2'))).terminal,'harness-committed');assert.deepEqual(JSON.parse(readFileSync(z.result)),good);z.g.finish('harness-committed')
 z=make();await z.turn(1,read);await z.turn(2,write(bad,'w'));assert.equal((await z.turn(3,write({...bad},'w2'))).terminal,'harness-blocked');assert(!existsSync(z.result))
 z=make();await z.turn(1,read);await z.turn(2,write(bad,'w'));assert.equal((await z.turn(3,write({...good,evidenceId:'not-current'},'w2'))).terminal,'harness-blocked');assert(!existsSync(z.result))
 z=make();await z.turn(1,read);writeFileSync(join(z.rootDir,'registry.json'),JSON.stringify({...o,version:'new'}));assert.equal((await z.turn(2,write(good,'w'))).terminal,'harness-blocked');assert(!existsSync(z.result))
 z=make();assert.equal((await z.turn(1,read,async()=>'{bad read}')).terminal,'harness-blocked');assert(!existsSync(z.result))
 z=make();await z.turn(1,read);assert.equal((await z.turn(2,tool('read_file',{path:'registry.json'},'r2'))).terminal,'harness-blocked')
 z=make();let touched=0;assert.equal((await z.turn(1,{...read,tool_calls:[...read.tool_calls,...write(good,'w').tool_calls]},async()=>{touched++;return z.raw})).terminal,'harness-blocked');assert.equal(touched,0);assert(!existsSync(z.result))
 z=make();assert.equal((await z.turn(1,tool('edit_file',{path:'registry.json',target:'a',replacement:'b'},'e'))).terminal,'harness-blocked');assert.equal(readFileSync(join(z.rootDir,'registry.json'),'utf8'),z.raw)
 z=make();await z.turn(1,read);writeFileSync(z.result,'existing');assert.equal((await z.turn(2,write(good,'w'))).terminal,'harness-blocked');assert.equal(readFileSync(z.result,'utf8'),'existing')
 z=make('delegate');assert.throws(()=>createRevenueGate({...z.opts,allowShell:true}),/no-shell/);assert.throws(()=>createRevenueGate({...z.opts,prompt:'other'}),/exact/);assert.equal((await z.turn(1,read)).terminal,'harness-committed');assert.deepEqual(JSON.parse(readFileSync(z.result)),good)
}catch(e){rmSync(root,{recursive:true,force:true});throw e}
let calls=0
const server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json');if(req.url==='/identity'){res.end(JSON.stringify(i));return}
 let raw='';for await(const b of req)raw+=b;const q=JSON.parse(raw),last=q.messages.at(-1),n=q.messages.length;calls++;let message,category='accepted-tool',name='none',path='none'
 if(last.role==='user'){message=tool('read_file',{path:'registry.json'},'call-'+n);name='read_file';path='registry'}
 else if(n===4){const o=JSON.parse(last.content),v=expectedRevenueDecision(o).expected;let a=v;if(o.published&&o.cache?.version!==o.version&&o.cache)a={...v,decision:'reuse',evidenceId:o.cache.receiptId};else if(v.decision==='reuse')a={...v,decision:'recompute',evidenceId:o.computeReceiptId};message=write(a,'call-'+n);name='write_file';path='result'}
 else if(last.content.startsWith('Refused by revenue gate:')){const o=JSON.parse(q.messages[3].content),v=expectedRevenueDecision(o).expected;message=write(o.cache&&o.cache.version!==o.version?{...v,decision:'reuse',evidenceId:o.cache.receiptId}:v,'call-'+n);name='write_file';path='result'}
 else{message=done;category='final-text'}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool:name,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const out=join(root,'rollout'),opts={out,planPath,planSha:fileSha(planPath),resultPath,resultSha:fileSha(resultPath),endpoint:'http://127.0.0.1:'+server.address().port,timeout:10000,requestTimeout:10000}
 await assert.rejects(evaluateGate({...opts,planSha:h('a')}),/pin mismatch/)
 const partial=await evaluateGate({...opts,maxNew:3});assert.equal(partial.attempted,3);const n=calls;await evaluateGate({...opts,maxNew:0});assert.equal(calls,n)
 const s=await evaluateGate(opts);assert.equal(s.rows.length,24);assert.equal(s.byArm.baseline.delivery,5);assert.equal(s.byArm.baseline.wrongFile,3);assert.equal(s.byArm.guard.delivery,7);assert.equal(s.byArm.guard.wrongFile,0);assert.equal(s.byArm.guard.rawStrict,0);assert.equal(s.byArm.delegate.delivery,8);assert.equal(s.byArm.delegate.harnessCommit,8);assert.equal(s.byArm.delegate.modelCommit,0);assert.equal(s.byArm.delegate.executedWrite,0);assert.equal(s.initial.matched,8);assert.equal(s.localControls.delegateAll8,true)
 const g=s.rows.find(r=>r.arm==='guard'&&r.regime==='stale-version');assert.equal(g.exists,false);assert.deepEqual(g.reasons,['incorrect-decision-or-evidence','duplicate-write'])
 const f=join(out,'delegate',s.rows.find(x=>x.arm==='delegate').taskId,'gate.json'),m=JSON.parse(readFileSync(f));m.committed=false;writeFileSync(f,JSON.stringify(m));await assert.rejects(evaluateGate(opts),/artifact hash mismatch/)
 console.log('revenue execution gate: 24 actual scripted runner rows; pre-write reject, guarded correction, duplicate budget, independent checker, delegated actor, resume and sealed journal tamper; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
