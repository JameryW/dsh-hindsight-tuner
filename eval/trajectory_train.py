#!/usr/bin/env python3
"""Optional local SFT trainer for verified V3 token arrays.
No retokenization, implicit download, upload, model replacement or train/eval
split guessing. Small single-device full-parameter FP32 reference path.
"""
import argparse
import bisect
import hashlib
import inspect
import json
import math
import os
import random
import re
import shutil
import sys
from pathlib import Path
from trajectory_tokenize import IGNORE, PROFILE, TEMPLATE_SHA, arm_summary, file_hash, strict_json, write_json

SCHEMA='dsh-hindsight-tuner/token-sft@1'
MAX_DATA_BYTES=128*1024*1024
MAX_DRAWS=100_000


def need(condition,reason):
    if not condition:raise ValueError(reason)


def read_json(path):return strict_json(path.read_text(encoding='utf-8'))


def read_dataset(directory, purpose):
    directory=Path(directory).resolve(strict=True);mf=directory/'token-manifest.json';jf=directory/'tokenized.jsonl'
    need(mf.stat().st_size<=8*1024*1024 and jf.stat().st_size<=MAX_DATA_BYTES,'dataset size limit exceeded')
    mbytes=mf.read_bytes();jbytes=jf.read_bytes();need(len(mbytes)<=8*1024*1024 and len(jbytes)<=MAX_DATA_BYTES,'dataset size limit exceeded')
    mhash=hashlib.sha256(mbytes).hexdigest();jhash=hashlib.sha256(jbytes).hexdigest()
    data=strict_json(mbytes.decode('utf-8'));need(data.get('schema')==SCHEMA,'unsupported token dataset schema')
    source=data.get('source',{});need(source.get('purpose','training')==purpose,'dataset purpose mismatch')
    if 'campaignHash' in source:
        need(isinstance(source['campaignHash'],str) and re.fullmatch(r'[a-f0-9]{64}',source['campaignHash']) and type(source.get('campaignComparisonReady')) is bool,'invalid collection campaign provenance')
        need(purpose!='training' or source['campaignComparisonReady'] is True,'collection campaign is not ready for training')
    need(data.get('files_sha256',{}).get('tokenized.jsonl')==jhash,'token dataset file hash mismatch')
    meta=data.get('tokenizer',{});need(meta.get('profile')==PROFILE and meta.get('template_sha256')==TEMPLATE_SHA and isinstance(meta.get('assets_sha256'),dict) and all(name in meta['assets_sha256'] for name in ('tokenizer.json','tokenizer_config.json')) and type(meta.get('eos_id')) is int and meta['eos_id']>=0,'missing tokenizer identity')
    rows=[strict_json(line) for line in jbytes.decode('utf-8').splitlines() if line.strip()]
    need(rows and data.get('unique_decisions')==len(rows),'empty or mismatched token pool')
    seen=set()
    for r in rows:
        key=(r.get('sessionId'),r.get('step'));need(isinstance(key[0],str) and key[0] and type(key[1]) is int and key not in seen,'invalid or duplicate decision ID');seen.add(key)
        ids,labels,mask=r.get('input_ids'),r.get('labels'),r.get('attention_mask');p=r.get('prefix_tokens')
        need(isinstance(ids,list) and isinstance(labels,list) and isinstance(mask,list) and len(ids)==len(labels)==len(mask) and type(p) is int and 1<=p<len(ids),'invalid training arrays or prefix')
        need(all(type(x) is int and x>=0 for x in ids) and all(type(x) is int and x==1 for x in mask),'invalid token IDs/attention mask')
        need(all(type(x) is int for x in labels) and labels[:p]==[IGNORE]*p and labels[p:]==ids[p:] and ids[-1]==meta['eos_id'],'invalid causal target mask/EOS')
        need(r.get('sequence_tokens')==len(ids) and r.get('supervised_tokens')==len(ids)-p and len(ids)<=data['max_length'],'inconsistent token accounting')
        need(all(isinstance(r.get(k),str) and r[k] for k in ('taskId','stateHash','actionHash','cohortKey','stage','receiptId','verifierId','snapshotId')),'missing decision provenance')
        for arm in ('uniform','cdup'):
            n=r.get(arm+'_draws');need(type(n) is int and 0<=n<=MAX_DRAWS,'invalid draw count')
    cmp=data.get('comparison',{});kind=cmp.get('budget_kind');budget=cmp.get('budget')
    need(kind in ('supervised','sequence') and type(budget) is int and budget>0 and cmp.get('equal_budget') is True,'invalid token-budget manifest')
    for arm in ('uniform','cdup'):
        counts=[r[arm+'_draws'] for r in rows];need(0<sum(counts)<=MAX_DRAWS,'empty/too large arm schedule')
        measured=arm_summary(rows,counts)
        need(measured==cmp.get(arm) and measured[kind+'_tokens']==budget,'manifest arm totals/draws do not match dataset')
    return {'manifest':data,'rows':rows,'manifest_sha256':mhash,'data_sha256':jhash,'purpose':purpose}


def prefix_hash(r):
    return hashlib.sha256(json.dumps(r['input_ids'][:r['prefix_tokens']],separators=(',',':')).encode()).hexdigest()


def check_holdout(train,evaluation):
    t,e=train['manifest']['tokenizer'],evaluation['manifest']['tokenizer']
    for k in ('profile','assets_sha256','template_sha256','eos_id'):
        need(t.get(k)==e.get(k),'evaluation tokenizer differs')
    for field in ('taskId','stateHash'):
        need(not set(r[field] for r in train['rows'])&set(r[field] for r in evaluation['rows']),f'train/eval overlap: {field}')
    need(not set(map(prefix_hash,train['rows']))&set(map(prefix_hash,evaluation['rows'])),'train/eval rendered prefix overlap')


def plan_arm(rows,arm,kind,updates,seed):
    seq=[i for i,r in enumerate(rows) for _ in range(r[arm+'_draws'])]
    need(type(updates) is int and 1<=updates<=len(seq),'fixed updates exceed whole-decision draws')
    random.Random(seed).shuffle(seq)
    cost=kind+'_tokens';cumulative=[0]
    for i in seq:cumulative.append(cumulative[-1]+rows[i][cost])
    cuts=[0]
    for k in range(1,updates):
        lo=cuts[-1]+1;hi=len(seq)-(updates-k);target=cumulative[-1]*k/updates
        j=bisect.bisect_left(cumulative,target,lo,hi+1)
        candidates=[max(lo,min(hi,j)),max(lo,min(hi,j-1))]
        cuts.append(min(candidates,key=lambda i:(abs(cumulative[i]-target),i)))
    cuts.append(len(seq));groups=[seq[a:b] for a,b in zip(cuts,cuts[1:])]
    need(len(groups)==updates and all(groups),'invalid optimizer grouping')
    return groups


def summarize_plan(rows,groups,microbatch):
    steps=[]
    for g in groups:
        step={'examples':len(g),'supervised_tokens':sum(rows[i]['supervised_tokens'] for i in g),'sequence_tokens':sum(rows[i]['sequence_tokens'] for i in g),'padded_tokens':0,'attention_square_proxy':0,'microbatches':0}
        for start in range(0,len(g),microbatch):
            chunk=g[start:start+microbatch];length=max(rows[i]['sequence_tokens'] for i in chunk)
            step['padded_tokens']+=length*len(chunk);step['attention_square_proxy']+=length*length*len(chunk);step['microbatches']+=1
        steps.append(step)
    totals={k:sum(s[k] for s in steps) for k in steps[0]};totals['updates']=len(steps);totals['by_update']=steps
    return totals


def make_plan(data,updates,microbatch,seed):
    need(type(microbatch) is int and microbatch>=1,'invalid microbatch size')
    cmp=data['manifest']['comparison'];rows=data['rows'];kind=cmp['budget_kind'];budget=cmp['budget'];groups={};summary={}
    need(any(r['uniform_draws']!=r['cdup_draws'] for r in rows),'identical draw schedules; no treatment to compare')
    for arm in ('uniform','cdup'):
        g=plan_arm(rows,arm,kind,updates,seed);s=summarize_plan(rows,g,microbatch)
        need(s[kind+'_tokens']==budget and s['updates']==updates,'plan budget not exact')
        groups[arm]=g;summary[arm]=s
    return groups,summary


def collate(rows,pad_id,device):
    import torch
    length=max(len(r['input_ids']) for r in rows)
    ids=[];labels=[];masks=[]
    for r in rows:
        n=length-len(r['input_ids']);ids.append(r['input_ids']+[pad_id]*n);labels.append(r['labels']+[IGNORE]*n);masks.append(r['attention_mask']+[0]*n)
    tensors=[torch.tensor(v,dtype=torch.long,device=device) for v in (ids,labels,masks)]
    # Only positions >=1 are predicted by preceding causal logits.
    count=int(tensors[1][:,1:].ne(IGNORE).sum().item())
    need(count==sum(r['supervised_tokens'] for r in rows),'collator changed causal supervision count')
    need(not bool(((tensors[2]==0)&(tensors[1]!=IGNORE)).any().item()),'padding is supervised')
    return (*tensors,count)


def causal_loss(model,batch,tail_logits=False):
    import torch
    import torch.nn.functional as F
    ids,labels,mask,expected=batch;length=ids.shape[1];kwargs={}
    if tail_logits:
        need('logits_to_keep' in inspect.signature(model.forward).parameters,'model does not support explicit logits_to_keep')
        # Need the logit directly BEFORE the earliest supervised token.
        positions=torch.nonzero(labels.ne(IGNORE),as_tuple=False)
        need(positions.numel()>0,'no supervised tokens')
        start=int(positions[:,1].min().item())-1;need(start>=0,'target without causal predecessor')
        kwargs['logits_to_keep']=length-start
    output=model(input_ids=ids,attention_mask=mask,use_cache=False,**kwargs);logits=output.logits
    expected_length=kwargs.get('logits_to_keep',length)
    need(logits.ndim==3 and logits.shape[:2]==(ids.shape[0],expected_length),'model returned unexpected logit shape')
    tail_start=length-expected_length;targets=labels[:,tail_start+1:];pred=logits[:,:-1,:]
    count=int(targets.ne(IGNORE).sum().item());need(count==expected,'tail projection or shift lost supervision')
    loss=F.cross_entropy(pred.float().reshape(-1,pred.shape[-1]),targets.reshape(-1),ignore_index=IGNORE,reduction='sum')
    need(bool(torch.isfinite(loss).item()),'non-finite causal loss')
    correct=int(((pred.argmax(-1)==targets)&targets.ne(IGNORE)).sum().item())
    return loss,count,correct,expected_length*ids.shape[0]


def parameter_digest(model):
    import torch
    h=hashlib.sha256()
    for k,t in sorted(model.state_dict().items()):
        if not torch.is_tensor(t):raise ValueError('unsupported model state entry')
        h.update(json.dumps([k,str(t.dtype),list(t.shape)],separators=(',',':')).encode()+b'\0')
        h.update(t.detach().cpu().contiguous().reshape(-1).view(torch.uint8).numpy().tobytes())
    return h.hexdigest()


def measure_eval(model,rows,microbatch,pad_id,device,tail_logits):
    import torch
    model.eval();s=0.;n=0;correct=0;projected=0
    with torch.no_grad():
        for start in range(0,len(rows),microbatch):
            b=collate(rows[start:start+microbatch],pad_id,device);loss,c,k,p=causal_loss(model,b,tail_logits);s+=loss.item();n+=c;correct+=k;projected+=p
    need(n==sum(r['supervised_tokens'] for r in rows),'evaluation token-count drift')
    return {'supervised_tokens':n,'loss_sum':s,'nll_per_token':s/n,'token_accuracy':correct/n,'projected_positions':projected,'scope':'teacher-forced unique evaluation targets, not task success'}


def train_arm(model,rows,groups,plan,args,pad_id):
    import torch
    optimizer=torch.optim.AdamW(model.parameters(),lr=args.lr,weight_decay=args.weight_decay)
    model.train();updates=[]
    for g,expect in zip(groups,plan['by_update']):
        optimizer.zero_grad(set_to_none=True);den=expect['supervised_tokens'];seen=seq=padded=projected=correct=0;loss_sum=0.
        for start in range(0,len(g),args.microbatch):
            micro=[rows[i] for i in g[start:start+args.microbatch]];batch=collate(micro,pad_id,args.device)
            loss,count,hit,positions=causal_loss(model,batch,args.tail_logits)
            # All microbatches divide by the SAME group-wide supervised token
            # count. Do not average microbatch means or pad-token denominators.
            (loss/den).backward();seen+=count;correct+=hit;seq+=int(batch[2].sum().item());padded+=batch[0].numel();projected+=positions;loss_sum+=loss.item()
        need((seen,seq,padded)==(den,expect['sequence_tokens'],expect['padded_tokens']),'actual update accounting differs from plan')
        norm=torch.nn.utils.clip_grad_norm_(model.parameters(),args.max_grad_norm,error_if_nonfinite=True)
        optimizer.step()
        updates.append({'supervised_tokens':seen,'sequence_tokens':seq,'padded_tokens':padded,'projected_positions':projected,'loss_sum':loss_sum,'nll_per_token':loss_sum/seen,'token_accuracy':correct/seen,'gradient_norm_before_clip':float(norm)})
    actual={k:sum(u[k] for u in updates) for k in ('supervised_tokens','sequence_tokens','padded_tokens','projected_positions','loss_sum')};actual['updates']=len(updates);actual['nll_per_token']=actual['loss_sum']/actual['supervised_tokens'];actual['by_update']=updates
    need(all(actual[k]==plan[k] for k in ('updates','supervised_tokens','sequence_tokens','padded_tokens')),'actual arm token/update budget differs')
    return actual


def seed_all(seed,threads):
    import torch
    random.seed(seed);torch.manual_seed(seed);torch.set_num_threads(threads)
    if torch.cuda.is_available():torch.cuda.manual_seed_all(seed)
    torch.use_deterministic_algorithms(True)


def setup_model_factory(args,data):
    import torch
    from transformers import AutoConfig, AutoModelForCausalLM, Qwen2Config, Qwen2ForCausalLM
    meta=data['manifest']['tokenizer'];vocab=meta.get('configured_vocab_size') or meta.get('vocab_size');need(type(vocab) is int and vocab>meta['eos_id'],'invalid configured model vocab')
    if args.tiny_random_qwen:
        config=Qwen2Config(vocab_size=vocab,hidden_size=16,intermediate_size=32,num_hidden_layers=1,num_attention_heads=2,num_key_value_heads=1,max_position_embeddings=data['manifest']['max_length'],tie_word_embeddings=True,attention_dropout=0.,eos_token_id=meta['eos_id'],pad_token_id=meta['eos_id'])
        return lambda:Qwen2ForCausalLM(config),{'kind':'random-tiny-qwen2','config':config.to_dict(),'pretrained':False}
    p=Path(args.model).resolve(strict=True);need(p.is_dir(),'model must be a local directory')
    token_dir=Path(args.model_tokenizer or p).resolve(strict=True)
    for name,h in meta['assets_sha256'].items():
        # Model config may differ for a finetuned checkpoint; tokenizer files may not.
        if name=='config.json':continue
        f=token_dir/name;need(f.is_file() and file_hash(f)==h,f'model tokenizer asset mismatch: {name}')
    cfg=AutoConfig.from_pretrained(str(p),local_files_only=True,trust_remote_code=False)
    need(cfg.model_type=='qwen2' and cfg.vocab_size>=vocab and cfg.max_position_embeddings>=data['manifest']['max_length'],'local model configuration incompatible with tokenizer/context')
    weights=sorted(p.glob('*.safetensors'));need(weights,'safe local model weights required; no pickle loading')
    identity={'kind':'local-checkpoint','model_path_asserted':str(p),'config':cfg.to_dict(),'weights_sha256':{f.name:file_hash(f) for f in weights},'config_sha256':file_hash(p/'config.json'),'pretrained_status':'operator-supplied; not independently verified'}
    return lambda:AutoModelForCausalLM.from_pretrained(str(p),local_files_only=True,trust_remote_code=False,use_safetensors=True,dtype=torch.float32),identity


def train_experiment(data,evaluation,groups,plans,args):
    import torch, transformers
    need(args.device=='cpu' or (args.device.startswith('cuda') and torch.cuda.is_available()),'requested device unavailable')
    factory,identity=setup_model_factory(args,data);arms={};initial=None;baseline=None;parameter_counts=None;pad=data['manifest']['tokenizer']['eos_id']
    for arm in ('uniform','cdup'):
        seed_all(args.seed,args.threads);model=factory().to(args.device)
        vocab=model.config.vocab_size;allrows=data['rows']+(evaluation['rows'] if evaluation else [])
        need(all(max(r['input_ids'])<vocab for r in allrows),'token ID exceeds model vocabulary')
        need(all(len(r['input_ids'])<=model.config.max_position_embeddings for r in allrows),'train or evaluation sequence exceeds model context')
        counts={'parameters':sum(p.numel() for p in model.parameters()),'trainable_parameters':sum(p.numel() for p in model.parameters() if p.requires_grad)}
        if parameter_counts is None:parameter_counts=counts
        need(counts==parameter_counts,'different model parameter counts')
        start=parameter_digest(model)
        if initial is None:
            initial=start
            if args.save_checkpoints:model.save_pretrained(str(Path(args.out)/'baseline'),safe_serialization=True)
        need(start==initial,'arms did not start from identical parameters')
        before=measure_eval(model,evaluation['rows'],args.microbatch,pad,args.device,args.tail_logits) if evaluation else None
        if before is not None:
            if baseline is None:baseline=before
            need(before['supervised_tokens']==baseline['supervised_tokens'] and math.isclose(before['loss_sum'],baseline['loss_sum'],rel_tol=1e-7,abs_tol=1e-7),'baseline heldout loss differs between arms')
        actual=train_arm(model,data['rows'],groups[arm],plans[arm],args,pad)
        end=parameter_digest(model);need(end!=start,'no model state update observed')
        after=measure_eval(model,evaluation['rows'],args.microbatch,pad,args.device,args.tail_logits) if evaluation else None
        if args.save_checkpoints:model.save_pretrained(str(Path(args.out)/arm),safe_serialization=True)
        arms[arm]={'initial_state_sha256':start,'final_state_sha256':end,'actual':actual,'evaluation_before':before,'evaluation_after':after}
        del model
        if args.device.startswith('cuda'):torch.cuda.empty_cache()
    return {'controls':{'same_initial_parameter_hash':True,'same_updates':arms['uniform']['actual']['updates']==arms['cdup']['actual']['updates'],'same_supervised_tokens':arms['uniform']['actual']['supervised_tokens']==arms['cdup']['actual']['supervised_tokens'],'same_sequence_tokens':arms['uniform']['actual']['sequence_tokens']==arms['cdup']['actual']['sequence_tokens'],'same_padded_tokens':arms['uniform']['actual']['padded_tokens']==arms['cdup']['actual']['padded_tokens'],'same_per_update_selected_tokens':[u[data['manifest']['comparison']['budget_kind']+'_tokens'] for u in arms['uniform']['actual']['by_update']]==[u[data['manifest']['comparison']['budget_kind']+'_tokens'] for u in arms['cdup']['actual']['by_update']]},'scope':'actual optimizer steps on local model; heldout teacher-forced metrics only, not agent success or equal FLOPs','model':identity,'parameter_counts':parameter_counts,'torch':torch.__version__,'transformers':transformers.__version__,'initial_state_sha256':initial,'arms':arms}


def main():
    p=argparse.ArgumentParser();p.add_argument('--input',required=True);p.add_argument('--eval-dataset');p.add_argument('--out',required=True);p.add_argument('--updates',type=int,required=True);p.add_argument('--microbatch',type=int,default=1);p.add_argument('--seed',type=int,default=42);p.add_argument('--threads',type=int,default=2);p.add_argument('--lr',type=float,default=1e-3);p.add_argument('--weight-decay',type=float,default=0.01);p.add_argument('--max-grad-norm',type=float,default=1.0);p.add_argument('--device',default='cpu');p.add_argument('--tail-logits',action='store_true');p.add_argument('--plan-only',action='store_true');p.add_argument('--tiny-random-qwen',action='store_true');p.add_argument('--model');p.add_argument('--model-tokenizer');p.add_argument('--save-checkpoints',action='store_true');args=p.parse_args()
    need(1<=args.updates<=10000 and 1<=args.microbatch<=256 and 1<=args.threads<=64 and 0<=args.seed<2**32 and all(math.isfinite(v) for v in (args.lr,args.weight_decay,args.max_grad_norm)) and args.lr>0 and args.weight_decay>=0 and args.max_grad_norm>0,'invalid training hyperparameters')
    need(args.plan_only or bool(args.model)!=args.tiny_random_qwen,'select exactly one local model or --tiny-random-qwen')
    need(not(args.plan_only and args.save_checkpoints),'plan-only cannot save model checkpoints')
    data=read_dataset(args.input,'training');evaluation=read_dataset(args.eval_dataset,'evaluation-only') if args.eval_dataset else None
    if evaluation:check_holdout(data,evaluation)
    groups,plans=make_plan(data,args.updates,args.microbatch,args.seed)
    out=Path(args.out).resolve();out.mkdir(mode=0o700)
    try:
        meta={'schema':'dsh-hindsight-tuner/sft-trainer@1','data_sha256':data['data_sha256'],'manifest_sha256':data['manifest_sha256'],'evaluation_sha256':evaluation['data_sha256'] if evaluation else None,'evaluation_manifest_sha256':evaluation['manifest_sha256'] if evaluation else None,'group_schedule_sha256':{arm:hashlib.sha256(json.dumps(g,separators=(',',':')).encode()).hexdigest() for arm,g in groups.items()},'budget_kind':data['manifest']['comparison']['budget_kind'],'budget':data['manifest']['comparison']['budget'],'settings':{k:v for k,v in vars(args).items() if k not in ('input','eval_dataset','out','model','model_tokenizer')},'plans':plans,'scope':'equal selected token budget and optimizer updates; padding/attention proxy and other denominators reported separately'}
        if not args.plan_only:meta['training']=train_experiment(data,evaluation,groups,plans,args)
        write_json(out/'training-manifest.json',meta)
        print(f"{'planned' if args.plan_only else 'trained'} both arms: {meta['budget']} {meta['budget_kind']} tokens and {args.updates} optimizer updates per arm")
    except Exception:
        shutil.rmtree(out);raise


if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-train:',str(e),file=sys.stderr);sys.exit(1)
