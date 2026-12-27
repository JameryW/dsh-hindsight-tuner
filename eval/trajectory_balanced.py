#!/usr/bin/env python3
"""V15 macro-class balanced positive CE / first-divergence contrast.
Retain verified read anchors and add independent observed stale-number negatives."""
import argparse
import math
import sys
from pathlib import Path
from collections import Counter
from trajectory_train import need,file_hash,read_json,write_json,read_dataset,seed_all,parameter_digest,collate,causal_loss,prefix_hash
from trajectory_tokenize import load_tokenizer,render_decision
from trajectory_semantic import sha,first_divergence,score_write,original_and_curriculum,semantic_inputs
from trajectory_lora import load_adapter_model,subset_digest,save_adapter
import json

def read_balanced(bank,proof_path,proof_sha,tokenizer,meta,old_rows):
    p=Path(proof_path);need(file_hash(p)==proof_sha,'balanced proof pin mismatch');proof=read_json(p);bank=Path(bank);data_path=bank/'contrast.json'
    need(proof['schema']=='dsh-hindsight-tuner/balanced-proof@1' and file_hash(data_path)==proof['contrastFileSha'] and file_hash(bank/'plan.json')==proof['planFileSha'],'balanced data/plan pin mismatch')
    raw=read_json(data_path);plan=read_json(bank/'plan.json');need(raw['schema']=='dsh-hindsight-tuner/balanced-contrast-data@1' and raw['planHash']==proof['planHash']==sha(plan),'semantic plan hash mismatch')
    train=set(proof['trainTaskIds']);held=set(proof['heldoutTaskIds'])
    need(len(train)==12 and len(held)==12 and not train&held and set('revenue-'+x['id'] for x in plan['train'])==train and set('revenue-'+x['id'] for x in plan['heldout'])==held and proof['positiveCheckerRuns']==12 and proof['negativeCheckerRuns']==24 and proof['readAnchors']==4,'semantic split scope mismatch')
    need(len(raw['reads'])==4 and len(raw['positives'])==12 and len(raw['pairs'])==24,'semantic target coverage mismatch')
    old_tasks={r['taskId'] for r in old_rows};old_prefixes=set(map(prefix_hash,old_rows));need(not old_tasks&(train|held),'old task overlap')
    def render(r):
        need(r['taskId'] in train and r['provider']=='openai' and r['source']=='observed' and r['verifierId']=='fixture-revenue-v2' and r['stateHash']==sha({'provider':'openai','request':r['request']}) and r['actionHash']==sha(r['target']),'positive capture digest/provenance mismatch')
        t=render_decision(tokenizer,r,32768);need(prefix_hash(t) not in old_prefixes,'old train prefix overlap');return t
    reads=[render(r) for r in raw['reads']];writes={r['taskId']:(r,render(r)) for r in raw['positives']}
    need(set(writes)==train and all(r['step']==1 for r in reads) and all(t['step']==2 for _,t in writes.values()) and len({prefix_hash(t) for t in reads+[t for _,t in writes.values()]})==16,'semantic duplicate or missing write targets')
    groups={k:[] for k in writes};seen=set()
    for pair in raw['pairs']:
        task=pair['taskId'];axis=pair['axis'];need(task in writes and axis in ('decision','receipt','numeric') and (task,axis) not in seen and pair['chosenCheckerPassed'] is True and pair['rejectedCheckerPassed'] is False,'invalid matched pair');seen.add((task,axis))
        r,t=writes[task];neg=pair['rejected'];need(pair['stateHash']==r['stateHash'] and pair['chosenActionHash']==r['actionHash'] and pair['chosenSessionId']==r['sessionId'] and pair['rejectedSessionId']!=r['sessionId'] and sha(neg)==pair['rejectedActionHash'],'counterfactual state/checker binding mismatch')
        def result(action):
            calls=action['tool_calls'];need(len(calls)==1 and calls[0]['function']['name']=='write_file','not a result write');a=json.loads(calls[0]['function']['arguments']);need(a['path']=='result.json' and set(a)=={'path','content'},'invalid write args');return json.loads(a['content'])
        a,b=result(r['target']),result(neg)
        need(set(a)==set(b) and [k for k in a if a[k]!=b[k]]==['decision' if axis=='decision' else 'evidenceId' if axis=='receipt' else 'changePct'],'counterfactual changes nonsemantic field')
        # The rejected rendering is a diagnostic candidate, never a verified target or training label.
        neg_row={**r,'target':neg,'actionHash':pair['rejectedActionHash'],'receiptId':'counterfactual-rejected-not-label'}
        nt=render_decision(tokenizer,neg_row,32768);j,pos,other=first_divergence(t,nt);need(pos!=meta['eos_id'] and other!=meta['eos_id'],'contrast at EOS is not semantic')
        t['decision_class']=a['decision'];groups[task].append({'axis':axis,'position':j,'chosen_token':pos,'rejected_token':other})
    need(sum(p['axis']=='decision' for g in groups.values() for p in g)==12 and sum(p['axis']=='receipt' for g in groups.values() for p in g)==10 and sum(p['axis']=='numeric' for g in groups.values() for p in g)==2,'semantic axis coverage mismatch')
    return reads,[(t,groups[k]) for k,(_,t) in writes.items()],proof

CLASSES=('reuse','recompute','defer')
AXES=('decision','receipt','numeric')

def weights_for(writes):
    classes=Counter(r.get('decision_class') for r,_ in writes)
    need(set(classes)==set(CLASSES),'all decision classes required')
    tokens={c:sum(r['supervised_tokens'] for r,_ in writes if r['decision_class']==c) for c in CLASSES}
    axes={a:Counter(r['decision_class'] for r,p in writes for q in p if q['axis']==a) for a in AXES}
    need(all(tokens.values()) and set(axes['decision'])==set(CLASSES) and set(axes['receipt'])=={'reuse','recompute'} and set(axes['numeric'])=={'recompute'},'missing contrast class')
    need(all(len({q['axis'] for q in p})==len(p) and all(q['axis'] in AXES for q in p) for _,p in writes),'invalid axis multiplicity')
    return classes,tokens,axes

def balanced_step(model,reads,writes,opt,pad,tail=True,max_grad_norm=1.):
    import torch
    import torch.nn.functional as F
    classes,tokens,axes=weights_for(writes);nr=sum(r['supervised_tokens'] for r in reads);need(nr>0,'missing read anchors')
    opt.zero_grad(set_to_none=True)
    stats={'read_tokens':nr,'write_tokens':sum(tokens.values()),'read_forwards':len(reads),'write_forwards':len(writes),'read_loss_sum':0.,'class_counts':dict(classes),'write_tokens_by_class':tokens,'write_loss_by_class':{c:0. for c in CLASSES},'axes':{a:{c:{'pairs':n,'margin_sum':0.,'positive':0,'contrast_loss_sum':0.} for c,n in d.items()} for a,d in axes.items()},'objective_weights':{k:.2 for k in ('read_ce','class_balanced_write_ce','class_balanced_decision','class_balanced_receipt','numeric')}}
    for r in reads:
        loss,n,_,_=causal_loss(model,collate([r],pad,'cpu'),tail);(loss/(5*nr)).backward();stats['read_loss_sum']+=loss.item()
    for r,pairs in writes:
        c=r['decision_class'];ce,n,ms,_=score_write(model,r,pairs,pad,tail);loss=ce/(5*len(CLASSES)*tokens[c]);stats['write_loss_by_class'][c]+=ce.item()
        for a,m in ms.items():
            penalty=F.softplus(-m);loss+=penalty/(5*len(axes[a])*axes[a][c]);z=stats['axes'][a][c];z['margin_sum']+=m.item();z['positive']+=int(m.item()>0);z['contrast_loss_sum']+=penalty.item()
        need(bool(torch.isfinite(loss)),'non-finite balanced objective');loss.backward()
    stats['gradient_norm_before_clip']=float(torch.nn.utils.clip_grad_norm_(model.parameters(),max_grad_norm,error_if_nonfinite=True));opt.step();stats['optimizer_updates']=1
    return stats

def post_margins(model,writes,pad):
    import torch
    stats={a:{} for a in AXES};model.eval()
    with torch.inference_mode():
        for r,p in writes:
            _,_,m,_=score_write(model,r,p,pad);c=r['decision_class']
            for a,v in m.items():
                z=stats[a].setdefault(c,{'n':0,'positive':0,'margin_sum':0.});z['n']+=1;z['positive']+=int(v.item()>0);z['margin_sum']+=v.item()
    return stats

def semantic_parent(args):
    root,original,plan,source,cdata,warm=original_and_curriculum(args)
    old_reads,old_writes,proof,meta=semantic_inputs(args,source,cdata)
    sr=Path(args.semantic_output)/'semantic-result.json';need(file_hash(sr)==args.semantic_result_sha256,'V14 semantic result pin mismatch');r=read_json(sr)
    need(r['schema']=='dsh-hindsight-tuner/semantic-warm-start@1' and r['original_result_sha256']==args.factorial_result_sha256 and r['curriculum_result_sha256']==args.curriculum_result_sha256 and r['curriculum_proof_sha256']==args.curriculum_proof_sha256 and r['semantic_proof_sha256']==args.semantic_proof_sha256 and r['semantic_contrast_sha256']==proof['contrastFileSha'] and r['planHash']==proof['planHash'],'V14 result/source binding mismatch')
    need(r['initial_state_sha256']==warm['final_state_sha256'] and r['final_state_sha256']==args.expected_v14_state and r['frozen_state_sha256']==original['model']['frozen_state_sha256'] and r['optimizer_updates']==1 and file_hash(Path(args.semantic_output)/'targeted'/'adapter.safetensors')==r['adapter_sha256'],'V14 checkpoint binding mismatch')
    return original,plan,source,cdata,old_reads,old_writes,r,meta

def balanced_inputs(args,source,cdata,old_reads,old_writes,meta):
    tok,tm=load_tokenizer(args.base_model,None,None);need(all(tm[k]==meta[k] for k in ('assets_sha256','template_sha256','eos_id')),'tokenizer mismatch')
    reads,writes,proof=read_balanced(args.balanced_bank,args.balanced_proof,args.balanced_proof_sha256,tok,tm,source['rows']+cdata['rows']+old_reads+[r for r,_ in old_writes])
    need(proof['prior14Sha']==read_json(Path(args.semantic_proof))['planFileSha'],'prior V14 plan mismatch')
    classes,_,axes=weights_for(writes);need(dict(classes)=={'reuse':2,'recompute':8,'defer':2} and dict(axes['numeric'])=={'recompute':2},'expected exact class composition')
    return reads,writes,proof

def execute(args):
    need(args.acknowledge_synthetic_balanced and math.isfinite(args.lr) and args.lr>0 and 1<=args.threads<=64,'explicit synthetic balance acknowledgment and valid optimizer required')
    original,plan,source,cdata,old_reads,old_writes,parent,meta=semantic_parent(args)
    new_reads,writes,proof=balanced_inputs(args,source,cdata,old_reads,old_writes,meta)
    anchors=[r for r in cdata['rows'] if r['step']==1]+old_reads;need(len(anchors)==6 and len(new_reads)==4,'read anchor mismatch')
    reads=anchors+new_reads
    import torch
    seed_all(plan['settings']['seed'],args.threads);m=original['model'];model=load_adapter_model(args.base_model,Path(args.semantic_output)/'targeted',{**m,'kind':'local-lora-qwen2'},plan['settings']['seed'])
    initial=parameter_digest(model);need(initial==parent['final_state_sha256'] and subset_digest(model,False)==m['frozen_state_sha256'],'V14 model state mismatch')
    need(getattr(model.config,'attention_dropout',None)==0 and all(not isinstance(x,torch.nn.Dropout) or x.p==0 for x in model.modules()),'dropout-free model required')
    out=Path(args.out);out.mkdir(mode=0o700);c,t,a=weights_for(writes)
    write_json(out/'objective-plan.json',{'scope':'five equal objectives: read CE, macro-class write CE, macro-class decision logistic, macro-role receipt logistic, stale-number logistic; each represented class equally weighted inside corresponding objective','retained_reads':6,'new_reads':4,'writes':12,'class_counts':dict(c),'tokens_by_class':t,'axis_classes':{k:dict(v) for k,v in a.items()},'proof_sha256':args.balanced_proof_sha256,'initial_state_sha256':initial,'lr':args.lr})
    opt=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=args.lr,weight_decay=0);model.train();print('balanced step: ten read + twelve write forwards, same-prefix 24 contrasts, macro weights by class',flush=True)
    step=balanced_step(model,reads,writes,opt,meta['eos_id']);final=parameter_digest(model)
    need(final!=initial and subset_digest(model,False)==m['frozen_state_sha256'],'adapter or base mismatch')
    post=post_margins(model,writes,meta['eos_id'])
    result={'schema':'dsh-hindsight-tuner/balanced-warm-start@1','original_result_sha256':args.factorial_result_sha256,'curriculum_result_sha256':args.curriculum_result_sha256,'curriculum_proof_sha256':args.curriculum_proof_sha256,'semantic_result_sha256':args.semantic_result_sha256,'semantic_proof_sha256':args.semantic_proof_sha256,'balanced_proof_sha256':args.balanced_proof_sha256,'balanced_contrast_sha256':proof['contrastFileSha'],'planHash':proof['planHash'],'initial_state_sha256':initial,'final_state_sha256':final,'frozen_state_sha256':m['frozen_state_sha256'],'adapter_sha256':save_adapter(model,out/'targeted'),'optimizer_updates':1,'lr':args.lr,'threads':args.threads,'seed':plan['settings']['seed'],'step':step,'post_training_margins':post,'scope':'actual one-step macro-class balanced synthetic contrast, training margins not heldout efficacy'}
    write_json(out/'balanced-result.json',result);print('balanced step complete',final,flush=True)

def main():
    p=argparse.ArgumentParser()
    for k in ('factorial-output','factorial-result-sha256','dataset','heldout-dataset','split-proof','base-model','curriculum-output','curriculum-result-sha256','curriculum-dataset','curriculum-proof','curriculum-proof-sha256','expected-v13-state','semantic-output','semantic-result-sha256','semantic-bank','semantic-proof','semantic-proof-sha256','expected-v14-state','balanced-bank','balanced-proof','balanced-proof-sha256','out'):p.add_argument('--'+k,required=True)
    p.add_argument('--threads',type=int,default=2);p.add_argument('--lr',type=float,default=.0005);p.add_argument('--acknowledge-synthetic-balanced',action='store_true');execute(p.parse_args())
if __name__=='__main__':
    try:main()
    except Exception as e:print('balanced:',e,file=sys.stderr);sys.exit(1)
