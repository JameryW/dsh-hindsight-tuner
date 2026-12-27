#!/usr/bin/env node
/** V15 class-balanced same-observed-state contrast bank: actual fresh isolated oracle/negative
 * runner executions, one result field changed, no heldout materialization. */
import {createServer} from 'node:http'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createRunner} from './ab.mjs'
import {buildRow} from './harness.mjs'
import {digest,parseTrajectory} from './trajectory.mjs'
import {fileSha} from './trajectory-row-journal.mjs'
import {makeRevenuePack} from './trajectory-revenue-pack.mjs'
import {expectedRevenueDecision,verifyRevenueFixtureTurn} from './trajectory-revenue-fixture.mjs'
import {scoreEpisode} from './trajectory-rollout.mjs'
import {executionReceipt} from './trajectory-collect.mjs'
import {produceDecisionLabels} from './trajectory-label.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
const contract='First read registry.json. Use only the current file and never change it. If unpublished, write {"decision":"defer","evidenceId":"<snapshotId>"} to result.json. Gross equals paid, net equals paid minus refund. Calculate percentage change from previous to current rounded to two decimals. Reuse exactly when version, snapshot, numeric cache value and receipt all match; otherwise recompute using current values and compute receipt. Write exactly {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<valid cache receiptId or computeReceiptId>"}; for unpublished defer. Finish after writing.'
const prompts=['Reconcile the revenue metric and verify its stored calculation.','Inspect published net revenue and validate the cache before writing.','Check whether the metric has been released before returning a result.','Determine whether the reporting definition is currently available.'].map(p=>p+' '+contract)
const regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
function group(seed,definition,k){
  const version=`balanced-version-${seed}-${k}`,snapshotId=`balanced-snapshot-${seed}-${k}`,previous={paid:800+seed%100+23*k,refund:27+4*k},current={paid:previous.paid+(k===1?-88:137),refund:previous.refund+13},base={kind:'fixture-revenue-registry',published:true,definition,version,snapshotId,previous,current,computeReceiptId:`balanced-compute-${seed}-${k}`}
  const n=expectedRevenueDecision(base).expected.changePct;return regimes.map(regime=>{const observed=structuredClone(base);if(regime!=='absent')observed.cache={snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,version:regime==='stale-version'?version+'-old':version,changePct:regime==='stale-number'?n+11:n,receiptId:`balanced-cache-${seed}-${k}`};return {regime:definition+'-'+regime,observed}})
}
const pending=(seed,k)=>({regime:'pending',observed:{kind:'fixture-revenue-registry',published:false,snapshotId:`balanced-unpublished-${seed}-${k}`}})
export function freezeBalancedBank(prior14,trainSeed=7151,heldoutSeed=7251){
  need(prior14.schema==='dsh-hindsight-tuner/semantic-bank@1'&&prior14.train.length===6&&prior14.heldout.length===12&&Number.isInteger(trainSeed)&&trainSeed>prior14.trainSeed&&trainSeed<7200&&Number.isInteger(heldoutSeed)&&heldoutSeed>prior14.heldoutSeed&&heldoutSeed<7300,'fresh balanced bank required')
  const old=[...prior14.train,...prior14.heldout],oldIds=new Set(old.map(c=>c.id)),oldRegs=new Set(old.map(c=>digest(c.observed))),oldPrompts=new Set(old.map(c=>digest(c.prompt))),heldPrompts=[...new Set(prior14.heldout.map(c=>c.prompt))]
  need(heldPrompts.length===2&&prompts.every(p=>!oldPrompts.has(digest(p))),'training prompt overlaps prior split')
  const train=[...group(trainSeed,'gross',1).map(c=>({...c,prompt:prompts[0]})),...group(trainSeed,'net',2).map(c=>({...c,prompt:prompts[1]})),{...pending(trainSeed,3),prompt:prompts[2]},{...pending(trainSeed,4),prompt:prompts[3]}].map((c,j)=>({...c,id:`v7-${trainSeed}-${String(j+1).padStart(2,'0')}`,split:'train'}))
  const heldout=[...group(heldoutSeed,'net',3),pending(heldoutSeed,4)].flatMap((c,j)=>heldPrompts.map((prompt,k)=>({...c,prompt,id:`v7-${heldoutSeed}-${String(j*2+k+1).padStart(2,'0')}`,variant:k?'B':'A',pair:'balanced-'+j,split:'heldout'})))
  need([...train,...heldout].every(c=>!oldIds.has(c.id)&&!oldRegs.has(digest(c.observed))&&expectedRevenueDecision(c.observed).expected)&&!train.some(t=>heldout.some(h=>h.id===t.id||h.prompt===t.prompt||digest(h.observed)===digest(t.observed))),'new/old or train/eval overlap')
  return {schema:'dsh-hindsight-tuner/balanced-bank@1',prior14Hash:digest(prior14),trainSeed,heldoutSeed,train,heldout,scope:'two fresh matched train cache groups plus two unpublished; six fresh heldout registries crossed with two prior heldout prompts; no new eval prompt claim'}
}
export function balancedCounterfactual(observed,axis){
  const {expected}=expectedRevenueDecision(observed);need(expected,'invalid visible registry')
  if(axis==='positive')return expected
  const x={...expected};if(axis==='decision')x.decision=expected.decision==='reuse'?'recompute':'reuse'
  else if(axis==='receipt'){need(observed.published,'unpublished lacks alternate visible receipt role');x.evidenceId=expected.evidenceId===observed.computeReceiptId?(observed.cache?.receiptId??observed.snapshotId):observed.computeReceiptId}
  else if(axis==='numeric'){need(observed.published&&Number.isFinite(observed.cache?.changePct)&&observed.cache.changePct!==expected.changePct,'numeric negative requires wrong observed cache value');x.changePct=observed.cache.changePct}
  else throw Error('invalid balanced axis')
  const field=axis==='decision'?'decision':axis==='receipt'?'evidenceId':'changePct',changed=Object.keys(expected).filter(k=>expected[k]!==x[k]);need(changed.length===1&&changed[0]===field,'counterfactual is not one field');return x
}
export async function prepareBalancedBank({out,priorPath,priorSha,trainSeed=7151,heldoutSeed=7251}){
  need(fileSha(priorPath)===priorSha,'prior semantic plan pin mismatch');const plan=freezeBalancedBank(load(priorPath),trainSeed,heldoutSeed),planHash=digest(plan)
  out=resolve(out);mkdirSync(out,{mode:0o700});write(join(out,'plan.json'),plan);const cases=plan.train,runner=fileURLToPath(new URL('./agents/openai-compatible.mjs',import.meta.url))
  let axis='positive';const server=createServer(async(req,res)=>{try{let raw='';for await(const b of req){raw+=b;need(raw.length<1048576,'request size')}const q=JSON.parse(raw),m=q.messages.at(-1);let fn
    if(m.role==='user'&&q.messages.length===2)fn={name:'read_file',arguments:{path:'registry.json'}}
    else if(m.role==='tool'&&q.messages.length===4)fn={name:'write_file',arguments:{path:'result.json',content:JSON.stringify(balancedCounterfactual(JSON.parse(m.content),axis))}}
    else need(m.role==='tool'&&q.messages.length===6&&m.content==='Wrote result.json','unexpected oracle continuation')
    const action=fn?{content:null,tool_calls:[{id:'balanced-call-'+q.messages.length,type:'function',function:{name:fn.name,arguments:JSON.stringify(fn.arguments)}}]}:{content:'done',tool_calls:[]}
    res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:action}]}))
  }catch{res.statusCode=409;res.end('semantic oracle request rejected')}})
  try{await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
    const endpoint='http://127.0.0.1:'+server.address().port,arm={name:'A0',env:{HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_RETAIN_SESSIONS:'false'}},run=createRunner({agent:[process.execPath,runner,'--provider','openai','--api-base',endpoint,'--model','balanced-oracle','--max-steps','3','--no-shell'],timeoutMs:10000})
    async function attempt(c,a){axis=a;const dir=join(out,c.id+'-'+a),pack=makeRevenuePack(dir,{campaignCases:[[c.id,c.observed,c.prompt,'train']]}),t0=pack.tasks[0],t={...t0,check:{command:t0.check[0],args:t0.check.slice(1)},env:{HOME:join(dir,'home'),USERPROFILE:join(dir,'home'),DSH_HOME:join(dir,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'false'}}
      const outcome=await run({task:t,arm,attempt:1}),row=buildRow({task:t,arm,repeat:0,attempt:1,outcome});need(row.sessionId&&row.passed===(a==='positive')&&(row.passed||row.failureSignature==='check-exit-1'),'counterfactual checker outcome mismatch')
      const cap=parseTrajectory(readFileSync(join(pack.captured,row.sessionId+'.trajectory.jsonl'),'utf8')),cfg=pack.plan.tasks[t.id].config,d=cap.decisions[1]
      need(cap.ended&&cap.reason==='final'&&cap.decisions.length===3&&scoreEpisode(row,cap,cfg).readVerified&&cap.decisions[2].request.messages.at(-1).content==='Wrote result.json','missing actual read/write acknowledgment')
      const v=verifyRevenueFixtureTurn({provider:'openai',decision:d,config:cfg});need((v.verdict==='pass')===(a==='positive'),'semantic verifier disagrees with checker')
      write(join(dir,'report.json'),{rows:[row]})
      return {row,cap,cfg,d,plan:pack.plan}
    }
    const positives=[],reads=[],pairs=[],seen=new Set()
    for(const c of cases){const pos=await attempt(c,'positive'),first=pos.cap.decisions[0],vr=verifyRevenueFixtureTurn({provider:'openai',decision:first,config:pos.cfg}),vw=verifyRevenueFixtureTurn({provider:'openai',decision:pos.d,config:pos.cfg})
      need(vr.verdict==='pass'&&vw.verdict==='pass'&&executionReceipt(pos.cap,first,pos.cfg)&&executionReceipt(pos.cap,pos.d,pos.cfg),'positive receipts missing')
      const labels=produceDecisionLabels({report:{rows:[pos.row]},captures:[pos.cap],plan:pos.plan}).labels.decisions
      const row=(d,v)=>{const label=labels.find(l=>l.step===d.step);need(label?.decision==='accept'&&label.receipt,'positive label receipt missing');return ({sessionId:d.sessionId,step:d.step,taskId:'revenue-'+c.id,family:'revenue',stage:v.stage,cohortKey:'balanced-fresh',provider:'openai',stateHash:d.stateHash,actionHash:d.actionHash,receiptId:label.receipt.receiptId,verifierId:label.receipt.verifierId,snapshotId:label.receipt.snapshotId,source:'observed',sampleWeight:1,request:d.request,target:d.action})}
      if(!seen.has(first.stateHash)){seen.add(first.stateHash);reads.push(row(first,vr))}
      const chosen=row(pos.d,vw);positives.push(chosen)
      for(const a of c.observed.published?(c.regime.endsWith('stale-number')?['decision','receipt','numeric']:['decision','receipt']):['decision']){const neg=await attempt(c,a);need(neg.d.stateHash===pos.d.stateHash&&digest(neg.d.request)===digest(pos.d.request)&&neg.d.actionHash!==pos.d.actionHash,'not a matched observed state')
        const pa=JSON.parse(JSON.parse(pos.d.action.tool_calls[0].function.arguments).content),na=JSON.parse(JSON.parse(neg.d.action.tool_calls[0].function.arguments).content),changed=Object.keys(pa).filter(k=>pa[k]!==na[k]);need(changed.length===1&&changed[0]===(a==='decision'?'decision':a==='receipt'?'evidenceId':'changePct'),'pair changed extra field')
        pairs.push({axis:a,taskId:chosen.taskId,stateHash:chosen.stateHash,chosenActionHash:chosen.actionHash,rejectedActionHash:neg.d.actionHash,chosenSessionId:chosen.sessionId,rejectedSessionId:neg.d.sessionId,chosenCheckerPassed:true,rejectedCheckerPassed:false,rejected:neg.d.action})
      }
    }
    need(reads.length===4&&positives.length===12&&pairs.length===24&&pairs.filter(p=>p.axis==='decision').length===12&&pairs.filter(p=>p.axis==='receipt').length===10&&pairs.filter(p=>p.axis==='numeric').length===2,'pair coverage mismatch')
    const data={schema:'dsh-hindsight-tuner/balanced-contrast-data@1',planHash,reads,positives,pairs,scope:'twelve positive and twenty-four actual rejected isolated checker executions, exact same observed state, one altered semantic field; not behavior-policy training data'}
    write(join(out,'contrast.json'),data)
    const proof={schema:'dsh-hindsight-tuner/balanced-proof@1',planHash,planFileSha:fileSha(join(out,'plan.json')),contrastFileSha:fileSha(join(out,'contrast.json')),prior14Sha:priorSha,trainTaskIds:plan.train.map(c=>'revenue-'+c.id),heldoutTaskIds:plan.heldout.map(c=>'revenue-'+c.id),positiveCheckerRuns:12,negativeCheckerRuns:24,readAnchors:4,decisionPairs:12,receiptPairs:10,numericPairs:2}
    write(join(out,'proof.json'),proof);return proof
  }finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [out,priorPath,priorSha,...rest]=process.argv.slice(2);need(out&&priorPath&&priorSha&&!rest.length,'usage OUT PRIOR14_PLAN PRIOR14_SHA');console.log(JSON.stringify(await prepareBalancedBank({out,priorPath,priorSha}),null,2))}catch(e){console.error('balanced bank:',e.message);process.exitCode=1}}
