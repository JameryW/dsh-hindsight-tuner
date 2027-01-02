/** Optional local V14 recorded-proposal extraction. Does not download weights,
 * invoke a model, or recover missing captures. The export is a synthetic
 * benchmark artifact; no final outcome or later feedback enters the router. */
import {readFileSync,readdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {digest} from './trajectory.mjs'
import {openRow,fileSha,atomicJson} from './trajectory-row-journal.mjs'
import {runWitnessRouting} from './trajectory-witness-routing.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8'))
const IDs={frozen:'f1c77b803f7151f30fb19e588d11cf6e7c31fdffbcada97ab0906f3fa9aba07c',targeted:'7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39'}
const RUNS={frozen:'434fbbc3a92a45fdaaa47a7c52ae3226d7705baebb3d2176f00cd88ced70d4e4',targeted:'3320b63709defa087ff6991963eff78b842bb907826f4aef977ef5bff29f38f8'}
const exact=(x,k)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===k.slice().sort().join(',')
function oneCall(action,name){
 if(action.content!==null&&action.content!=='')return null
 if(!Array.isArray(action.tool_calls)||action.tool_calls.length!==1)return null
 const c=action.tool_calls[0];if(c.type!=='function'||c.function.name!==name)return null
 try{return JSON.parse(c.function.arguments)}catch{return null}
}
function firstProposal(d){
 const args=oneCall(d.action,'write_file')
 if(!exact(args,['path','content'])||!['result.json','./result.json'].includes(args.path)||typeof args.content!=='string')return null
 try{const x=JSON.parse(args.content);return x&&typeof x==='object'&&!Array.isArray(x)?x:null}catch{return null}
}
export function prepareRecorded(root){
 const policy=Object.keys(IDs),armRuns=Object.fromEntries(policy.map(a=>[a,load(join(root,a,'arm-run.json'))]))
 for(const a of policy)need(digest(armRuns[a])===RUNS[a]&&armRuns[a].identity.state_sha256===IDs[a]&&armRuns[a].identity.max_new_tokens===96,'unexpected frozen policy identity')
 const ids=policy.map(a=>readdirSync(join(root,a)).filter(n=>/^revenue-v7-7246-\d\d$/.test(n)).sort())
 need(ids[0].length===12&&digest(ids[0])===digest(ids[1]),'unmatched recorded cohort')
 const cases=ids[0].map(id=>{
   const proposals=policy.map(a=>{
    const x=openRow(join(root,a,id,'row-context.json')),raw=readFileSync(join(x.workspace,'registry.json'),'utf8')
    need(x.context.runHash===RUNS[a]&&x.context.split==='heldout'&&digest(raw)===x.context.registryHash&&x.captures.length===1&&x.captureErrors.length===0,'unverified row')
    const c=x.captures[0],d=c.decisions[1],read=c.decisions[0],p=oneCall(read.action,'read_file')
    need(c.ended&&!c.header.hinted&&c.header.provider==='openai'&&p&&['registry.json','./registry.json'].includes(p.path)&&exact(p,['path']),'unverified read action')
    const event=c.executions?.find(e=>e.step===1&&e.callIndex===0)
    const msg=d?.request.messages.at(-1)
    need(event&&event.result.content===raw&&msg?.role==='tool'&&digest(msg)===digest(event.result),'recorded state is not authoritative read')
    return {observation:JSON.parse(raw),stateHash:d.stateHash,result:firstProposal(d),provenance:{policy:a,modelState:IDs[a],runHash:RUNS[a],rowHash:x.commitHash,captureSha:x.receipt.artifacts.captures[0].sha256,actionHash:d.actionHash}}
   })
   need(proposals[0].stateHash===proposals[1].stateHash&&digest(proposals[0].observation)===digest(proposals[1].observation),'unmatched decision state')
   return {id,observation:proposals[0].observation,first:proposals[0].result,alternate:proposals[1].result,stateHash:proposals[0].stateHash,provenance:proposals.map(x=>x.provenance)}
 })
 return {schema:'dsh-hindsight-tuner/recorded-routing-plan@1',scope:'historical V14 paired first post-read decision, 6 registry families x 2 prompts, 12 slots; frozen/targeted both 96-token cap, not fast/slow latency',identities:IDs,armRuns:RUNS,cases}
}
/** Enumerate budget-matched whole-family alternate assignments using cached
 * actual outcomes only. No test-time fitting and no independent-slot claim. */
export function familyControl(plan,result){
 need(result.mode==='recorded'&&result.casesHash===digest(plan.cases)&&result.rows.length===36,'unmatched recorded result')
 const rows=result.rows,ids=plan.cases.map(c=>c.id),byId=(id,arm)=>rows.find(r=>r.id===id&&r.arm===arm)
 need(new Set(rows.map(r=>r.arm+':'+r.id)).size===36&&ids.every(id=>['first','alternate','evidence-only'].every(a=>byId(id,a)))&&rows.every(r=>typeof r.correctDelivery==='boolean'&&r.verified===(r.correctDelivery?2:0)&&r.effects===(r.correctDelivery?2:0)),'missing or inconsistent paired rows')
 const grouped=new Map()
 for(const c of plan.cases){const h=digest(c.observation);if(!grouped.has(h))grouped.set(h,[]);grouped.get(h).push(c.id)}
 const families=[...grouped.values()]
 need(families.length===6&&families.every(a=>a.length===2),'not six two-slot families')
 const e=ids.filter(id=>byId(id,'evidence-only').route.path==='alternate')
 need(families.every(g=>g.every(id=>e.includes(id))||g.every(id=>!e.includes(id))),'mixed family route')
 const budget=e.length/2,results=[]
 for(let mask=0;mask<2**families.length;mask++){
   const selected=families.filter((_,i)=>mask&(1<<i)).flat()
   if(selected.length!==e.length)continue
   results.push({selected,correct:ids.filter(id=>byId(id,selected.includes(id)?'alternate':'first').correctDelivery).length})
 }
 const observed=ids.filter(id=>byId(id,'evidence-only').correctDelivery).length
 return {scope:'exact family-level equal-switch replay, descriptive only',families,budget,assignments:results.length,observed,mean:results.reduce((n,r)=>n+r.correct,0)/results.length,min:Math.min(...results.map(r=>r.correct)),max:Math.max(...results.map(r=>r.correct)),atLeastObserved:results.filter(r=>r.correct>=observed).length,rescues:e.filter(id=>!byId(id,'first').correctDelivery&&byId(id,'alternate').correctDelivery).length,regressions:e.filter(id=>byId(id,'first').correctDelivery&&!byId(id,'alternate').correctDelivery).length,results}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [op,...args]=process.argv.slice(2)
 if(op==='prepare'&&args.length===2){const p=prepareRecorded(args[0]);atomicJson(args[1],p);console.log(fileSha(args[1]))}
 else if(['replay','replay-numeric','replay-pending'].includes(op)&&args.length===3){need(fileSha(args[0])===args[1],'plan byte pin mismatch');const p=load(args[0]);need(p.schema==='dsh-hindsight-tuner/recorded-routing-plan@1'&&digest(p.identities)===digest(IDs)&&digest(p.armRuns)===digest(RUNS)&&p.cases.length===12,'wrong recorded plan');const r=await runWitnessRouting(p.cases,{mode:op==='replay-numeric'?'numeric':op==='replay-pending'?'pending':'recorded',onRow:x=>console.error(JSON.stringify(x))});atomicJson(args[2],r);console.log(JSON.stringify(r.byArm))}
 else if(op==='control'&&args.length===5){need(fileSha(args[0])===args[1]&&fileSha(args[2])===args[3],'plan/result byte pin mismatch');const p=load(args[0]),r=load(args[2]);atomicJson(args[4],familyControl(p,r))}
 else throw Error('prepare <original V14 directory> <new plan> OR replay|replay-numeric|replay-pending <plan> <sha256> <new result> OR control <plan> <sha256> <result> <result-sha256> <new control>')
}
