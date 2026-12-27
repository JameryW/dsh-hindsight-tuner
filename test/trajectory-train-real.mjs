/** Explicit opt-in actual PyTorch optimizer rehearsal, using the pinned real
 * tokenizer and tiny randomly initialized Qwen2 (not pretrained weights).
 * It also exercises save/reload of a local safe checkpoint without claiming a
 * pretrained-model experiment. All checkpoint files are removed on exit. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync,readFileSync,rmSync } from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const opt=process.argv.slice(2),token=opt[0]==='--tokenizer'?opt[1]:null
assert.ok(token&&(opt.length===2||(opt.length===4&&opt[2]==='--python'&&opt[3])),'explicit local tokenizer required')
const py=opt.length===4?['--python',opt[3]]:[]
const root=mkdtempSync(join(tmpdir(),'trajectory-train-real-'))
const fixture=join(root,'fixture'),js=f=>fileURLToPath(new URL(f,import.meta.url)),load=p=>JSON.parse(readFileSync(p,'utf8'))
const run=args=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024,windowsHide:true})
const checked=args=>{const p=run(args);assert.equal(p.status,0,`${p.stderr}\n${p.stdout?.slice(-2000)}\n${p.error??''}`);return p}
try{
  checked([js('./trajectory-label.mjs'),'--export-fixture',fixture])
  const tok=js('../eval/trajectory-tokenize.mjs'),trainCli=js('../eval/trajectory-train.mjs')
  const input=join(root,'train-tokens'),heldout=join(root,'heldout-tokens'),seq=join(root,'sequence-tokens')
  const base=[tok,'--tokenizer',token,...py]
  checked([...base,'--input',join(fixture,'openai'),'--out',input,'--budget','1000','--min-draws','1'])
  checked([...base,'--input',join(fixture,'heldout'),'--out',heldout,'--budget','999'])
  checked([...base,'--input',join(fixture,'openai'),'--out',seq,'--budget','30000','--budget-kind','sequence','--min-draws','1'])
  const plan=join(root,'plan');checked([trainCli,'--input',seq,'--eval-dataset',heldout,'--out',plan,'--updates','4','--plan-only',...py])
  const p=load(join(plan,'training-manifest.json'));assert.equal(p.plans.uniform.sequence_tokens,30000);assert.equal(p.plans.cdup.sequence_tokens,30000);assert.equal(p.plans.uniform.updates,4);assert.ok(!p.training)
  const args=[trainCli,'--input',input,'--eval-dataset',heldout,'--updates','4','--microbatch','1','--threads','4','--seed','42','--tail-logits',...py]
  const out=join(root,'train');checked([...args,'--out',out,'--tiny-random-qwen','--save-checkpoints'])
  const result=load(join(out,'training-manifest.json')),a=result.training.arms.uniform,b=result.training.arms.cdup
  assert.equal(result.training.model.pretrained,false);assert.equal(a.initial_state_sha256,b.initial_state_sha256);assert.notEqual(a.final_state_sha256,a.initial_state_sha256);assert.notEqual(b.final_state_sha256,b.initial_state_sha256)
  for(const v of [a,b]){assert.equal(v.actual.supervised_tokens,1000);assert.equal(v.actual.updates,4);assert.equal(v.actual.by_update.reduce((s,x)=>s+x.supervised_tokens,0),1000);assert.equal(v.evaluation_before.supervised_tokens,78);assert.equal(v.evaluation_after.supervised_tokens,78);assert.ok(Number.isFinite(v.evaluation_after.nll_per_token));assert.ok(v.actual.projected_positions<v.actual.sequence_tokens)}
  assert.equal(a.evaluation_before.nll_per_token,b.evaluation_before.nll_per_token);assert.equal(result.training.controls.same_initial_parameter_hash,true);assert.equal(result.training.controls.same_padded_tokens,false)
  console.log(`random tiny Qwen2: 1000 supervised tokens / 4 optimizer updates each; heldout NLL ${a.evaluation_before.nll_per_token.toFixed(6)} -> ${a.evaluation_after.nll_per_token.toFixed(6)} (uniform), ${b.evaluation_after.nll_per_token.toFixed(6)} (CDUP)`)
  const reload=join(root,'reload');checked([...args,'--out',reload,'--model',join(out,'uniform'),'--model-tokenizer',token])
  const re=load(join(reload,'training-manifest.json'));assert.equal(re.training.model.kind,'local-checkpoint');assert.equal(re.training.initial_state_sha256,a.final_state_sha256);assert.equal(re.training.arms.uniform.actual.updates,4);assert.equal(re.training.arms.cdup.actual.supervised_tokens,1000)
  const bad=run([trainCli,'--input',heldout,'--out',join(root,'bad'),'--updates','1','--plan-only',...py]);assert.notEqual(bad.status,0);assert.match(bad.stderr,/purpose mismatch/)
  console.log('real trainer integration: 4 groups passed (sequence plan, actual random Qwen2 update, safe checkpoint reload, eval-only exclusion); no pretrained model')
}finally{rmSync(root,{recursive:true,force:true})}
