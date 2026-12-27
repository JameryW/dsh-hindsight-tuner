/** Optional actual local checkpoint replay through the same agent CLI. No downloads. */
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {evaluate} from '../eval/trajectory-rollout.mjs'
const [training,dataset,tokenizer,out,python='python3',baseModel,maxNew='64',threads='2',fixtureSeed='42']=process.argv.slice(2)
assert.ok(training&&dataset&&tokenizer&&out,'usage: node test/trajectory-rollout-real.mjs TRAINING DATASET TOKENIZER NEW_OUTPUT [PYTHON] [BASE_MODEL] [MAX_NEW_TOKENS] [THREADS] [FIXTURE_SEED]')
const children=[]
function serve(arm){return new Promise((ok,fail)=>{
  const child=spawn(python,[fileURLToPath(new URL('../eval/trajectory_policy.py',import.meta.url)),'--training-output',resolve(training),'--dataset',resolve(dataset),'--tokenizer',resolve(tokenizer),'--arm',arm,'--max-new-tokens',maxNew,'--threads',threads,...(baseModel?['--base-model',resolve(baseModel)]:[])],{stdio:['ignore','pipe','pipe'],windowsHide:true});children.push(child);let buf='',err=''
  const timeout=setTimeout(()=>{child.kill();fail(Error('policy startup timeout'))},120000)
  child.stderr.on('data',b=>{err=(err+b).slice(-4000)});child.stdout.on('data',b=>{buf+=b;const i=buf.indexOf('\n');if(i>=0){clearTimeout(timeout);try{ok(JSON.parse(buf.slice(0,i)).url)}catch(e){fail(e)}}});child.once('error',e=>{clearTimeout(timeout);fail(e)});child.once('close',c=>{clearTimeout(timeout);fail(Error(`policy ${arm} exited ${c}: ${err}`))})
})}
try{const endpoints={};for(const arm of ['baseline','uniform','cdup'])endpoints[arm]=await serve(arm);const s=await evaluate({out,seed:Number(fixtureSeed),endpoints,maxSteps:4,timeout:180000,manifestPath:join(training,'training-manifest.json'),datasetPath:dataset});assert.equal(s.rows.length,18);assert.ok(s.policyIdentities);assert.ok(s.rows.every(r=>!r.infrastructureFailure&&r.initialStateHash&&r.steps>=1&&r.steps<=4),'incomplete actual policy execution');console.log(JSON.stringify({arms:s.arms,paired:s.paired,policyIdentities:s.policyIdentities},null,2));console.log('actual local checkpoint rollout: 18 fully captured episodes; accuracy is not assumed')}
finally{for(const child of children)child.kill()}
