#!/usr/bin/env python3
"""V13 explicit synthetic oracle warm-start diagnostic. No heldout answers are
materialized or loaded for training. One balanced read/write optimizer step."""
import argparse
import math
import sys
from pathlib import Path
from trajectory_train import need,read_dataset,check_holdout,read_json,file_hash,write_json,seed_all,parameter_digest,collate,causal_loss,prefix_hash
from trajectory_factorial_policy import validate_factorial
from trajectory_lora import load_adapter_model,subset_digest,save_adapter

def curriculum_data(dataset,proof_path,proof_sha,source):
    p=Path(proof_path);need(file_hash(p)==proof_sha,'curriculum proof pin mismatch');proof=read_json(p)
    data=read_dataset(dataset,'evaluation-only');meta=data['manifest']['source'];rows=data['rows']
    need(proof['schema']=='dsh-hindsight-tuner/curriculum-proof@1' and meta.get('purpose')=='evaluation-only' and meta.get('campaignComparisonReady') is False and meta.get('campaignHash')==proof['planHash'] and meta.get('examplesHash')==proof['examplesHash'],'curriculum provenance mismatch')
    train=set(proof['trainTaskIds']);held=set(proof['heldoutTaskIds']);need(len(train)==12 and len(held)==12 and not train&held and proof['verifiedOracleEpisodes']==12 and proof['uniqueReads']==4 and proof['uniqueWrites']==12 and len(rows)==16,'curriculum train/heldout scope mismatch')
    need(all(r['taskId'] in train and r['source']=='observed' and r['verifierId']=='fixture-revenue-v2' and r['step'] in (1,2) for r in rows),'unexpected curriculum decision provenance')
    need(len({(r['stateHash'],r['actionHash']) for r in rows})==16 and len({prefix_hash(r) for r in rows})==16,'duplicate training state/action/prefix')
    need(sum(r['step']==1 for r in rows)==4 and {r['taskId'] for r in rows if r['step']==2}==train,'curriculum target coverage mismatch')
    check_holdout(source,data) # exact ID/state/prefix disjoint from earlier V10 source
    return data,proof

def grouped(rows):
    g={'read':[r for r in rows if r['step']==1],'write':[r for r in rows if r['step']==2]}
    need(sum(map(len,g.values()))==len(rows) and all(g.values()),'required read/write groups')
    return g

def balanced_step(model,rows,optimizer,pad,tail_logits=True,max_grad_norm=1.0):
    import torch
    g=grouped(rows);optimizer.zero_grad(set_to_none=True);stats={}
    for phase,rs in g.items():
        total=sum(r['supervised_tokens'] for r in rs);need(total>0,'empty target group')
        loss_sum=0.;seen=seq=correct=projected=0
        for r in rs:
            loss,n,c,p=causal_loss(model,collate([r],pad,'cpu'),tail_logits)
            (loss/(2*total)).backward();loss_sum+=loss.item();seen+=n;seq+=r['sequence_tokens'];correct+=c;projected+=p
        need(seen==total,'group supervision mismatch')
        stats[phase]={'unique_forwards':len(rs),'supervised_tokens':seen,'sequence_tokens':seq,'projected_positions':projected,'loss_sum':loss_sum,'nll':loss_sum/seen,'token_accuracy':correct/seen,'objective_weight':.5}
    gradient=float(torch.nn.utils.clip_grad_norm_(model.parameters(),max_grad_norm,error_if_nonfinite=True));optimizer.step()
    return {'groups':stats,'balanced_nll':sum(x['nll']*.5 for x in stats.values()),'gradient_norm_before_clip':gradient,'optimizer_updates':1}

def validate_warm_result(root,result_sha,original_result,original_plan,data,proof,proof_sha):
    root=Path(root);f=root/'curriculum-result.json';need(file_hash(f)==result_sha,'curriculum result pin mismatch');r=read_json(f);m=original_result['model'];old=original_result['arms']['mixed_cdup']
    need(r['schema']=='dsh-hindsight-tuner/curriculum-warm-start@1' and r['original_plan_sha256']==original_result['plan_sha256'] and r['source_data_sha256']==data['data_sha256'] and r['source_manifest_sha256']==data['manifest_sha256'] and r['proof_sha256']==proof_sha and r['planHash']==proof['planHash'],'curriculum result data/plan mismatch')
    need(r['initial_state_sha256']==old['final_state_sha256'] and r['frozen_state_sha256']==m['frozen_state_sha256'] and r['final_state_sha256']!=r['initial_state_sha256'] and r['optimizer_updates']==1 and file_hash(root/'targeted'/'adapter.safetensors')==r['adapter_sha256'],'warm checkpoint identity mismatch')
    g=grouped(data['rows']);need(set(r['step']['groups'])==set(g) and all(r['step']['groups'][k]['unique_forwards']==len(rs) and r['step']['groups'][k]['supervised_tokens']==sum(x['supervised_tokens'] for x in rs) and r['step']['groups'][k]['objective_weight']==.5 for k,rs in g.items()),'phase accounting mismatch')
    return r

def execute(args):
    need(args.acknowledge_synthetic_oracle,'explicit synthetic oracle training acknowledgment required')
    root,original,plan,source,_=validate_factorial(args.factorial_output,args.dataset,args.heldout_dataset,args.split_proof,args.factorial_result_sha256)
    data,proof=curriculum_data(args.curriculum_dataset,args.curriculum_proof,args.curriculum_proof_sha256,source)
    need(1<=args.threads<=64 and math.isfinite(args.lr) and args.lr>0,'invalid optimizer settings')
    import torch
    seed_all(plan['settings']['seed'],args.threads);m=original['model'];old=original['arms']['mixed_cdup'];model=load_adapter_model(args.base_model,root/'mixed_cdup',{**m,'kind':'local-lora-qwen2'},plan['settings']['seed'])
    initial=parameter_digest(model);need(initial==old['final_state_sha256'] and subset_digest(model,False)==m['frozen_state_sha256'],'warm start mismatch')
    need(getattr(model.config,'attention_dropout',None)==0 and all(not isinstance(x,torch.nn.Dropout) or x.p==0 for x in model.modules()),'must be deterministic dropout-free')
    for name,h in data['manifest']['tokenizer']['assets_sha256'].items():need(file_hash(Path(args.base_model)/name)==h,'pinned tokenizer/base asset mismatch')
    out=Path(args.out);out.mkdir(mode=0o700)
    g=grouped(data['rows']);write_json(out/'objective-plan.json',{'optimization':'one balanced full-batch AdamW step, mean of read and write per-token NLL, every unique target once','groups':{k:{'unique':len(v),'tokens':sum(x['supervised_tokens'] for x in v),'weight':.5} for k,v in g.items()},'lr':args.lr,'source_data_sha256':data['data_sha256'],'proof_sha256':args.curriculum_proof_sha256,'initial_state_sha256':initial})
    print('one full-batch optimizer step, groups',[(k,len(v),sum(x['supervised_tokens'] for x in v)) for k,v in g.items()],flush=True)
    opt=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=args.lr,weight_decay=0);model.train()
    step=balanced_step(model,data['rows'],opt,data['manifest']['tokenizer']['eos_id'])
    final=parameter_digest(model);need(final!=initial and subset_digest(model,False)==m['frozen_state_sha256'],'adapter or frozen state mismatch')
    result={'schema':'dsh-hindsight-tuner/curriculum-warm-start@1','original_result_sha256':args.factorial_result_sha256,'original_plan_sha256':original['plan_sha256'],'planHash':proof['planHash'],'proof_sha256':args.curriculum_proof_sha256,'source_data_sha256':data['data_sha256'],'source_manifest_sha256':data['manifest_sha256'],'initial_state_sha256':initial,'final_state_sha256':final,'frozen_state_sha256':m['frozen_state_sha256'],'adapter_sha256':save_adapter(model,out/'targeted'),'optimizer_updates':1,'lr':args.lr,'threads':args.threads,'seed':plan['settings']['seed'],'step':step,'scope':'actual synthetic oracle warm-start diagnostic; no heldout targets trained; frozen original checkpoint preserved'}
    write_json(out/'curriculum-result.json',result);print('completed one actual optimizer step',final,flush=True)
    return result

def main():
    p=argparse.ArgumentParser()
    for k in ('factorial-output','factorial-result-sha256','dataset','heldout-dataset','split-proof','base-model','curriculum-dataset','curriculum-proof','curriculum-proof-sha256','out'):p.add_argument('--'+k,required=True)
    p.add_argument('--acknowledge-synthetic-oracle',action='store_true');p.add_argument('--threads',type=int,default=2);p.add_argument('--lr',type=float,default=1e-3);execute(p.parse_args())

if __name__=='__main__':
    try:main()
    except Exception as e:print('curriculum:',e,file=sys.stderr);sys.exit(1)
