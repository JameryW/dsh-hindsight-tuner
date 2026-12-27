#!/usr/bin/env python3
"""V10 isolated source-stratified 2x2 diagnostic, never a production trainer.
The original V9 export remains evaluation-only; this separate explicit pilot
runs a controlled oracle-mixture experiment, not on-policy SFT promotion.
"""
import argparse
import gc
import hashlib
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
from trajectory_tokenize import allocate_tokens, source_stage_summary
from trajectory_train import (need,read_dataset,check_holdout,seed_all,parameter_digest,
    collate,causal_loss,measure_eval,file_hash,write_json,read_json,MAX_DRAWS)
from trajectory_lora import attach_adapters,adapter_names,subset_digest,source_identity,load_base,save_adapter,TARGETS

ARMS=('observed_uniform','observed_cdup','mixed_uniform','mixed_cdup')
def make_factorial_plan(rows,budget,replay_budget,updates):
    need(type(budget) is int and type(replay_budget) is int and 0<replay_budget<budget<=100000 and type(updates) is int and 1<=updates<=20,'invalid fixed quotas/update count')
    need(rows and len(rows)<=128 and all(r['source'] in ('observed','replayed') and r['stage'] in ('definition','calculation') for r in rows),'invalid mixed pool')
    need(len({(r['stateHash'],r['actionHash']) for r in rows})==len(rows),'duplicate state/action pair')
    need(len({r['cohortKey'] for r in rows})==1,'single behavior cohort required')
    observed=[i for i,r in enumerate(rows) if r['source']=='observed']
    replay=[i for i,r in enumerate(rows) if r['source']=='replayed']
    need(observed and replay and {rows[i]['stage'] for i in observed}=={'definition','calculation'} and all(rows[i]['stage']=='calculation' for i in replay),'required observed stages and replay calculation targets')
    need(all(rows[i]['sampleWeight']==1 for i in observed if rows[i]['stage']=='definition') and len({rows[i]['sampleWeight'] for i in observed+replay if rows[i]['stage']=='calculation'})==1 and all(rows[i]['sampleWeight']>1 for i in observed+replay if rows[i]['stage']=='calculation'),'expected common CDUP calculation weight')
    def counts(mode,weighted):
        result=[0]*len(rows)
        for ids,quota in [(observed,budget-(replay_budget if mode=='mixed' else 0)),(replay,replay_budget if mode=='mixed' else 0)]:
            if quota==0:continue
            # Stratify by source first. Do not upweight the oracle source itself.
            w=[rows[i]['sampleWeight'] if weighted else 1 for i in ids]
            c=allocate_tokens([rows[i]['supervised_tokens'] for i in ids],w,quota,1)
            for i,n in zip(ids,c):result[i]=n
        return result
    schedules={a:counts(a.split('_')[0],a.endswith('_cdup')) for a in ARMS}
    plans={}
    for a,c in schedules.items():
        need(sum(c)<=MAX_DRAWS and sum(n*r['supervised_tokens'] for n,r in zip(c,rows))==budget,'exact per-update budget mismatch')
        mix=source_stage_summary(rows,c)
        need(sum(v['supervised_tokens'] for v in mix if v['source']=='replayed')==(replay_budget if a.startswith('mixed') else 0),'source quota mismatch')
        plans[a]={'counts':c,'per_update_supervised_tokens':budget,'per_update_logical_sequence_tokens':sum(n*r['sequence_tokens'] for n,r in zip(c,rows)),
                  'per_update_unique_forwards':sum(n>0 for n in c),'per_update_physical_sequence_tokens':sum(r['sequence_tokens'] for n,r in zip(c,rows) if n),
                  'per_update_source_stage_mix':mix,'updates':updates}
    for pool in ('observed','mixed'):
        u,c=schedules[pool+'_uniform'],schedules[pool+'_cdup']
        calc=lambda x:sum(n*r['supervised_tokens'] for n,r in zip(x,rows) if r['stage']=='calculation')
        need(calc(c)>calc(u),f'{pool}: identical or non-increasing actual calculation schedule')
    need(all(schedules['mixed_uniform'][i]==schedules['mixed_cdup'][i] for i in replay),'replay draws differ within mixed treatment')
    # Source replacement must not also alter the stage dosage. For each
    # weighting, match exact logical tokens by stage AND the same individual
    # definition targets; only calculation-source substitution is allowed.
    for weighting in ('uniform','cdup'):
        a,b=schedules['observed_'+weighting],schedules['mixed_'+weighting]
        for stage in ('definition','calculation'):
            n=lambda counts:sum(c*r['supervised_tokens'] for c,r in zip(counts,rows) if r['stage']==stage)
            need(n(a)==n(b),f'{weighting}: source replacement changes stage token budget')
        need(all(a[i]==b[i] for i in observed if rows[i]['stage']=='definition'),'source replacement changes individual definition draws')
    return plans

def validate_inputs(data,evaluation,proof,journal_hash):
    s=data['manifest']['source'];e=evaluation['manifest']['source'];rows=data['rows']
    hashes=[journal_hash,s.get('replayOnlySessionsHash'),s.get('campaignHash'),proof.get('campaignFileSha'),proof.get('holdoutExamplesHash')]
    need(all(isinstance(h,str) and re.fullmatch(r'[a-f0-9]{64}',h) for h in hashes),'invalid source/split digest')
    need(s.get('purpose')=='evaluation-only' and s.get('campaignComparisonReady') is False and s.get('sourceJournalHash')==journal_hash and isinstance(s.get('replayOnlySessionsHash'),str),'explicit V9 source provenance required')
    need(s.get('sourceCounts')==dict(Counter(r.get('source') for r in rows)),'source count mismatch')
    need(all((r['source']=='observed' and r['verifierId']=='fixture-revenue-v2') or (r['source']=='replayed' and r['verifierId']=='fixture-revenue-matched-replay-v9') for r in rows),'unexpected source/verifier')
    need(proof.get('schema')=='dsh-hindsight-tuner/factorial-split@1' and s.get('campaignHash')==proof.get('campaignHash')==e.get('campaignHash') and e.get('purpose')=='evaluation-only' and e.get('campaignComparisonReady') is False and e.get('examplesHash')==proof.get('holdoutExamplesHash'),'frozen split proof mismatch')
    train=set(proof['trainTaskIds']);held=set(proof['heldoutTaskIds'])
    need(len(train)==12 and len(held)==6 and not train&held and set(r['taskId'] for r in rows)<=train and set(r['taskId'] for r in evaluation['rows'])==held and len(evaluation['rows'])==proof['holdoutUniqueDecisions'] and proof['holdoutEpisodes']==6,'frozen train/holdout scope mismatch')
    need(all(r['source']=='observed' and r['verifierId']=='fixture-revenue-v2' for r in evaluation['rows']),'heldout must be independently verified oracle targets')
    check_holdout(data,evaluation)

def weighted_step(model,rows,counts,optimizer,args,pad_id):
    """Integer multiplicity compression: exactly one deterministic forward per
    unique decision, scale loss by draw count / logical supervised tokens.
    This is mathematically repeated-example gradient accumulation, not claiming
    bitwise equality nor equal physical compute. Dropout prohibited."""
    import torch
    total=sum(n*r['supervised_tokens'] for n,r in zip(counts,rows));need(total>0,'empty update')
    optimizer.zero_grad(set_to_none=True);logical_loss=0.;logical_seq=physical_seq=physical_sup=projected=logical_sup=unique=0
    for r,n in zip(rows,counts):
        if n==0:continue
        loss,c,_,p=causal_loss(model,collate([r],pad_id,args.device),args.tail_logits)
        (loss*(n/total)).backward()
        logical_loss+=loss.item()*n;logical_sup+=c*n;logical_seq+=r['sequence_tokens']*n;physical_seq+=r['sequence_tokens'];physical_sup+=c;projected+=p;unique+=1
    need(logical_sup==total,'weighted target accounting mismatch')
    norm=torch.nn.utils.clip_grad_norm_(model.parameters(),args.max_grad_norm,error_if_nonfinite=True);optimizer.step()
    return {'logical_supervised_tokens':logical_sup,'logical_sequence_tokens':logical_seq,'physical_supervised_tokens':physical_sup,'physical_sequence_tokens':physical_seq,'unique_forwards':unique,'projected_positions':projected,'logical_loss_sum':logical_loss,'nll_per_token':logical_loss/total,'gradient_norm_before_clip':float(norm)}

def evaluate_stages(model,rows,args,pad):
    stages={stage:measure_eval(model,[r for r in rows if r['stage']==stage],1,pad,args.device,args.tail_logits) for stage in ('definition','calculation') if any(r['stage']==stage for r in rows)}
    n=sum(v['supervised_tokens'] for v in stages.values());loss=sum(v['loss_sum'] for v in stages.values())
    return {'supervised_tokens':n,'loss_sum':loss,'nll_per_token':loss/n,'token_accuracy':sum(v['token_accuracy']*v['supervised_tokens'] for v in stages.values())/n,'stages':stages,'scope':'unique frozen heldout oracle teacher-forced targets; not model rollout success'}

def verify_completed_accounting(record,plan,args,initial,frozen):
    need(record.get('initial_state_sha256')==initial and record.get('frozen_state_sha256')==frozen and record.get('final_state_sha256')!=initial,'completed arm identity mismatch')
    steps=record.get('by_update')
    need(isinstance(steps,list) and len(steps)==args.updates,'completed update count mismatch')
    for step in steps:
        need(step.get('logical_supervised_tokens')==args.supervised_budget and step.get('logical_sequence_tokens')==plan['per_update_logical_sequence_tokens'] and step.get('physical_sequence_tokens')==plan['per_update_physical_sequence_tokens'] and step.get('unique_forwards')==plan['per_update_unique_forwards'],'completed arm accounting mismatch')

def restore_completed(model,params,record,checkpoint,plan,args,initial,frozen,evaluation,pad):
    import torch
    from safetensors.torch import load_file
    verify_completed_accounting(record,plan,args,initial,frozen)
    file=checkpoint/'adapter.safetensors';need(file_hash(file)==record.get('adapter_sha256'),'completed adapter hash mismatch')
    tensors=load_file(str(file),device='cpu');need(set(tensors)==adapter_names(model),'completed adapter tensor set mismatch')
    with torch.no_grad():
        for k,v in tensors.items():
            need(v.shape==params[k].shape and v.dtype==params[k].dtype and bool(torch.isfinite(v).all()),'completed adapter tensor mismatch')
            params[k].copy_(v)
    need(parameter_digest(model)==record['final_state_sha256'] and subset_digest(model,False)==frozen,'completed checkpoint state mismatch')
    need(evaluate_stages(model,evaluation['rows'],args,pad)==record.get('heldout'),'completed checkpoint heldout reevaluation mismatch')
    return record


def execute(data,evaluation,plans,args,out):
    import torch
    import transformers
    seed_all(args.seed,args.threads)
    base_files=source_identity(args.model)
    need(base_files['weights_sha256']=={'model.safetensors':args.base_weights_sha256},'pinned base weights mismatch')
    meta=data['manifest']['tokenizer'];token_dir=Path(args.model_tokenizer).resolve(strict=True)
    need(all(file_hash(token_dir/name)==h for name,h in meta['assets_sha256'].items()),'tokenizer identity mismatch')
    need(file_hash(Path(args.model)/'config.json')==meta['assets_sha256']['config.json'],'base config mismatch')
    model=attach_adapters(load_base(args.model,args.dtype),args.rank,args.alpha)
    # Multiplicity compression is only valid for deterministic model execution.
    need(getattr(model.config,'attention_dropout',None)==0 and all(not isinstance(m,torch.nn.Dropout) or m.p==0 for m in model.modules()),'weighted compression requires no dropout')
    need(all(max(r['input_ids'])<model.config.vocab_size and len(r['input_ids'])<=model.config.max_position_embeddings for r in data['rows']+evaluation['rows']),'model context or vocab mismatch')
    initial=parameter_digest(model);frozen=subset_digest(model,False);init_adapter=subset_digest(model,True)
    params=dict(model.named_parameters());initial_tensors={k:params[k].detach().clone() for k in adapter_names(model)}
    baseline=evaluate_stages(model,evaluation['rows'],args,meta['eos_id'])
    baseline_path=out/'baseline-eval.json'
    if baseline_path.exists():need(args.resume and read_json(baseline_path)==baseline,'baseline reevaluation mismatch')
    else:write_json(baseline_path,baseline)
    arms={}
    for a in ARMS:
        seed_all(args.seed,args.threads)
        with torch.no_grad():
            for k,v in initial_tensors.items():params[k].copy_(v)
        model.zero_grad(set_to_none=True);need(parameter_digest(model)==initial,'arm initial state mismatch')
        previous=out/(a+'-result.json');checkpoint=out/a
        if previous.exists() or checkpoint.exists():
            need(args.resume and previous.is_file() and checkpoint.is_dir(),'unsealed or unexpected existing arm; preserve it and inspect before retry')
            arms[a]=restore_completed(model,params,read_json(previous),checkpoint,plans[a],args,initial,frozen,evaluation,meta['eos_id'])
            print(f'{a}: revalidated completed arm; no new optimizer updates',flush=True);continue
        optimizer=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=args.lr,weight_decay=args.weight_decay)
        model.train();steps=[]
        for _ in range(args.updates):
            step=weighted_step(model,data['rows'],plans[a]['counts'],optimizer,args,meta['eos_id'])
            need(step['logical_supervised_tokens']==args.supervised_budget and step['logical_sequence_tokens']==plans[a]['per_update_logical_sequence_tokens'] and step['physical_sequence_tokens']==plans[a]['per_update_physical_sequence_tokens'] and step['unique_forwards']==plans[a]['per_update_unique_forwards'],'actual plan accounting mismatch')
            steps.append(step)
        end=parameter_digest(model);adapter=subset_digest(model,True)
        need(subset_digest(model,False)==frozen and adapter!=init_adapter and end!=initial,'base changed or adapter did not update')
        post=evaluate_stages(model,evaluation['rows'],args,meta['eos_id'])
        arms[a]={'initial_state_sha256':initial,'final_state_sha256':end,'frozen_state_sha256':frozen,'adapter_sha256':save_adapter(model,out/a),'by_update':steps,'heldout':post}
        write_json(out/(a+'-result.json'),arms[a]);print(f'{a}: {args.updates} updates; heldout NLL {post["nll_per_token"]:.6f}',flush=True)
        del optimizer;gc.collect()
    need(source_identity(args.model)==base_files,'base files changed')
    # Difference in differences is descriptive in a single seed tiny pilot.
    vals={a:arms[a]['heldout']['nll_per_token'] for a in ARMS}
    diffs={'cdup_observed':vals['observed_cdup']-vals['observed_uniform'],'cdup_mixed':vals['mixed_cdup']-vals['mixed_uniform'],'oracle_uniform':vals['mixed_uniform']-vals['observed_uniform'],'oracle_cdup':vals['mixed_cdup']-vals['observed_cdup']}
    diffs['interaction']=diffs['cdup_mixed']-diffs['cdup_observed']
    result={'schema':'dsh-hindsight-tuner/factorial-experiment@1','scope':'actual isolated local diagnostic LoRA updates on V9 mixed eval-only source; no general training promotion or task success claim','model':{'base_files':base_files,'initial_state_sha256':initial,'frozen_state_sha256':frozen,'rank':args.rank,'alpha':args.alpha,'targets':list(TARGETS),'dtype':args.dtype,'parameters':sum(p.numel() for p in model.parameters()),'trainable_parameters':sum(p.numel() for p in model.parameters() if p.requires_grad),'torch':torch.__version__,'transformers':transformers.__version__},'baseline':baseline,'arms':arms,'nll_contrasts':diffs,'source_data_sha256':data['data_sha256'],'holdout_data_sha256':evaluation['data_sha256'],'plan_sha256':file_hash(out/'plan.json'),'updates_per_arm':args.updates,'logical_supervised_per_update':args.supervised_budget,'replay_supervised_per_mixed_update':args.replay_budget,'heldout_policy_rollouts_executed':False}
    write_json(out/'experiment-result.json',result)
    return result

def main():
    p=argparse.ArgumentParser()
    for k in ('input','eval-dataset','split-proof','split-proof-sha256','source-journal-hash','input-data-sha256','out'):p.add_argument('--'+k,required=True)
    p.add_argument('--supervised-budget',type=int,required=True);p.add_argument('--replay-budget',type=int,required=True);p.add_argument('--updates',type=int,required=True);p.add_argument('--execute',action='store_true');p.add_argument('--acknowledge-oracle-replay',action='store_true');p.add_argument('--resume',action='store_true')
    p.add_argument('--model');p.add_argument('--model-tokenizer');p.add_argument('--base-weights-sha256');p.add_argument('--device',choices=['cpu'],default='cpu');p.add_argument('--dtype',choices=['bfloat16','float32'],default='bfloat16');p.add_argument('--rank',type=int,default=4);p.add_argument('--alpha',type=float,default=8);p.add_argument('--threads',type=int,default=6);p.add_argument('--seed',type=int,default=42);p.add_argument('--lr',type=float,default=1e-3);p.add_argument('--weight-decay',type=float,default=0.);p.add_argument('--max-grad-norm',type=float,default=1.);p.add_argument('--tail-logits',action='store_true')
    args=p.parse_args();need(not args.execute or (args.acknowledge_oracle_replay and args.model and args.model_tokenizer and args.base_weights_sha256),'execution requires explicit oracle experiment acknowledgment, model and pinned weights')
    need(all(math.isfinite(v) for v in (args.lr,args.weight_decay,args.max_grad_norm,args.alpha)) and args.lr>0 and args.weight_decay>=0 and args.max_grad_norm>0 and args.alpha>0 and 1<=args.threads<=64 and 0<=args.seed<2**32,'invalid optimizer settings')
    proof_path=Path(args.split_proof);need(file_hash(proof_path)==args.split_proof_sha256,'split proof hash mismatch');proof=read_json(proof_path)
    data=read_dataset(args.input,'evaluation-only');evaluation=read_dataset(args.eval_dataset,'evaluation-only');need(data['data_sha256']==args.input_data_sha256,'input data pin mismatch')
    validate_inputs(data,evaluation,proof,args.source_journal_hash);plans=make_factorial_plan(data['rows'],args.supervised_budget,args.replay_budget,args.updates)
    out=Path(args.out).resolve()
    plan_payload={'schema':'dsh-hindsight-tuner/factorial-plan@1','source_data_sha256':data['data_sha256'],'source_manifest_sha256':data['manifest_sha256'],'holdout_data_sha256':evaluation['data_sha256'],'holdout_manifest_sha256':evaluation['manifest_sha256'],'split_proof_sha256':args.split_proof_sha256,'sourceJournalHash':args.source_journal_hash,'campaignHash':proof['campaignHash'],'settings':{'supervised_per_update':args.supervised_budget,'replay_per_mixed_update':args.replay_budget,'updates':args.updates,'seed':args.seed,'lr':args.lr,'rank':args.rank,'alpha':args.alpha,'dtype':args.dtype,'threads':args.threads,'weight_decay':args.weight_decay,'max_grad_norm':args.max_grad_norm,'tail_logits':args.tail_logits},'schedules':plans,'scope':'source-stratified exact quotas; compressed deterministic repeats, logical not equal physical compute'}
    if args.resume:
        need(args.execute and out.is_dir() and not (out/'experiment-result.json').exists() and read_json(out/'plan.json')==plan_payload,'resume requires identical unfinished experiment plan')
    else:
        out.mkdir(mode=0o700);write_json(out/'plan.json',plan_payload)
    if args.execute:execute(data,evaluation,plans,args,out)
    else:print('4 exact source-stratified schedules; no optimizer updates',flush=True)
if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-factorial:',e,file=sys.stderr);sys.exit(1)
