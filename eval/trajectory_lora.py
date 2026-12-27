#!/usr/bin/env python3
"""Low-rank local Qwen2 reference SFT, no remote code or implicit downloads.
Freeze every base tensor, train only q_proj/v_proj rank-r residuals, store safe
adapter tensors only. V4's exact token/update planner and loss are unchanged.
"""
import argparse
import gc
import math
import shutil
import sys
from pathlib import Path
from trajectory_train import (need,read_dataset,check_holdout,make_plan,seed_all,
    parameter_digest,train_arm,measure_eval,file_hash,write_json)

TARGETS=('q_proj','v_proj')


def adapter_names(model):
    return {k for k,_ in model.named_parameters() if k.endswith(('.lora_A','.lora_B'))}


def attach_adapters(model,rank,alpha):
    import torch
    from torch import nn
    need(type(rank) is int and 1<=rank<=64 and math.isfinite(alpha) and alpha>0,'invalid LoRA parameters')
    need(model.config.model_type=='qwen2','only Qwen2 supported')
    class LowRank(nn.Module):
        def __init__(self,base):
            super().__init__();self.base=base;self.scale=alpha/rank
            self.lora_A=nn.Parameter(torch.empty(rank,base.in_features,device=base.weight.device,dtype=torch.float32))
            self.lora_B=nn.Parameter(torch.zeros(base.out_features,rank,device=base.weight.device,dtype=torch.float32))
            nn.init.kaiming_uniform_(self.lora_A,a=math.sqrt(5))
        def forward(self,x):
            out=self.base(x);delta=(x.float()@self.lora_A.T)@self.lora_B.T
            return out+(delta*self.scale).to(out.dtype)
    for p in model.parameters():p.requires_grad_(False)
    layers=model.model.layers;need(len(layers)==model.config.num_hidden_layers,'unsupported Qwen2 layout')
    for layer in layers:
        for name in TARGETS:
            base=getattr(layer.self_attn,name);need(isinstance(base,nn.Linear) and rank<=min(base.in_features,base.out_features),'unsupported projection or rank')
            setattr(layer.self_attn,name,LowRank(base))
    names=adapter_names(model);need(len(names)==len(layers)*len(TARGETS)*2 and names=={k for k,p in model.named_parameters() if p.requires_grad},'unexpected trainable tensor set');return model


def subset_digest(model,adapter):
    class Subset:
        def state_dict(self):return {k:v for k,v in model.state_dict().items() if (k.endswith(('.lora_A','.lora_B')))==adapter}
    return parameter_digest(Subset())


def source_identity(path):
    p=Path(path).resolve(strict=True);weights=sorted(p.glob('*.safetensors'));need(p.is_dir() and weights,'local safetensors model required')
    return {'config_sha256':file_hash(p/'config.json'),'weights_sha256':{f.name:file_hash(f) for f in weights}}


def load_base(path,dtype):
    import torch
    from transformers import AutoModelForCausalLM
    need(dtype in ('bfloat16','float32'),'invalid base dtype')
    return AutoModelForCausalLM.from_pretrained(str(Path(path).resolve(strict=True)),local_files_only=True,trust_remote_code=False,use_safetensors=True,dtype=getattr(torch,dtype))


def save_adapter(model,path):
    from safetensors.torch import save_file
    path=Path(path);path.mkdir(mode=0o700);names=adapter_names(model)
    tensors={k:v.detach().cpu().contiguous() for k,v in model.named_parameters() if k in names}
    save_file(tensors,str(path/'adapter.safetensors'));return file_hash(path/'adapter.safetensors')


def load_adapter_model(base,checkpoint,identity,seed):
    import torch
    from safetensors.torch import load_file
    need(identity.get('kind')=='local-lora-qwen2' and identity.get('targets')==list(TARGETS) and source_identity(base)==identity['base_files'],'base model identity mismatch')
    torch.manual_seed(seed);model=attach_adapters(load_base(base,identity['dtype']),identity['rank'],identity['alpha'])
    state=load_file(str(Path(checkpoint)/'adapter.safetensors'),device='cpu');params=dict(model.named_parameters());names=adapter_names(model)
    need(set(state)==names,'adapter tensor set mismatch')
    with torch.no_grad():
        for k in sorted(names):
            t=state[k];need(t.shape==params[k].shape and t.dtype==params[k].dtype and bool(torch.isfinite(t).all()),'invalid adapter tensor');params[k].copy_(t)
    need(subset_digest(model,False)==identity['frozen_state_sha256'],'frozen base parameter mismatch');return model


def main():
    p=argparse.ArgumentParser();p.add_argument('--input',required=True);p.add_argument('--eval-dataset');p.add_argument('--model',required=True);p.add_argument('--model-tokenizer',required=True);p.add_argument('--out',required=True);p.add_argument('--updates',type=int,required=True);p.add_argument('--seed',type=int,default=42);p.add_argument('--threads',type=int,default=4);p.add_argument('--microbatch',type=int,default=1);p.add_argument('--rank',type=int,default=4);p.add_argument('--alpha',type=float,default=8.);p.add_argument('--dtype',choices=['float32','bfloat16'],default='bfloat16');p.add_argument('--lr',type=float,default=1e-3);p.add_argument('--weight-decay',type=float,default=0.);p.add_argument('--max-grad-norm',type=float,default=1.);p.add_argument('--device',default='cpu',choices=['cpu']);p.add_argument('--tail-logits',action='store_true');args=p.parse_args()
    need(1<=args.updates<=10000 and 1<=args.microbatch<=256 and 1<=args.threads<=64 and 0<=args.seed<2**32 and all(math.isfinite(v) for v in (args.lr,args.weight_decay,args.max_grad_norm)) and args.lr>0 and args.weight_decay>=0 and args.max_grad_norm>0,'invalid training settings')
    data=read_dataset(args.input,'training');evaluation=read_dataset(args.eval_dataset,'evaluation-only') if args.eval_dataset else None
    if evaluation:check_holdout(data,evaluation)
    meta=data['manifest']['tokenizer'];token_dir=Path(args.model_tokenizer).resolve(strict=True)
    for name,h in meta['assets_sha256'].items():need(file_hash(token_dir/name)==h,f'tokenizer mismatch: {name}')
    groups,plans=make_plan(data,args.updates,args.microbatch,args.seed);base_files=source_identity(args.model);out=Path(args.out).resolve();out.mkdir(mode=0o700)
    try:
        import torch,transformers
        arms={};initial=None;frozen=None;counts=None;baseline=None
        for arm in ('uniform','cdup'):
            seed_all(args.seed,args.threads);model=attach_adapters(load_base(args.model,args.dtype),args.rank,args.alpha)
            allrows=data['rows']+(evaluation['rows'] if evaluation else []);need(all(max(r['input_ids'])<model.config.vocab_size and len(r['input_ids'])<=model.config.max_position_embeddings for r in allrows),'model context or vocab mismatch')
            start=parameter_digest(model);base_before=subset_digest(model,False);a_before=subset_digest(model,True)
            current_counts={'parameters':sum(p.numel() for p in model.parameters()),'trainable_parameters':sum(p.numel() for p in model.parameters() if p.requires_grad)}
            if initial is None:
                initial=start;frozen=base_before;counts=current_counts;baseline_file=save_adapter(model,out/'baseline')
            need(start==initial and base_before==frozen and counts==current_counts,'arms start differently')
            before=measure_eval(model,evaluation['rows'],args.microbatch,meta['eos_id'],args.device,args.tail_logits) if evaluation else None
            if before is not None:
                if baseline is None:baseline=before
                need(before==baseline,'baseline evaluation differs')
            actual=train_arm(model,data['rows'],groups[arm],plans[arm],args,meta['eos_id']);end=parameter_digest(model);a_after=subset_digest(model,True)
            need(subset_digest(model,False)==frozen and a_after!=a_before and end!=start,'frozen base changed or adapter did not update')
            after=measure_eval(model,evaluation['rows'],args.microbatch,meta['eos_id'],args.device,args.tail_logits) if evaluation else None
            arms[arm]={'initial_state_sha256':start,'final_state_sha256':end,'initial_adapter_sha256':a_before,'final_adapter_sha256':a_after,'frozen_state_sha256':frozen,'adapter_file_sha256':save_adapter(model,out/arm),'actual':actual,'evaluation_before':before,'evaluation_after':after};print(f'trained {arm}: {actual["supervised_tokens"]} supervised tokens, {actual["updates"]} updates',flush=True);del model;gc.collect()
        need(source_identity(args.model)==base_files,'base files changed during training')
        kind=data['manifest']['comparison']['budget_kind'];budget=data['manifest']['comparison']['budget']
        model_id={'kind':'local-lora-qwen2','base_files':base_files,'dtype':args.dtype,'rank':args.rank,'alpha':args.alpha,'targets':list(TARGETS),'frozen_state_sha256':frozen,'pretrained_status':'operator-supplied local source; file and parameter hashes verified'}
        controls={'same_initial_parameter_hash':True,'same_updates':True,'same_supervised_tokens':arms['uniform']['actual']['supervised_tokens']==arms['cdup']['actual']['supervised_tokens'],'same_sequence_tokens':arms['uniform']['actual']['sequence_tokens']==arms['cdup']['actual']['sequence_tokens'],'frozen_base_unchanged':True}
        manifest={'schema':'dsh-hindsight-tuner/sft-trainer@1','data_sha256':data['data_sha256'],'manifest_sha256':data['manifest_sha256'],'evaluation_sha256':evaluation['data_sha256'] if evaluation else None,'budget_kind':kind,'budget':budget,'settings':{k:v for k,v in vars(args).items() if k not in ('input','out','model','model_tokenizer','eval_dataset')},'plans':plans,'training':{'controls':controls,'model':model_id,'parameter_counts':counts,'torch':torch.__version__,'transformers':transformers.__version__,'initial_state_sha256':initial,'baseline_adapter_file_sha256':baseline_file,'arms':arms},'scope':'actual LoRA updates, equal selected token budget, frozen base; not task success or equal FLOPs'};write_json(out/'training-manifest.json',manifest)
    except Exception:shutil.rmtree(out);raise

if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-lora:',e,file=sys.stderr);sys.exit(1)
