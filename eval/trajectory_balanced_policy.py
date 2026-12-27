"""Manifest-pinned V15 inference loader; both arms deny old and new train prefixes."""
from pathlib import Path
from trajectory_balanced import balanced_inputs,weights_for
from trajectory_semantic import semantic_inputs
from trajectory_train import need,read_json,file_hash,read_dataset,parameter_digest,prefix_hash
from trajectory_lora import adapter_names,subset_digest

def load_balanced_policy(args,model,prefixes,provenance):
    need(args.semantic_arm=='targeted','balanced baseline must be exact V14 targeted checkpoint')
    root=Path(args.balanced_output);p=root/'balanced-result.json';need(file_hash(p)==args.balanced_result_sha256,'balanced result pin mismatch');r=read_json(p)
    source=read_dataset(args.dataset,'evaluation-only');cdata=read_dataset(args.curriculum_dataset,'evaluation-only')
    old_reads,old_writes,_,meta=semantic_inputs(args,source,cdata)
    reads,writes,proof=balanced_inputs(args,source,cdata,old_reads,old_writes,meta)
    need(r['schema']=='dsh-hindsight-tuner/balanced-warm-start@1' and r['original_result_sha256']==args.factorial_result_sha256 and r['curriculum_result_sha256']==args.curriculum_result_sha256 and r['curriculum_proof_sha256']==args.curriculum_proof_sha256 and r['semantic_result_sha256']==args.semantic_result_sha256 and r['semantic_proof_sha256']==args.semantic_proof_sha256 and r['balanced_proof_sha256']==args.balanced_proof_sha256 and r['balanced_contrast_sha256']==proof['contrastFileSha'] and r['planHash']==proof['planHash'],'balanced result/source binding mismatch')
    need(r['initial_state_sha256']==args.expected_v14_state==provenance['state_sha256'] and r['frozen_state_sha256']==provenance['frozen_state_sha256'] and r['final_state_sha256']!=r['initial_state_sha256'] and r['optimizer_updates']==1 and file_hash(root/'targeted'/'adapter.safetensors')==r['adapter_sha256'],'balanced checkpoint binding mismatch')
    c,t,a=weights_for(writes);step=r['step'];need(step['read_forwards']==10 and step['write_forwards']==12 and step['class_counts']==dict(c) and step['write_tokens_by_class']==t and all(step['axes'][axis][cl]['pairs']==n for axis,g in a.items() for cl,n in g.items()) and step['optimizer_updates']==1,'balanced objective accounting mismatch')
    expected=r['initial_state_sha256']
    if args.balanced_arm=='targeted':
        import torch
        from safetensors.torch import load_file
        ts=load_file(str(root/'targeted'/'adapter.safetensors'),device='cpu');ps=dict(model.named_parameters());need(set(ts)==adapter_names(model),'balanced adapter tensor set mismatch')
        with torch.no_grad():
            for k,t in ts.items():
                need(t.shape==ps[k].shape and t.dtype==ps[k].dtype and bool(torch.isfinite(t).all()),'invalid balanced adapter tensor');ps[k].copy_(t)
        expected=r['final_state_sha256']
    else:need(args.balanced_arm=='frozen','unknown balanced arm')
    need(parameter_digest(model)==expected and subset_digest(model,False)==r['frozen_state_sha256'],'balanced model parameter mismatch')
    prov={**provenance,'kind':'local-balanced-checkpoint','balanced_arm':args.balanced_arm,'state_sha256':expected,'original_v14_state_sha256':r['initial_state_sha256'],'balanced_result_sha256':args.balanced_result_sha256,'balanced_proof_sha256':args.balanced_proof_sha256,'balanced_contrast_sha256':proof['contrastFileSha'],'balanced_plan_hash':proof['planHash'],'adapter_sha256':r['adapter_sha256'] if args.balanced_arm=='targeted' else provenance['adapter_sha256']}
    return model.eval(),prefixes|{prefix_hash(t) for t in reads+[r for r,_ in writes]},prov
