import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {evaluate,compareRows,localEndpoint,rolloutCases} from '../eval/trajectory-rollout.mjs'
import {expectedRevenueDecision} from '../eval/trajectory-revenue-fixture.mjs'
const root=mkdtempSync(join(tmpdir(),'rollout-test-')),servers=[]
async function policy(arm){const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;const q=JSON.parse(raw);const last=q.messages.at(-1);let call=null
 if(last.role==='user')call=arm==='baseline'?{name:'write_file',arguments:{path:'result.json',content:JSON.stringify({decision:'defer',evidenceId:'rollout-42-pending'})}}:{name:'read_file',arguments:{path:'registry.json'}}
 else if(last.role==='tool'&&last.content.startsWith('{')){const registry=JSON.parse(last.content),{expected}=expectedRevenueDecision(registry);if(arm==='baseline'&&registry.published)expected.evidenceId='stale';if(arm==='uniform'&&registry.definition==='net'&&expected.changePct<0)expected.changePct=20;call={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}}}
 res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:call?{content:null,tool_calls:[{id:`call-${q.messages.length}`,type:'function',function:{name:call.name,arguments:JSON.stringify(call.arguments)}}]}:{content:'done',tool_calls:[]}}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}}))});servers.push(server);await new Promise(ok=>server.listen(0,'127.0.0.1',ok));return `http://127.0.0.1:${server.address().port}`}
try{const endpoints={};for(const a of ['baseline','uniform','cdup'])endpoints[a]=await policy(a);const s=await evaluate({out:join(root,'run'),seed:42,endpoints,timeout:15000});console.log(JSON.stringify({arms:s.arms,paired:s.paired},null,2));assert.equal(s.rows.length,18);assert.deepEqual(Object.values(s.arms).map(a=>a.successes),[0,5,6]);assert.equal(s.arms.baseline.checkerPasses,2);assert.equal(s.arms.baseline.evidencePasses,0);assert.equal(s.paired.cdup_vs_uniform.gain,1);assert.equal(s.paired.cdup_vs_uniform.loss,0);assert.equal(s.policyIdentities,null);assert.deepEqual(rolloutCases(42)[0][1],rolloutCases(42)[1][1]);assert.throws(()=>compareRows(s.rows.slice(1),s.rows.filter(r=>r.arm==='cdup').map(r=>r.taskId)),/missing/);assert.throws(()=>localEndpoint('https://example.com'),/loopback/);console.log('rollout integration: 18 actual synthetic workspace episodes; mock policies only')}
finally{for(const server of servers)await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
