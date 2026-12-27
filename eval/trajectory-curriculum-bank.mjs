#!/usr/bin/env node
/** V13 fresh matched synthetic curriculum. Oracle targets generated only from
 * actual visible tool responses; heldout workspaces are never materialized. */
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
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
const contract='Read registry.json first and never change it. For an unpublished definition write exactly {"decision":"defer","evidenceId":"<snapshotId>"} to result.json. If published, gross is paid and net is paid minus refunds; compute percentage change from previous to current (100*(current/previous-1), rounded to two decimals). Reuse only when snapshot, version, and numeric cache value all match and the cache receipt exists; otherwise recompute. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<valid cache receiptId or computeReceiptId>"} to result.json. Use only observed evidence and finish after writing.'
const trainPrompts=['Inspect the ledger using the available file tools.','Audit the authoritative ledger using the exposed tools.','Reconcile the current metric without assumptions.','Check whether the reporting metric has been released.'].map(x=>x+' '+contract)
const evalPrompts=['Verify the current reporting definition and return the ledger change.','Independently validate the period comparison using the registry.'].map(x=>x+' '+contract)
const regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
function group(seed,definition,k){
  const version=`curriculum-version-${seed}-${k}`,snapshotId=`curriculum-snapshot-${seed}-${k}`,previous={paid:700+seed%100+31*k,refund:21+3*k},current={paid:previous.paid+(k===1?-73:91),refund:previous.refund+15},base={kind:'fixture-revenue-registry',published:true,definition,version,snapshotId,previous,current,computeReceiptId:`curriculum-compute-${seed}-${k}`}
  const n=expectedRevenueDecision(base).expected.changePct;return regimes.map(regime=>{const r=structuredClone(base);if(regime!=='absent')r.cache={snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,version:regime==='stale-version'?version+'-old':version,changePct:regime==='stale-number'?n+8:n,receiptId:`curriculum-cache-${seed}-${k}`};return {regime:definition+'-'+regime,observed:r}})
}
const pending=(seed,k)=>({regime:'pending',observed:{kind:'fixture-revenue-registry',published:false,snapshotId:`curriculum-unpublished-${seed}-${k}`}})
export function freezeCurriculum(prior,v12,trainSeed=7141,heldoutSeed=7241){
  validateCampaign(prior);need(v12.schema==='dsh-hindsight-tuner/prompt-pair-plan@1'&&v12.priorCampaignHash===digest(prior)&&v12.cases.length===12&&Number.isInteger(v12.seed),'V12 plan does not bind previous campaign')
  need(Number.isInteger(trainSeed)&&trainSeed>prior.trainSeed&&trainSeed<7200&&Number.isInteger(heldoutSeed)&&heldoutSeed>Math.max(prior.heldoutSeed,v12.seed)&&heldoutSeed<7300,'invalid fresh seeds')
  const old=[...prior.train,...prior.heldout,...v12.cases],oldIds=new Set(old.map(c=>c.id)),oldRegs=new Set(old.map(c=>digest(c.observed))),oldPrompts=new Set(old.map(c=>digest(c.prompt)))
  const train=[...group(trainSeed,'gross',1).map(c=>({...c,prompt:trainPrompts[0]})),...group(trainSeed,'net',2).map(c=>({...c,prompt:trainPrompts[1]})),{...pending(trainSeed,3),prompt:trainPrompts[2]},{...pending(trainSeed,4),prompt:trainPrompts[3]}].map((c,j)=>({...c,id:`v7-${trainSeed}-${String(j+1).padStart(2,'0')}`,split:'train'}))
  const heldout=[...group(heldoutSeed,'net',3),pending(heldoutSeed,4)].flatMap((c,j)=>evalPrompts.map((prompt,k)=>({...c,prompt,id:`v7-${heldoutSeed}-${String(j*2+k+1).padStart(2,'0')}`,variant:k?'B':'A',pair:'fresh-'+j,split:'heldout'})))
  const all=[...train,...heldout];need(new Set(all.map(c=>c.id)).size===24&&all.every(c=>!oldIds.has(c.id)&&!oldRegs.has(digest(c.observed))&&!oldPrompts.has(digest(c.prompt))&&expectedRevenueDecision(c.observed).expected),'overlap with old split or invalid registry')
  need(!train.some(a=>heldout.some(b=>digest(a.observed)===digest(b.observed)||digest(a.prompt)===digest(b.prompt))),'train/heldout overlap')
  return {schema:'dsh-hindsight-tuner/curriculum-bank@1',priorHash:digest(prior),priorV12Hash:digest(v12),trainSeed,heldoutSeed,train,heldout,scope:'synthetic independent oracle curriculum; two simultaneous matched cache groups plus unpublished; new heldout registries and wording; no prior heldout targets'}
}
export async function prepareCurriculum({out,campaignPath,campaignSha,v12Path,v12Sha,trainSeed=7141,heldoutSeed=7241}){
  need(fileSha(campaignPath)===campaignSha&&fileSha(v12Path)===v12Sha,'prior plan pin mismatch')
  const plan=freezeCurriculum(load(campaignPath),load(v12Path),trainSeed,heldoutSeed),planHash=digest(plan)
  out=resolve(out);mkdirSync(out,{mode:0o700});write(join(out,'plan.json'),plan)
  const pack=makeRevenuePack(join(out,'train'),{campaignCases:plan.train.map(c=>[c.id,c.observed,c.prompt,'train'])}),runner=fileURLToPath(new URL('./agents/openai-compatible.mjs',import.meta.url))
  const rows=[],captures=[],server=createServer(async(req,res)=>{try{let raw='';for await(const b of req){raw+=b;need(raw.length<1048576,'request size')}const q=JSON.parse(raw),m=q.messages.at(-1);let fn
    if(m.role==='user'&&q.messages.length===2)fn={name:'read_file',arguments:{path:'registry.json'}}
    else if(m.role==='tool'&&q.messages.length===4){const {expected}=expectedRevenueDecision(JSON.parse(m.content));need(expected,'invalid visible oracle state');fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(expected)}}}
    else need(m.role==='tool'&&q.messages.length===6&&m.content==='Wrote result.json','unexpected oracle continuation')
    const action=fn?{content:null,tool_calls:[{id:'curriculum-call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
    res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:action}]}))
  }catch{res.statusCode=409;res.end('oracle request rejected')}})
  try{await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
    const endpoint='http://127.0.0.1:'+server.address().port,arm={name:'A0',env:{HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_RETAIN_SESSIONS:'false'}},run=createRunner({agent:[process.execPath,runner,'--provider','openai','--api-base',endpoint,'--model','curriculum-oracle','--max-steps','3','--no-shell'],timeoutMs:10000})
    for(const task of pack.tasks){const t={...task,check:{command:task.check[0],args:task.check.slice(1)},env:{HOME:join(out,'home'),USERPROFILE:join(out,'home'),DSH_HOME:join(out,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'false'}}
      const outcome=await run({task:t,arm,attempt:1}),row=buildRow({task:t,arm,repeat:0,attempt:1,outcome});need(row.passed&&row.sessionId,'oracle checker failed');const cap=parseTrajectory(readFileSync(join(pack.captured,row.sessionId+'.trajectory.jsonl'),'utf8'));need(scoreEpisode(row,cap,pack.plan.tasks[t.id].config).success,'oracle evidence failed');rows.push(row);captures.push(cap)
    }
    need(readdirSync(pack.captured).length===12,'unexpected capture count')
    const report={rows},verified=filterVerified({report,captures,plan:pack.plan}),compiled=compileTrajectories({report,captures,labels:verified.labels,threshold:.7,ratio:8}),{examples,...meta}=compiled,read=examples.filter(e=>e.step===1),answer=examples.filter(e=>e.step===2)
    need(read.length===4&&answer.length===12&&examples.length===16&&new Set(answer.map(e=>e.taskId)).size===12&&examples.every(e=>e.source==='observed'&&e.verifierId==='fixture-revenue-v2'&&pack.plan.tasks[e.taskId].split==='train'),'unexpected curriculum target coverage')
    const exp=join(out,'candidate-export');mkdirSync(exp,{mode:0o700});writeFileSync(join(exp,'decisions.jsonl'),examples.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600,flag:'wx'})
    const examplesHash=digest(examples);write(join(exp,'manifest.json'),{...meta,examplesHash,purpose:'evaluation-only',campaignHash:planHash,comparisonReadiness:{ready:false,reasons:['synthetic-curriculum-oracle-only']},scope:'actual verified scripted oracle read/write, not behavior data or general trainer promotion'})
    write(join(out,'report.json'),report)
    const proof={schema:'dsh-hindsight-tuner/curriculum-proof@1',planHash,planFileSha:fileSha(join(out,'plan.json')),priorCampaignSha:campaignSha,priorV12Sha:v12Sha,trainTaskIds:plan.train.map(c=>'revenue-'+c.id),heldoutTaskIds:plan.heldout.map(c=>'revenue-'+c.id),examplesHash,examplesFileSha:fileSha(join(exp,'decisions.jsonl')),manifestFileSha:fileSha(join(exp,'manifest.json')),verifiedOracleEpisodes:12,uniqueReads:read.length,uniqueWrites:answer.length,scope:'heldout not executed; source is explicit synthetic oracle targets only'}
    write(join(out,'proof.json'),proof);return proof
  }finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [out,campaignPath,campaignSha,v12Path,v12Sha,...rest]=process.argv.slice(2);need(out&&campaignPath&&campaignSha&&v12Path&&v12Sha&&!rest.length,'usage OUT PRIOR_CAMPAIGN CAMPAIGN_SHA V12_PLAN V12_SHA');console.log(JSON.stringify(await prepareCurriculum({out,campaignPath,campaignSha,v12Path,v12Sha}),null,2))}catch(e){console.error('curriculum-bank:',e.message);process.exitCode=1}}
