#!/usr/bin/env node
/** Materialize only frozen heldout fixtures, execute deterministic oracle
 * read/write through the real runner, export unique teacher-forcing targets.
 * This is not behavior-policy generation or a task-success eval of a model. */
import {createServer} from 'node:http'
import {mkdirSync,readFileSync,writeFileSync,readdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createRunner} from './ab.mjs'
import {buildRow} from './harness.mjs'
import {digest,parseTrajectory,compileTrajectories} from './trajectory.mjs'
import {fileSha} from './trajectory-row-journal.mjs'
import {validateCampaign,filterVerified} from './trajectory-collect.mjs'
import {makeRevenuePack} from './trajectory-revenue-pack.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {scoreEpisode} from './trajectory-rollout.mjs'
const need=(ok,msg)=>{if(!ok)throw Error(msg)}
const write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
const runner=fileURLToPath(new URL('./agents/openai-compatible.mjs',import.meta.url))
export async function prepareHoldout({campaignPath,campaignHash,out}){
  const campaign=JSON.parse(readFileSync(campaignPath,'utf8'));validateCampaign(campaign)
  need(/^[a-f0-9]{64}$/.test(campaignHash)&&digest(campaign)===campaignHash,'frozen campaign hash mismatch')
  const campaignFileSha=fileSha(campaignPath)
  out=resolve(out);mkdirSync(out,{mode:0o700});const pack=makeRevenuePack(join(out,'heldout'),{campaignCases:campaign.heldout.map(c=>[c.id,c.observed,c.prompt,'heldout'])})
  const rows=[],captures=[];const server=createServer(async(req,res)=>{
    try{let raw='';for await(const b of req){raw+=b;need(raw.length<1048576,'oversize request')}
      const q=JSON.parse(raw),m=q.messages.at(-1);let fn
      if(m.role==='user'&&q.messages.length===2)fn={name:'read_file',arguments:{path:'registry.json'}}
      else if(m.role==='tool'&&q.messages.length===4){const {expected}=expectedRevenueDecision(JSON.parse(m.content));need(expected,'no visible oracle target');fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}}}
      else need(m.role==='tool'&&q.messages.length===6&&m.content==='Wrote result.json','unexpected oracle continuation')
      const action=fn?{content:null,tool_calls:[{id:`holdout-call-${q.messages.length}`,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
      res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:action}]}))
    }catch{res.statusCode=409;res.end('oracle request rejected')}
  })
  try{
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
    const endpoint=`http://127.0.0.1:${server.address().port}`,arm={name:'A0',env:{HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_RETAIN_SESSIONS:'false'}}
    const run=createRunner({agent:[process.execPath,runner,'--provider','openai','--api-base',endpoint,'--model','factorial-heldout-oracle','--max-steps','3','--no-shell'],timeoutMs:10000})
    for(const task of pack.tasks){
      const t={...task,check:{command:task.check[0],args:task.check.slice(1)},env:{HOME:join(out,'home'),USERPROFILE:join(out,'home'),DSH_HOME:join(out,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'false'}}
      const outcome=await run({task:t,arm,attempt:1});const row=buildRow({task:t,arm,repeat:0,attempt:1,outcome})
      need(row.passed&&row.sessionId,'heldout oracle checker did not pass')
      const cap=parseTrajectory(readFileSync(join(pack.captured,`${row.sessionId}.trajectory.jsonl`),'utf8'))
      need(scoreEpisode(row,cap,pack.plan.tasks[t.id].config).success,'heldout oracle evidence missing');rows.push(row);captures.push(cap)
    }
    need(readdirSync(pack.captured).length===rows.length,'unexpected heldout capture')
    // The original plan stays heldout. A private rendering-only copy admits
    // verified turns into the existing exporter; the output never has training
    // purpose. This is independent oracle teacher-forcing, not on-policy.
    const renderPlan=structuredClone(pack.plan);for(const t of Object.values(renderPlan.tasks))t.split='train'
    const report={rows},verified=filterVerified({report,captures,plan:renderPlan}),compiled=compileTrajectories({report,captures,labels:verified.labels,threshold:.7,ratio:8})
    const {examples,...meta}=compiled,heldoutTaskIds=campaign.heldout.map(c=>`revenue-${c.id}`),trainTaskIds=campaign.train.map(c=>`revenue-${c.id}`)
    need(heldoutTaskIds.every(id=>examples.some(e=>e.taskId===id))&&examples.every(e=>heldoutTaskIds.includes(e.taskId)&&e.source==='observed'),'heldout oracle target coverage mismatch')
    need(fileSha(campaignPath)===campaignFileSha,'frozen campaign changed')
    const exp=join(out,'candidate-export');mkdirSync(exp,{mode:0o700});writeFileSync(join(exp,'decisions.jsonl'),examples.map(x=>JSON.stringify(x)).join('\n')+'\n',{mode:0o600,flag:'wx'})
    const examplesHash=digest(examples);write(join(exp,'manifest.json'),{...meta,examplesHash,purpose:'evaluation-only',campaignHash,comparisonReadiness:{ready:false,reasons:['heldout-oracle-evaluation-only']},scope:'independent heldout oracle teacher-forcing only'})
    write(join(out,'report.json'),report)
    const proof={schema:'dsh-hindsight-tuner/factorial-split@1',campaignHash,campaignFileSha,trainTaskIds,heldoutTaskIds,holdoutExamplesHash:examplesHash,holdoutEpisodes:rows.length,holdoutUniqueDecisions:examples.length,scope:'frozen heldout oracle execution, no behavior-model rollout'}
    write(join(out,'split-proof.json'),proof);return proof
  }finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{
  const a=process.argv.slice(2),o={};need(a.length===6,'required --campaign PATH --campaign-hash SHA --out NEW_DIR')
  for(let i=0;i<a.length;i+=2){need(['--campaign','--campaign-hash','--out'].includes(a[i])&&!Object.hasOwn(o,a[i]),'invalid argument');o[a[i]]=a[i+1]}
  console.log(JSON.stringify(await prepareHoldout({campaignPath:o['--campaign'],campaignHash:o['--campaign-hash'],out:o['--out']}),null,2))
}catch(e){console.error('factorial-holdout:',e.message);process.exitCode=1}}
