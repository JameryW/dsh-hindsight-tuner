"""Evaluation-only teacher-forced field contrasts. No generation, repair, or
optimizer. Logits conditioned on the oracle prefix do not imply rollout success."""
import math
import inspect
from trajectory_train import need,prefix_hash
from trajectory_tokenize import render_decision
from trajectory_semantic import sha,first_divergence

def rendered(tok,request,target,state):
    need(sha({'provider':'openai','request':request})==state,'probe request hash mismatch')
    # Synthetic candidate metadata, never a receipt or a training example.
    row=dict.fromkeys(('sessionId','step','taskId','family','stage','cohortKey','receiptId','verifierId','snapshotId','source','sampleWeight'),'evaluation-only-probe')
    row.update(provider='openai',request=request,target=target,stateHash=state,actionHash=sha(target))
    return render_decision(tok,row,32768)

def candidate_positions(chosen,rejected):
    return first_divergence(chosen,rejected)

def score_conditional(model,row,alternatives,eos):
    import torch
    ids=torch.tensor([row['input_ids']]);p=row['prefix_tokens'];start=p-1
    need(row['input_ids'][-1]==eos and p>0 and ids.shape[1]<=model.config.max_position_embeddings and int(ids.max())<model.config.vocab_size,'invalid probe sequence')
    need('logits_to_keep' in inspect.signature(model.forward).parameters,'tail logits unavailable')
    with torch.inference_mode():
        logits=model(input_ids=ids,attention_mask=torch.ones_like(ids),use_cache=False,logits_to_keep=ids.shape[1]-start).logits[0].float()
        results=[]
        for axis,other in alternatives:
            j,a,b=candidate_positions(row,other);k=j-1-start;need(0<=k<logits.shape[0]-1,'invalid logit index')
            margin=float(logits[k,a]-logits[k,b]);need(math.isfinite(margin),'nonfinite contrast')
            results.append({'axis':axis,'margin':margin,'chosenPreferred':margin>0,'targetOffset':j-p})
        eos_logprob=float(torch.log_softmax(logits[-2],dim=-1)[eos]);need(math.isfinite(eos_logprob),'invalid EOS probability')
    return results,eos_logprob

def result_fields(action):
    calls=action['tool_calls'];need(action['content'] is None and len(calls)==1 and calls[0]['function']['name']=='write_file','not a write')
    import json
    args=json.loads(calls[0]['function']['arguments']);need(set(args)=={'path','content'} and args['path']=='result.json','invalid result path')
    v=json.loads(args['content']);need(isinstance(v,dict),'not a result object');return v

def field_probe(model,tok,train_prefixes,query):
    need(set(query)=={'write','finish'},'unknown probe fields')
    w,f=query['write'],query['finish'];need(len(w['request']['messages'])==4 and len(f['request']['messages'])==6 and f['request']['messages'][-1]['content']=='Wrote result.json','missing oracle stages')
    need(f['request']['messages'][:4]==w['request']['messages'] and f['request']['messages'][4]==w['target'],'not same oracle continuation')
    wr=rendered(tok,w['request'],w['target'],w['stateHash']);fr=rendered(tok,f['request'],f['target'],f['stateHash'])
    need(prefix_hash(wr) not in train_prefixes and prefix_hash(fr) not in train_prefixes,'training prefix overlap')
    expected=result_fields(w['target']);seen=set();pairs=[]
    for x in w['pairs']:
        axis=x['axis'];need(axis in ('decision','version','numeric','receipt') and axis not in seen and x['checkerRejected'] is True,'invalid candidate axis');seen.add(axis)
        neg=result_fields(x['rejected']);field={'decision':'decision','version':'version','numeric':'changePct','receipt':'evidenceId'}[axis]
        need(set(expected)==set(neg) and [k for k in expected if expected[k]!=neg[k]]==[field],'not a single-field change')
        pairs.append((axis,rendered(tok,w['request'],x['rejected'],w['stateHash'])))
    need('decision' in seen,'missing decision alternative')
    need(f['target']['content']=='done' and f['target']['tool_calls']==[] and result_fields(f['repeated'])==expected,'invalid finish candidate')
    repeated=rendered(tok,f['request'],f['repeated'],f['stateHash'])
    margins,we=score_conditional(model,wr,pairs,tok.eos_token_id);final,fe=score_conditional(model,fr,[('finish',repeated)],tok.eos_token_id)
    return {'schema':'conditional-first-divergence@1','writeStateHash':w['stateHash'],'finishStateHash':f['stateHash'],'pairs':margins,'writeEosLogProb':we,'finishEosLogProb':fe,'finishMargin':final[0]['margin'],'finishPreferred':final[0]['chosenPreferred']}
