import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {generateKeyPairSync} from 'node:crypto'
import {quorumGuardPin,quorumDestinationGuardCall} from '../eval/trajectory-group-destination-guard.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {freezeGuardQuorumPlan,runGuardQuorumProbe} from '../eval/trajectory-group-guard-quorum-probe.mjs'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const pins=Array.from({length:4},(_,i)=>({id:'replica-'+i,publicKey:generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}).publicKey})),group={id:'fixed-group',replicas:pins}
assert.ok(quorumGuardPin(group))
assert.equal(quorumGuardPin({...group,replicas:pins.slice(0,3)}),false)
assert.equal(quorumGuardPin({...group,replicas:[pins[0],pins[0],pins[2],pins[3]]}),false)
assert.equal(quorumGuardPin({...group,replicas:[pins[0],{...pins[1],publicKey:pins[0].publicKey},pins[2],pins[3]]}),false)
assert.equal(await quorumDestinationGuardCall(['same','same','same','same'],group,null,null,'inspect'),null)
const r=await runGuardQuorumProbe()
assert.equal(r.summary.passed,24)
assert.equal(r.summary.total,24)
assert.equal(r.summary.v34ObservedApplications,2)
assert.equal(r.summary.twoRollbackLimitApplications,2)
assert.equal(r.summary.oneDownProgress,1)
assert.deepEqual(r.summary.split,{oldVotes:2,newVotes:2,retry:'blocked'})
assert.equal(r.summary.blockedAckLeaks,0)
if(process.argv[2]){
 assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]&&process.argv.length===4)
 mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),freezeGuardQuorumPlan());atomicJson(join(process.argv[3],'fault-result.json'),r)
}
console.log('group guard quorum: '+JSON.stringify(r.summary)+'; no model')
const root=mkdtempSync(join(tmpdir(),'guard-quorum-group-gate-')),identity={kind:'scripted-guard-quorum-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managedFence:true,managedBootstrap:true,verifiedReads:true,witnessedReads:true,witnessAdmission:true,commitAdmission:true,effectAdmission:true,destinationEffects:true,destinationGuarded:true,guardQuorum:true})
 assert.equal(s.summary.guardReplicaAligned,96);assert.equal(s.summary.guardReplicaTransitions,208);assert.equal(s.summary.guardAligned,24);assert.equal(s.summary.guardTransitions,52);assert.equal(s.summary.lifetimeApplications,12);assert.equal(s.summary.effectReceipts,12);assert.equal(s.summary.commitAdmissions,8);assert.equal(s.summary.admissionCount,13);assert.equal(s.summary.enqueued,8);assert.equal(s.summary.destinations,24);assert.equal(s.summary.beforeDispatchBlocked,24);assert.equal(s.summary.finalVerified,11);assert.equal(s.summary.finalBlocked,13)
 assert.equal(s.summary.pendingBlocked,15);assert.equal(s.summary.checkpoints,13);assert.equal(s.summary.pendingCheckpointBlocked,5);assert.equal(s.summary.staleCurrent,0);assert.equal(s.summary.rawModelResults,0);assert.equal(s.summary.exhausted,1);assert.equal(s.summary.revoked,12)
 for(const x of s.rows)assert.equal(x.readCounts.finalVerified,x.delivered)
 if(process.argv[2]){
   atomicJson(join(process.argv[3],'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(process.argv[3],'runner-summary.json'),s)
 }
 console.log('guard-quorum group runner: '+JSON.stringify(s.summary)+'; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
