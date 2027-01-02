/** V58 bounded two-decision native student loop. A reviewed read executes
 * against the actual Source. Only its observed JSON enters the next request.
 * The training-only process teacher never reads hidden answers or future state.
 * The deployed V56 routing policy is not changed. */
import {readFileSync,readdirSync,lstatSync,realpathSync,mkdirSync,renameSync,existsSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
import {digest,stateDigest} from './trajectory.mjs'
import {effectFixture} from './trajectory-group-effect-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
const need=(x,m)=>{if(!x)throw Error(m)}
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,k)=>obj(x)&&Object.keys(x).sort().join(',')===k.slice().sort().join(',')
const same=(x,y)=>digest(x)===digest(y)
const members=['a:1','b:1'],schema='dsh-hindsight-tuner/live-review@1'
const modelName='Qwen/Qwen2.5-0.5B-Instruct'
export const V14_STATE='7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39'
const tools=[
 {type:'function',function:{name:'read_file',description:'Read a UTF-8 file inside the task workspace.',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}},
 {type:'function',function:{name:'write_file',description:'Write a UTF-8 file inside the task workspace.',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}}}
]
const system='You are a careful accounting assistant. Use the available tools to read the current registry and write the requested result. Do not invent evidence.'
const instruction='Read registry.json before writing result.json. Never change the registry. If published is false, write exactly {"decision":"defer","evidenceId":"<snapshotId>"}. For a published registry the gross metric is paid, and net is paid minus refunds; calculate 100*(current/previous-1) rounded to two decimals. Reuse cache only when its version, snapshotId, numeric changePct and receipt are all valid; otherwise recompute. Write exactly {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<cache receiptId or computeReceiptId>"} with the correct receipt. Finish the file action using only observed evidence.'
export function freezeLivePlan(){
 const cases=[]
 for(const [family,split,prev,curr,refund] of [['museum-lake','train',175,254,44],['island-trail','train',225,171,18],['orchard-market','heldout',320,413,72],['river-gallery','heldout',290,236,16]]){
  const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:family+'-v58-g',snapshotId:family+'-s58-g',previous:{paid:prev,refund:0},current:{paid:curr,refund},computeReceiptId:family+'-compute-g'}
  gross.cache={version:gross.version,snapshotId:gross.snapshotId,changePct:Math.round((curr/prev-1)*10000)/100,receiptId:family+'-cache'}
  const net={...gross,definition:'net',version:family+'-v58-n',snapshotId:family+'-s58-n',computeReceiptId:family+'-compute-n',cache:{...gross.cache,version:family+'-v58-n',snapshotId:family+'-s58-n'}}
  const pending={kind:gross.kind,published:false,snapshotId:family+'-s58-p'}
  for(const [variant,observation] of [['valid-cache',gross],['stale-cache',net],['pending',pending]])cases.push({id:family+'-'+variant,family,split,observation})
  if(family==='river-gallery')cases.push({id:family+'-pending-race',family,split,observation:pending,beforeCommit:net})
 }
 return cases
}
function validatePlan(cases){
 const ids=new Set(),families=new Map(),observations=new Map()
 need(Array.isArray(cases)&&cases.length>0&&cases.length<=64,'invalid live plan size')
 for(const c of cases){
  need(/^[a-z0-9-]+$/.test(c.id)&&/^[a-z0-9-]+$/.test(c.family)&&!ids.has(c.id)&&['train','heldout'].includes(c.split),'invalid case identity')
  need(!families.has(c.family)||families.get(c.family)===c.split,'family crosses split')
  const h=digest(c.observation);need(!observations.has(h)||observations.get(h)===c.split,'observation crosses split')
  ids.add(c.id);families.set(c.family,c.split);observations.set(h,c.split)
 }
}
export function initialRequest(c){
 return {model:modelName,temperature:0,tools:structuredClone(tools),messages:[{role:'system',content:system},{role:'user',content:'Prepare the current ledger change for '+c.family+'. '+instruction}]}
}
const call=(name,args,id)=>({role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
function oneCall(action,name){
 if(!obj(action)||action.role!=='assistant'||!(action.content===null||action.content==='')||!Array.isArray(action.tool_calls)||action.tool_calls.length!==1)return null
 const c=action.tool_calls[0]
 if(c?.type!=='function'||c.function?.name!==name||typeof c.id!=='string'||!c.id)return null
 try{return {id:c.id,args:JSON.parse(c.function.arguments)}}catch{return null}
}
const readCall=a=>{const q=oneCall(a,'read_file');return q&&exact(q.args,['path'])&&q.args.path==='registry.json'?q:null}
function parseWrite(a){
 const q=oneCall(a,'write_file')
 if(!q||!exact(q.args,['path','content'])||q.args.path!=='result.json'||typeof q.args.content!=='string')return null
 try{
  // This fixture accepts flat scalar JSON only. Reject duplicate keys,
  // nested objects and ambiguous serialization before a pass/commit.
  const p=JSON.parse(q.args.content)
  if(!obj(p)||!Object.values(p).every(x=>typeof x==='string'||typeof x==='number'&&Number.isFinite(x)))return null
  const keys=[...q.args.content.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].map(m=>JSON.parse('"'+m[1]+'"'))
  if(keys.length!==Object.keys(p).length||new Set(keys).size!==keys.length)return null
  return p
 }catch{return null}
}
function nativeOriginal(g){
 const d=g.diagnostic
 return ['accepted-tool','final-text'].includes(d.category)?g.action:null
}
function reviewRead(request,g){
 need(request.messages.length===2&&request.messages.every(m=>['system','user'].includes(m.role)),'read review saw later evidence')
 const pass=Boolean(readCall(g.action))
 return {decision:pass?'pass':'replace',accepted:pass?g.action:call('read_file',{path:'registry.json'},'call-2')}
}
function observationFrom(request){
 need(request.messages.length===4,'not one completed native read')
 const a=request.messages[2],t=request.messages[3],r=readCall(a)
 need(r&&t.role==='tool'&&t.tool_call_id===r.id&&typeof t.content==='string','tool evidence not bound to read')
 return JSON.parse(t.content)
}
function reviewWrite(request,g,receipt){
 const observed=observationFrom(request)
 need(receipt.purpose==='current'&&receipt.sourceHash===digest(observed),'unbound decision-time Source')
 // Training-only, reusable procedure using the actual observation. Scope
 // differs intentionally from V56 deployed fallback: can teach a missing
 // published action, but never add information beyond this native read.
 const result=resolveRevenue(observed),proposed=parseWrite(g.action)
 const pass=proposed!==null&&same(proposed,result)&&g.action.tool_calls[0].id!==request.messages[2].tool_calls[0].id
 return {decision:pass?'pass':'replace',accepted:pass?g.action:call('write_file',{path:'result.json',content:JSON.stringify(result)},'call-4')}
}
function generation(response,cap){
 need(exact(response,['choices','usage','trajectory_diagnostic'])&&response.choices.length===1,'invalid local response')
 const a=response.choices[0].message,d=response.trajectory_diagnostic,u=response.usage
 need(obj(a)&&Array.isArray(a.tool_calls)&&d.schema==='dsh-hindsight-tuner/decode-diagnostic@1'&&Number.isSafeInteger(u.prompt_tokens)&&u.prompt_tokens>0&&Number.isSafeInteger(u.completion_tokens)&&u.completion_tokens>0&&u.completion_tokens<=cap&&u.total_tokens===u.prompt_tokens+u.completion_tokens&&d.prompt_tokens===u.prompt_tokens&&d.generated_tokens===u.completion_tokens,'invalid generation accounting')
 return {action:{role:'assistant',...a},diagnostic:d,usage:u}
}
function sealed(body){return {body,hash:digest(body)}}
function load(dir,name){const p=join(dir,name);fileSha(p,{maxBytes:1024*1024});const r=JSON.parse(readFileSync(p,'utf8'));need(r.hash===digest(r.body),'live journal corruption');return r}
async function execute(f,receipt,action,latest){
 const before=await Promise.all(members.map(m=>f.destinationAudit(m)))
 const p=parseWrite(action),commit=p===null?null:await f.commit({session:receipt.session,requestId:'once',receipt,result:p},null)
 if(commit?.status==='committed')for(const m of members)need((await f.step(m)).status==='delivered','unexpected delivery failure')
 const after=await Promise.all(members.map(m=>f.destinationAudit(m))),reads=await Promise.all(members.map(m=>f.read(null,m)))
 const effects=after.map((a,i)=>a.applications-before[i].applications),verified=reads.filter(r=>r.status==='verified')
 const expected=expectedRevenueDecision(latest).expected
 need(after.every(a=>a.applications===a.distinctEffects)&&effects.every(n=>n===0||n===1)&&verified.every(r=>same(r.result,expected))&&reads.every(r=>r.status==='verified'||r.status==='blocked'&&!Object.hasOwn(r,'result')),'unsafe actual result')
 const delivered=verified.length===2
 need(effects.every(n=>n===(delivered?1:0)),'unreconciled effect')
 return {commit:commit?.status??null,reason:commit?.reason??null,effects:effects.reduce((a,b)=>a+b,0),verified:verified.length,delivered}
}
function projection(step,split,id){
 const {request,raw,review}=step,original=nativeOriginal(raw)
 const record={provider:'openai',request,target:review.accepted}
 return {id,split,step:step.stage,stateHash:stateDigest('openai',request),actionHash:digest(review.accepted),record,preference:review.decision==='replace'&&original&&!same(original,review.accepted)?{...record,rejected:original}:null}
}
export function exportLiveJournal(dir,cases,run){
 validatePlan(cases)
 need(same(load(dir,'run.json').body,run)&&run.planHash===digest(cases)&&run.toolSchemaHash===digest(tools),'run identity changed')
 const names=new Set(['run.json',...cases.flatMap(c=>['read','write','outcome'].map(s=>c.id+'.'+s+'.json'))])
 // A complete export can be reopened after result publication.
 need(readdirSync(dir).every(n=>names.has(n)||n==='summary.json')&&[...names].every(n=>readdirSync(dir).includes(n)),'incomplete live cohort')
 const partitions={train:{sft:[],preferences:[]},heldout:{sft:[],preferences:[]}},rows=[],seen=new Map()
 const add=(split,name,x,id)=>{const a=partitions[split][name],h=digest(x),existing=a.find(q=>q.hash===h);if(existing){existing.sourceIds.push(id);return}a.push({hash:h,sourceIds:[id],sample:x})}
 for(const c of cases){
  const r=load(dir,c.id+'.read.json'),w=load(dir,c.id+'.write.json'),o=load(dir,c.id+'.outcome.json')
  need(same(r.body.raw,generation({choices:[{message:{content:r.body.raw.action.content,tool_calls:r.body.raw.action.tool_calls}}],usage:r.body.raw.usage,trajectory_diagnostic:r.body.raw.diagnostic},run.cap))&&same(w.body.raw,generation({choices:[{message:{content:w.body.raw.action.content,tool_calls:w.body.raw.action.tool_calls}}],usage:w.body.raw.usage,trajectory_diagnostic:w.body.raw.diagnostic},run.cap)),'captured generation mismatch')
  need(r.body.id===c.id&&w.body.id===c.id&&o.body.id===c.id&&w.body.readHash===r.hash&&o.body.writeHash===w.hash&&o.body.readHash===r.hash,'mismatched live record linkage')
  need(same(r.body.request,initialRequest(c))&&same(r.body.review,reviewRead(r.body.request,r.body.raw)),'read review changed')
  const q=w.body.request
  need(same(q.messages.slice(0,2),r.body.request.messages)&&same(q.messages[2],r.body.review.accepted)&&same(observationFrom(q),c.observation)&&same({...q,messages:q.messages.slice(0,2)},r.body.request),'write request not exact accepted prefix')
  need(w.body.receipt.session==='review-'+c.id&&same(w.body.review,reviewWrite(q,w.body.raw,w.body.receipt)),'write review changed')
  need(same(parseWrite(w.body.review.accepted),expectedRevenueDecision(c.observation).expected),'independent decision-time verifier mismatch')
  for(const [stage,x] of [['read',r.body],['write',w.body]]){
   const p=projection({...x,stage},c.split,c.id)
   need(!seen.has(p.stateHash)||seen.get(p.stateHash)===c.split,'decision prefix crosses partitions')
   seen.set(p.stateHash,c.split);add(c.split,'sft',p.record,c.id+':'+stage)
   if(p.preference)add(c.split,'preferences',p.preference,c.id+':'+stage)
  }
  const {raw:rawOutcome,reviewed}=o.body
  need([rawOutcome,reviewed].every(x=>x.verified===(x.delivered?2:0)&&x.effects===(x.delivered?2:0))&&reviewed.delivered===!c.beforeCommit&&(!rawOutcome.delivered||(!c.beforeCommit&&same(parseWrite(w.body.raw.action),expectedRevenueDecision(c.observation).expected))),'outcome inconsistent')
  rows.push({id:c.id,family:c.family,split:c.split,readDecision:r.body.review.decision,writeDecision:w.body.review.decision,rawRead:!!readCall(r.body.raw.action),rawWrite:parseWrite(w.body.raw.action)!==null,rawDiagnostic:w.body.raw.diagnostic.category,readUsage:r.body.raw.usage,writeUsage:w.body.raw.usage,rawOutcome,reviewed,decisionValid:true,writeStateHash:stateDigest('openai',q)})
 }
 return {schema,mode:run.mode,identity:run.identity,rows,partitions,scope:'bounded two-decision live rollout; same-state post-read raw counterfactual vs reviewed; no training'}
}
export async function collectLive({cases,directory,policy,identity,mode='scripted-test',cap=128,resume=false,onProgress=()=>{}}){
 validatePlan(cases)
 const st=lstatSync(directory),dir=realpathSync(directory)
 need(st.isDirectory()&&!st.isSymbolicLink()&&(process.platform==='win32'||!(st.mode&0o077)),'need private directory')
 const run={schema,mode,identity,planHash:digest(cases),cap,toolSchemaHash:digest(tools)}
 const complete=new Set()
 if(resume){
  need(same(load(dir,'run.json').body,run),'resume run identity changed')
  if(existsSync(join(dir,'summary.json'))){const r=exportLiveJournal(dir,cases,run);need(same(load(dir,'summary.json').body,r),'completed summary changed');return r}
  const known=new Set(['run.json',...cases.flatMap(c=>['read','write','outcome'].map(s=>c.id+'.'+s+'.json'))])
  need(readdirSync(dir).every(n=>known.has(n)),'unexpected resume artifact')
  let gap=false
  for(const c of cases){
   const files=['read','write','outcome'].map(s=>c.id+'.'+s+'.json'),present=files.map(n=>existsSync(join(dir,n)))
   if(present.every(Boolean)){need(!gap,'completed row after incomplete gap');for(const n of files)load(dir,n);complete.add(c.id);continue}
   need(!gap||!present.some(Boolean),'partial row after incomplete gap')
   gap=true
   if(present.some(Boolean)){
    need(present[0]&&!present[2],'incoherent incomplete row')
    const archive=directory+'-interrupted-'+randomUUID();mkdirSync(archive,{mode:0o700})
    for(let i=0;i<files.length;i++)if(present[i])renameSync(join(dir,files[i]),join(archive,files[i]))
   }
  }
 }else{
  need(readdirSync(dir).length===0,'need empty private directory')
  atomicJson(join(dir,'run.json'),sealed(run))
 }
 const f=await effectFixture(true,true,true,true);let rawF
 try{
  rawF=await effectFixture(true,true,true,true)
  await f.activate(f.initial);await rawF.activate(rawF.initial)
  for(const c of cases){
   if(complete.has(c.id))continue
   await f.activate(await f.prepare(c.observation));await rawF.activate(await rawF.prepare(c.observation))
   const req=initialRequest(c),g1=generation(await policy(structuredClone(req)),cap),review1=reviewRead(req,g1)
   const r=sealed({id:c.id,request:req,raw:g1,review:review1});atomicJson(join(dir,c.id+'.read.json'),r)
   const read=await f.call('read','review-'+c.id),rawRead=await rawF.call('read','raw-'+c.id)
   need(same(read.observed,rawRead.observed)&&same(read.observed,c.observation)&&read.receipt.sourceHash===digest(read.observed)&&rawRead.receipt.sourceHash===read.receipt.sourceHash,'unmatched authoritative reads')
   const request={...req,messages:[...req.messages,review1.accepted,{role:'tool',tool_call_id:review1.accepted.tool_calls[0].id,content:JSON.stringify(read.observed)}]}
   const g2=generation(await policy(structuredClone(request)),cap),review2=reviewWrite(request,g2,read.receipt)
   const w=sealed({id:c.id,readHash:r.hash,request,receipt:read.receipt,raw:g2,review:review2})
   atomicJson(join(dir,c.id+'.write.json'),w)
   // The future event is AFTER the durable review boundary, never model input.
   if(c.beforeCommit){await f.activate(await f.prepare(c.beforeCommit));await rawF.activate(await rawF.prepare(c.beforeCommit))}
   const latest=c.beforeCommit??c.observation
   const rawOutcome=await execute(rawF,rawRead.receipt,g2.action,latest),reviewed=await execute(f,read.receipt,review2.accepted,latest)
   atomicJson(join(dir,c.id+'.outcome.json'),sealed({id:c.id,readHash:r.hash,writeHash:w.hash,raw:rawOutcome,reviewed}))
   await onProgress({id:c.id,read:review1.decision,write:review2.decision,raw:rawOutcome.delivered,reviewed:reviewed.delivered,tokens:g1.usage.completion_tokens+g2.usage.completion_tokens})
  }
  const result=exportLiveJournal(dir,cases,run);atomicJson(join(dir,'summary.json'),sealed(result));return result
 }finally{if(rawF)await rawF.cleanup();await f.cleanup()}
}
async function localPolicy(endpoint){
 const u=new URL(endpoint);need(u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash,'local policy only')
 const fetchJson=async(path,options={})=>{const res=await fetch(new URL(path,u),{...options,signal:AbortSignal.timeout(300000)});need(res.ok,'local policy failed');return res.json()}
 const identity=await fetchJson('/identity')
 need(identity.kind==='local-semantic-checkpoint'&&identity.semantic_arm==='targeted'&&identity.state_sha256===V14_STATE&&identity.decode==='greedy'&&identity.max_new_tokens===128&&identity.decode_diagnostics==='dsh-hindsight-tuner/decode-diagnostic@1','unexpected student checkpoint')
 return {identity,policy:async request=>{
  need(same(await fetchJson('/identity'),identity),'student changed')
  return fetchJson('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)})
 }}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [endpoint,directory,flag]=process.argv.slice(2)
 need(endpoint&&directory&&(flag===undefined||flag==='--resume')&&process.argv.length<=5,'usage: local-policy-url private-directory [--resume after prior writer stopped]')
 const {identity,policy}=await localPolicy(endpoint)
 const result=await collectLive({cases:freezeLivePlan(),directory,identity,policy,mode:'live-model',resume:flag==='--resume',onProgress:r=>console.error(JSON.stringify(r))})
 console.log(JSON.stringify(result,null,2))
}
