#!/usr/bin/env python3
"""V14 same-prefix first-divergence semantic contrast + read anchor.
Not DPO, not whole-sequence preference loss; no model-negative reconstruction."""
import argparse
import hashlib
import inspect
import json
import math
import sys
from pathlib import Path
from trajectory_train import need,file_hash,read_json,write_json,read_dataset,seed_all,parameter_digest,collate,causal_loss,prefix_hash
from trajectory_tokenize import load_tokenizer,render_decision
from trajectory_factorial_policy import validate_factorial
from trajectory_curriculum import curriculum_data,validate_warm_result
from trajectory_lora import load_adapter_model,adapter_names,subset_digest,save_adapter

def sha(x):
    return hashlib.sha256(json.dumps(x,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()).hexdigest()

def first_divergence(chosen,rejected):
    p=chosen['prefix_tokens'];a=chosen['input_ids'];b=rejected['input_ids']
    need(p==rejected['prefix_tokens'] and a[:p]==b[:p],'rendered prompt prefix mismatch')
    j=p
    while j<min(len(a),len(b)) and a[j]==b[j]:j+=1
    need(p<=j<min(len(a),len(b)) and j>0 and a[j]!=b[j],'no bounded target divergence')
    return j,a[j],b[j]

def read_contrast(bank,proof_path,proof_sha,tokenizer,meta,old_rows):
    p=Path(proof_path);need(file_hash(p)==proof_sha,'semantic proof pin mismatch');proof=read_json(p);bank=Path(bank);data_path=bank/'contrast.json'
    need(proof['schema']=='dsh-hindsight-tuner/semantic-proof@1' and file_hash(data_path)==proof['contrastFileSha'] and file_hash(bank/'plan.json')==proof['planFileSha'],'semantic data/plan pin mismatch')
    raw=read_json(data_path);plan=read_json(bank/'plan.json');need(raw['schema']=='dsh-hindsight-tuner/semantic-contrast-data@1' and raw['planHash']==proof['planHash']==sha(plan),'semantic plan hash mismatch')
    train=set(proof['trainTaskIds']);held=set(proof['heldoutTaskIds'])
    need(len(train)==6 and len(held)==12 and not train&held and set('revenue-'+x['id'] for x in plan['train'])==train and set('revenue-'+x['id'] for x in plan['heldout'])==held and proof['positiveCheckerRuns']==6 and proof['negativeCheckerRuns']==11 and proof['readAnchors']==2,'semantic split scope mismatch')
    need(len(raw['reads'])==2 and len(raw['positives'])==6 and len(raw['pairs'])==11,'semantic target coverage mismatch')
    old_tasks={r['taskId'] for r in old_rows};old_prefixes=set(map(prefix_hash,old_rows));need(not old_tasks&(train|held),'old task overlap')
    def render(r):
        need(r['taskId'] in train and r['provider']=='openai' and r['source']=='observed' and r['verifierId']=='fixture-revenue-v2' and r['stateHash']==sha({'provider':'openai','request':r['request']}) and r['actionHash']==sha(r['target']),'positive capture digest/provenance mismatch')
        t=render_decision(tokenizer,r,32768);need(prefix_hash(t) not in old_prefixes,'old train prefix overlap');return t
    reads=[render(r) for r in raw['reads']];writes={r['taskId']:(r,render(r)) for r in raw['positives']}
    need(set(writes)==train and all(r['step']==1 for r in reads) and all(t['step']==2 for _,t in writes.values()) and len({prefix_hash(t) for t in reads+[t for _,t in writes.values()]})==8,'semantic duplicate or missing write targets')
    groups={k:[] for k in writes};seen=set()
    for pair in raw['pairs']:
        task=pair['taskId'];axis=pair['axis'];need(task in writes and axis in ('decision','receipt') and (task,axis) not in seen and pair['chosenCheckerPassed'] is True and pair['rejectedCheckerPassed'] is False,'invalid matched pair');seen.add((task,axis))
        r,t=writes[task];neg=pair['rejected'];need(pair['stateHash']==r['stateHash'] and pair['chosenActionHash']==r['actionHash'] and pair['chosenSessionId']==r['sessionId'] and pair['rejectedSessionId']!=r['sessionId'] and sha(neg)==pair['rejectedActionHash'],'counterfactual state/checker binding mismatch')
        def result(action):
            calls=action['tool_calls'];need(len(calls)==1 and calls[0]['function']['name']=='write_file','not a result write');a=json.loads(calls[0]['function']['arguments']);need(a['path']=='result.json' and set(a)=={'path','content'},'invalid write args');return json.loads(a['content'])
        a,b=result(r['target']),result(neg)
        need(set(a)==set(b) and [k for k in a if a[k]!=b[k]]==['decision' if axis=='decision' else 'evidenceId'],'counterfactual changes nonsemantic field')
        # The rejected rendering is a diagnostic candidate, never a verified target or training label.
        neg_row={**r,'target':neg,'actionHash':pair['rejectedActionHash'],'receiptId':'counterfactual-rejected-not-label'}
        nt=render_decision(tokenizer,neg_row,32768);j,pos,other=first_divergence(t,nt);need(pos!=meta['eos_id'] and other!=meta['eos_id'],'contrast at EOS is not semantic')
        groups[task].append({'axis':axis,'position':j,'chosen_token':pos,'rejected_token':other})
    need(sum(p['axis']=='decision' for g in groups.values() for p in g)==6 and sum(p['axis']=='receipt' for g in groups.values() for p in g)==5,'semantic axis coverage mismatch')
    return reads,[(t,groups[k]) for k,(_,t) in writes.items()],proof

def score_write(model,row,pairs,pad,tail=True):
    import torch
    import torch.nn.functional as F
    ids,labels,mask,n=collate([row],pad,'cpu')
    p=row['prefix_tokens'];start=p-1;kwargs={}
    if tail:
        need('logits_to_keep' in inspect.signature(model.forward).parameters,'tail logits unavailable')
        kwargs['logits_to_keep']=ids.shape[1]-start
    else:start=0
    logits=model(input_ids=ids,attention_mask=mask,use_cache=False,**kwargs).logits
    shifted=labels[:,start+1:];pred=logits[:,:-1,:]
    need(pred.shape[:2]==shifted.shape and int(shifted.ne(-100).sum())==n,'causal supervision mismatch')
    ce=F.cross_entropy(pred.float().reshape(-1,pred.shape[-1]),shifted.reshape(-1),ignore_index=-100,reduction='sum')
    margins={}
    for q in pairs:
        j=q['position']-1-start;need(0<=j<pred.shape[1] and ids[0,q['position']].item()==q['chosen_token'],'contrast index mismatch')
        margins[q['axis']]=pred[0,j,q['chosen_token']].float()-pred[0,j,q['rejected_token']].float()
    return ce,n,margins,logits.shape[1]

def semantic_step(model,reads,writes,opt,pad,max_grad_norm=1.,tail=True):
    import torch
    import torch.nn.functional as F
    need(reads and writes,'missing read/write supervision')
    nr=sum(r['supervised_tokens'] for r in reads);nw=sum(r['supervised_tokens'] for r,_ in writes);counts={a:sum(q['axis']==a for _,p in writes for q in p) for a in ('decision','receipt')}
    need(all(counts.values()),'missing semantic axis')
    opt.zero_grad(set_to_none=True);stats={'read_tokens':nr,'write_tokens':nw,'read_forwards':len(reads),'write_forwards':len(writes),'read_loss_sum':0.,'write_loss_sum':0.,'axis':{a:{'pairs':n,'margin_sum':0.,'positive_margins':0,'contrast_loss_sum':0.} for a,n in counts.items()}}
    for r in reads:
        loss,n,_,_=causal_loss(model,collate([r],pad,'cpu'),tail);(loss/(4*nr)).backward();stats['read_loss_sum']+=loss.item()
    for r,pairs in writes:
        ce,n,margins,_=score_write(model,r,pairs,pad,tail);loss=ce/(4*nw);stats['write_loss_sum']+=ce.item()
        for a,m in margins.items():
            penalty=F.softplus(-m);loss=loss+penalty/(4*counts[a]);z=stats['axis'][a];z['margin_sum']+=m.item();z['positive_margins']+=int(m.item()>0);z['contrast_loss_sum']+=penalty.item()
        need(bool(torch.isfinite(loss)),'non-finite semantic objective');loss.backward()
    norm=float(torch.nn.utils.clip_grad_norm_(model.parameters(),max_grad_norm,error_if_nonfinite=True));opt.step();stats['gradient_norm_before_clip']=norm;stats['optimizer_updates']=1;return stats

def post_margins(model,writes,pad):
    import torch
    stats={a:{'n':0,'positive':0,'margin_sum':0.} for a in ('decision','receipt')};model.eval()
    with torch.inference_mode():
        for r,p in writes:
            _,_,m,_=score_write(model,r,p,pad)
            for a,v in m.items():stats[a]['n']+=1;stats[a]['positive']+=int(v.item()>0);stats[a]['margin_sum']+=v.item()
    return stats

def original_and_curriculum(args):
    root,original,plan,source,_=validate_factorial(args.factorial_output,args.dataset,args.heldout_dataset,args.split_proof,args.factorial_result_sha256)
    cdata,cproof=curriculum_data(args.curriculum_dataset,args.curriculum_proof,args.curriculum_proof_sha256,source)
    warm=validate_warm_result(args.curriculum_output,args.curriculum_result_sha256,original,plan,cdata,cproof,args.curriculum_proof_sha256)
    need(warm['original_result_sha256']==args.factorial_result_sha256 and warm['final_state_sha256']==args.expected_v13_state,'V13 recovery is not the pinned parameter state')
    return root,original,plan,source,cdata,warm

def semantic_inputs(args,source,cdata):
    tok,meta=load_tokenizer(args.base_model,None,None)
    for d in (source,cdata):
        need(all(meta[k]==d['manifest']['tokenizer'][k] for k in ('assets_sha256','template_sha256','eos_id')),'semantic tokenizer mismatch')
    reads,writes,proof=read_contrast(args.semantic_bank,args.semantic_proof,args.semantic_proof_sha256,tok,meta,source['rows']+cdata['rows'])
    need(proof['prior13Sha']==read_json(Path(args.curriculum_proof))['planFileSha'],'semantic prior V13 plan mismatch')
    return reads,writes,proof,meta

def execute(args):
    need(args.acknowledge_synthetic_contrast,'explicit synthetic contrast acknowledgment required')
    need(math.isfinite(args.lr) and args.lr>0 and 1<=args.threads<=64,'invalid training settings')
    root,original,plan,source,cdata,warm=original_and_curriculum(args)
    reads,writes,proof,meta=semantic_inputs(args,source,cdata)
    # Rehearse only previously verified V13 *training* read targets, never V13 heldout.
    anchors=[r for r in cdata['rows'] if r['step']==1];need(len(anchors)==4,'missing V13 training read anchors');reads=anchors+reads
    import torch
    seed_all(plan['settings']['seed'],args.threads);m=original['model'];model=load_adapter_model(args.base_model,Path(args.curriculum_output)/'targeted',{**m,'kind':'local-lora-qwen2'},plan['settings']['seed'])
    initial=parameter_digest(model);need(initial==warm['final_state_sha256'] and subset_digest(model,False)==m['frozen_state_sha256'],'V13 model state mismatch')
    need(getattr(model.config,'attention_dropout',None)==0 and all(not isinstance(x,torch.nn.Dropout) or x.p==0 for x in model.modules()),'dropout-free model required')
    out=Path(args.out);out.mkdir(mode=0o700)
    write_json(out/'objective-plan.json',{'scope':'one step; equal 0.25 objective weights read token CE, write token CE, decision first-divergence logistic, receipt first-divergence logistic; no DPO reference or negative whole sequence gradient','new_reads':2,'retained_reads':4,'writes':6,'decision_pairs':6,'receipt_pairs':5,'proof_sha256':args.semantic_proof_sha256,'initial_state_sha256':initial,'lr':args.lr})
    opt=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=args.lr,weight_decay=0);model.train();print('semantic step: 6 read anchors + 6 write forwards; 11 same-prefix first-divergence pairs',flush=True)
    step=semantic_step(model,reads,writes,opt,meta['eos_id']);final=parameter_digest(model)
    need(final!=initial and subset_digest(model,False)==m['frozen_state_sha256'],'adapter or base mismatch')
    post=post_margins(model,writes,meta['eos_id'])
    result={'schema':'dsh-hindsight-tuner/semantic-warm-start@1','original_result_sha256':args.factorial_result_sha256,'curriculum_result_sha256':args.curriculum_result_sha256,'curriculum_proof_sha256':args.curriculum_proof_sha256,'semantic_proof_sha256':args.semantic_proof_sha256,'semantic_contrast_sha256':proof['contrastFileSha'],'planHash':proof['planHash'],'initial_state_sha256':initial,'final_state_sha256':final,'frozen_state_sha256':m['frozen_state_sha256'],'adapter_sha256':save_adapter(model,out/'targeted'),'optimizer_updates':1,'lr':args.lr,'threads':args.threads,'seed':plan['settings']['seed'],'step':step,'post_training_margins':post,'scope':'actual one-step semantic contrast diagnostic, training margins not heldout efficacy, read rehearsals from prior training only'}
    write_json(out/'semantic-result.json',result);print('semantic step complete',final,flush=True)

def main():
    p=argparse.ArgumentParser()
    for k in ('factorial-output','factorial-result-sha256','dataset','heldout-dataset','split-proof','base-model','curriculum-output','curriculum-result-sha256','curriculum-dataset','curriculum-proof','curriculum-proof-sha256','expected-v13-state','semantic-bank','semantic-proof','semantic-proof-sha256','out'):p.add_argument('--'+k,required=True)
    p.add_argument('--threads',type=int,default=2);p.add_argument('--lr',type=float,default=.001);p.add_argument('--acknowledge-synthetic-contrast',action='store_true');execute(p.parse_args())
if __name__=='__main__':
    try:main()
    except Exception as e:print('semantic:',e,file=sys.stderr);sys.exit(1)
