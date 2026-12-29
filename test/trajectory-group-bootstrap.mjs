import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {freezeBootstrapPlan,runBootstrapProbe} from '../eval/trajectory-group-bootstrap-probe.mjs'
const r=await runBootstrapProbe()
assert.deepEqual(r.summary,{passed:24,total:24,hardCrashes:8,legacyEarlyEnqueues:1,managedEarlyEnqueues:0,managedPreActivationEffects:0})
if(process.argv[2]){
 assert.equal(process.argv[2],'--audit');assert(process.argv[3]&&process.argv.length===4)
 mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),freezeBootstrapPlan());atomicJson(join(process.argv[3],'fault-result.json'),r)
}
console.log('managed bootstrap: 24 actual process/HTTP schedules, 8 hard deaths; legacy pre-bootstrap enqueue 1, managed 0, effects before activation 0; no model')
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {episode} from '../eval/trajectory-prompt-diagnostic.mjs'
import {freezeOutboxRunnerPlan} from '../eval/trajectory-outbox-runner.mjs'
import {openAuthority} from '../eval/trajectory-publication-cas.mjs'
import {openRow} from '../eval/trajectory-row-journal.mjs'
import {digest} from '../eval/trajectory.mjs'
import {FIELD_ASSIST} from '../eval/trajectory-field-assist.mjs'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const root=mkdtempSync(join(tmpdir(),'managed-bootstrap-gate-')),identity={kind:'scripted-managed-bootstrap-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 // Actual matched gate path before activating the initial epoch.
 const c=freezeOutboxRunnerPlan().cases[0],members=['a:1','b:1','c:1'],keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),p=join(root,'blocked'),spec={schema:'dsh-hindsight-tuner/bootstrap-negative@1',identity,decode:96,maxSteps:4,timeout:10000,requestTimeout:10000,observationView:FIELD_ASSIST,executionGate:'outbox-delegate',groupPublication:true,managedBootstrap:true}
 await episode({p,c,spec,endpoint:'http://127.0.0.1:'+server.address().port,groupAuthority:{namespace:c.id,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed'}})
 const j=JSON.parse(readFileSync(join(p,'gate.json'),'utf8')),x=openRow(join(p,'row-context.json')),cap=x.captures[0]
 assert.equal(j.reason,'harness-blocked');assert.equal(j.committed,false);assert.equal(j.writes,0)
 assert.equal(j.events.filter(e=>e.verdict==='read').length,1);assert.equal(j.events.filter(e=>e.verdict==='enqueued').length,0)
 assert.ok(j.events.some(e=>e.verdict==='rejected'&&e.reason==='authority-enqueue-refused'));assert.equal(cap.reason,'harness-blocked')
 const a=openAuthority(join(p,'authority.sqlite'),{groupKeys:keys})
 try{const q=a.groupStatus();assert.equal(q.activeEpoch,null);assert.equal(q.outbox.length,0);assert.equal(a.current(),null)}finally{a.close()}
 if(process.argv[2])atomicJson(join(process.argv[3],'blocked-gate.json'),{schema:'dsh-hindsight-tuner/bootstrap-blocked-gate@1',read:1,enqueued:0,reason:j.reason,commitHash:x.commitHash,rawModelResult:false})
 console.log('pre-activation gate: actual scripted registry read, harness-blocked, zero enqueues; no model')
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managedFence:true,managedBootstrap:true})
 assert.deepEqual(s.summary,{enqueued:8,destinations:24,fullyDelivered:3,mixedTerminal:1,revokedEpisodes:4,delivered:11,exhausted:1,revoked:12,partialEpisodes:4,recoveries:2,rawModelResults:0,staleCurrent:0,fenceClaims:20,fenceRecoveries:5,bootstrapClaims:32,bootstrapRecoveries:8})
 assert.equal(s.rows.find(r=>r.mode==='before-ack').historical,1)
 assert.equal(s.rows.find(r=>r.mode==='before-claim').historical,0)
 if(process.argv[2]){
   atomicJson(join(process.argv[3],'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(process.argv[3],'runner-summary.json'),s)
 }
 console.log('managed bootstrap runner: 8 actual scripted gate enqueues after activation, 24 destinations; 32 bootstrap claims, 8 recovered faults; 20 subsequent fence claims, 5 recovered faults; 11 delivered, 1 exhausted, 12 revoked; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
