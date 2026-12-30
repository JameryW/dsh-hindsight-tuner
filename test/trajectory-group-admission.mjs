import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {freezeAdmissionPlan,runGroupAdmissionProbe} from '../eval/trajectory-group-admission-probe.mjs'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const r=await runGroupAdmissionProbe()
assert.deepEqual(r.summary,{passed:22,total:22,hardCrashes:7,restores:5,v29RollbackAccepted:1,sameEpochOutOfScopeAccepted:1,admissions:35,blockedAdmissions:10,blockedReads:2,blockedResultLeaks:0})
for(const row of r.rows.filter(x=>x.weakAccepted))assert.ok(row.events.some(e=>e.kind==='read'&&e.status==='blocked'))
if(process.argv[2]){
 assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]&&process.argv.length===4)
 mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),freezeAdmissionPlan());atomicJson(join(process.argv[3],'fault-result.json'),r)
}
console.log('group epoch admission: '+JSON.stringify(r.summary)+'; no model')
const root=mkdtempSync(join(tmpdir(),'admitted-group-gate-')),identity={kind:'scripted-epoch-admission-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managedFence:true,managedBootstrap:true,verifiedReads:true,witnessedReads:true,witnessAdmission:true})
 assert.equal(s.summary.admissionCount,13);assert.equal(s.summary.enqueued,8);assert.equal(s.summary.destinations,24);assert.equal(s.summary.beforeDispatchBlocked,24);assert.equal(s.summary.finalVerified,11);assert.equal(s.summary.finalBlocked,13)
 assert.equal(s.summary.pendingBlocked,15);assert.equal(s.summary.checkpoints,13);assert.equal(s.summary.pendingCheckpointBlocked,5);assert.equal(s.summary.staleCurrent,0);assert.equal(s.summary.rawModelResults,0);assert.equal(s.summary.exhausted,1);assert.equal(s.summary.revoked,12)
 for(const x of s.rows)assert.equal(x.readCounts.finalVerified,x.delivered)
 if(process.argv[2]){
   atomicJson(join(process.argv[3],'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(process.argv[3],'runner-summary.json'),s)
 }
 console.log('admitted group runner: '+JSON.stringify(s.summary)+'; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
