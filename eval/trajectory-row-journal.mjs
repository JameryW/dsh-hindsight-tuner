/** Local single-row durable commit, scoped to V8's synthetic A0 collection.
 * The evaluator calls the sink after building its actual row, before cleanup.
 * Row identity, input bindings and exact capture/result file bytes are sealed
 * together. A capture alone never manufactures a row. */
import {createHash,randomUUID} from 'node:crypto'
import {openSync,closeSync,fsyncSync,writeFileSync,readFileSync,linkSync,unlinkSync,readdirSync,lstatSync,existsSync,realpathSync} from 'node:fs'
import {join,dirname,resolve,basename} from 'node:path'
import {digest,parseTrajectory} from './trajectory.mjs'
const need=(x,m)=>{if(!x)throw Error(m)}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const HASH=/^[a-f0-9]{64}$/
export function syncDir(dir){let fd;try{fd=openSync(dir,'r');fsyncSync(fd)}catch(e){if(process.platform!=='win32'||!['EPERM','EACCES','EISDIR','EINVAL','EBADF','ENOTSUP'].includes(e.code))throw e}finally{if(fd!==undefined)closeSync(fd)}}
export function atomicJson(path,value){
  const tmp=join(dirname(path),`.${basename(path)}.${randomUUID()}.tmp`);let fd
  try{fd=openSync(tmp,'wx',0o600);writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fsyncSync(fd);closeSync(fd);fd=undefined
    // A same-directory hard link publishes the complete flushed inode without
    // replacing an existing authority file (unlike POSIX rename).
    linkSync(tmp,path);syncDir(dirname(path))
  }finally{if(fd!==undefined)closeSync(fd);try{unlinkSync(tmp)}catch(e){if(e.code!=='ENOENT')throw e}}
}
export function fileSha(path,{optional=false,sync=false,maxBytes=64*1024*1024}={}){
  let s;try{s=lstatSync(path)}catch(e){if(optional&&e.code==='ENOENT')return null;throw e}
  need(s.isFile()&&!s.isSymbolicLink()&&s.size<=maxBytes,`unsafe or oversized artifact: ${basename(path)}`)
  const fd=openSync(path,sync?'r+':'r');try{if(sync)fsyncSync(fd);return createHash('sha256').update(readFileSync(fd)).digest('hex')}finally{closeSync(fd)}
}
// macOS temp paths may use /var or /private/var; ancestor aliases
// must not invalidate the same sealed workspace. Never accept a moved/copy
// workspace, or a symlink at the task directory itself.
function sameWorkspace(recorded,expected){
  if(typeof recorded!=='string')return false
  try{
    const a=lstatSync(recorded),b=lstatSync(expected)
    return a.isDirectory()&&!a.isSymbolicLink()&&b.isDirectory()&&!b.isSymbolicLink()&&realpathSync(recorded)===realpathSync(expected)
  }catch{return false}
}
export function contextFor(contextPath){
  contextPath=resolve(contextPath);const a=dirname(contextPath),c=(fileSha(contextPath),load(contextPath)),p=join(a,'pack'),w=join(p,'workspaces',c.taskId??'')
  need(basename(contextPath)==='row-context.json'&&c.schema==='dsh-hindsight-tuner/episode-row-context@1'&&typeof c.taskId==='string'&&/^revenue-v7-[0-9]+-[0-9]{2}$/.test(c.taskId)&&Number.isInteger(c.ordinal)&&c.ordinal>=1&&c.ordinal<=3&&[c.runHash,c.planHash,c.tasksFileSha,c.planFileSha,c.registryHash].every(x=>HASH.test(x))&&typeof c.model==='string'&&Number.isInteger(c.maxSteps)&&c.maxSteps>=3&&c.maxSteps<=10&&Number.isInteger(c.timeoutMs)&&c.timeoutMs>=1000&&c.timeoutMs<=600000,'invalid durable row context')
  need(fileSha(join(p,'tasks.json'))===c.tasksFileSha&&fileSha(join(p,'label-plan.json'))===c.planFileSha,'attempt input file hash mismatch')
  const tasks=load(join(p,'tasks.json')).tasks,plan=load(join(p,'label-plan.json'))
  need(Array.isArray(tasks)&&tasks.length===1&&tasks[0].id===c.taskId&&sameWorkspace(tasks[0].cwd,w)&&tasks[0].maxAttempts===1&&digest(plan)===c.planHash&&['train','heldout'].includes(c.split??'train')&&plan.tasks[c.taskId].split===(c.split??'train')&&plan.tasks[c.taskId].config.registryHash===c.registryHash,'attempt plan/task mismatch')
  return {contextPath,attemptDir:a,pack:p,workspace:w,captureDir:join(p,'captures'),context:c,contextHash:digest(c),plan,tasks}
}
function artifacts(x,sync=false){
  const files=readdirSync(x.captureDir,{withFileTypes:true}).filter(e=>e.name.endsWith('.trajectory.jsonl')).map(e=>{need(e.isFile()&&!e.isSymbolicLink(),`invalid capture artifact ${e.name}`);return e.name}).sort()
  need(files.length<=4,'unexpected capture multiplicity')
  const snapshot={...(x.context.gateConfigHash?{gateJournalSha:fileSha(join(x.attemptDir,'gate.json'),{sync})}:{}),tasksFileSha:fileSha(join(x.pack,'tasks.json'),{sync}),planFileSha:fileSha(join(x.pack,'label-plan.json'),{sync}),registryFileSha:fileSha(join(x.workspace,'registry.json'),{optional:true,sync}),resultFileSha:fileSha(join(x.workspace,'result.json'),{optional:true,sync}),captures:files.map(name=>({name,sha256:fileSha(join(x.captureDir,name),{sync})}))}
  if(sync){fileSha(x.contextPath,{sync});syncDir(x.captureDir);syncDir(x.workspace);syncDir(x.pack);syncDir(x.attemptDir)}
  return snapshot
}
function rowIdentity(row,x){need(row&&row.taskId===x.context.taskId&&row.arm==='A0'&&row.repeat===0&&row.attempt===1&&typeof row.passed==='boolean','row does not bind requested attempt')}
export function sealRow(contextPath,row){
  const x=contextFor(contextPath);rowIdentity(row,x);const rec={schema:'dsh-hindsight-tuner/episode-row-commit@1',contextHash:x.contextHash,runHash:x.context.runHash,taskId:x.context.taskId,ordinal:x.context.ordinal,row,rowHash:digest(row),artifacts:artifacts(x,true)};atomicJson(join(x.attemptDir,'row-commit.json'),rec);return rec
}
export function openRow(contextPath){
  const x=contextFor(contextPath),p=join(x.attemptDir,'row-commit.json'),r=(fileSha(p),load(p));need(r.schema==='dsh-hindsight-tuner/episode-row-commit@1'&&r.contextHash===x.contextHash&&r.runHash===x.context.runHash&&r.taskId===x.context.taskId&&r.ordinal===x.context.ordinal&&digest(r.row)===r.rowHash,'durable row identity/hash mismatch');rowIdentity(r.row,x);need(digest(r.artifacts)===digest(artifacts(x)),'durable row artifact hash mismatch');const captures=[],captureErrors=[];for(const f of r.artifacts.captures){try{const c=parseTrajectory(readFileSync(join(x.captureDir,f.name),'utf8'));need(f.name===`${c.header.sessionId}.trajectory.jsonl`,'capture filename/session mismatch');captures.push(c)}catch{captureErrors.push(f.name)}}return {...x,row:r.row,receipt:r,commitHash:digest(r),captures,captureErrors}
}
export function prepareRowSink(contextPath,{tasks,armNames,options,env=process.env}){
  const x=contextFor(contextPath);need(tasks.length===1&&tasks[0].id===x.context.taskId&&resolve(tasks[0].cwd)===x.workspace&&tasks[0].maxAttempts===1&&armNames.length===1&&armNames[0]==='A0'&&options.repeats===1&&options.attempts===1&&options.timeoutMs===x.context.timeoutMs&&!options.isolate&&!options.dryRun&&!options.assignment&&options.agentPreset==='openai'&&options.noRubric&&resolve(options.tasks)===join(x.pack,'tasks.json')&&options.report&&resolve(options.report)===join(x.pack,'report.json'),'durable row only supports one synthetic A0 attempt without memory/rubric/isolation')
  need(env.HINDSIGHT_EVAL_TRAJECTORY_DIR&&resolve(env.HINDSIGHT_EVAL_TRAJECTORY_DIR)===x.captureDir&&env.HINDSIGHT_EVAL_LLM_MODEL===x.context.model&&String(env.HINDSIGHT_EVAL_MAX_STEPS)===String(x.context.maxSteps)&&env.HINDSIGHT_AUTO_INJECT==='none'&&env.HINDSIGHT_EVAL_HINT==='none'&&env.HINDSIGHT_EVAL_ALLOW_SHELL==='false','durable policy context mismatch')
  if(x.context.gateConfigHash)need(HASH.test(x.context.gateConfigHash)&&digest(JSON.parse(env.HINDSIGHT_EVAL_REVENUE_GATE??'null'))===x.context.gateConfigHash,'gate config binding mismatch')
  else need(!env.HINDSIGHT_EVAL_REVENUE_GATE,'unexpected execution gate')
  need(!existsSync(join(x.attemptDir,'row-commit.json')),'durable row already committed');return row=>{const current=contextFor(contextPath);need(current.contextHash===x.contextHash,'durable row context changed');return sealRow(contextPath,row)}
}
