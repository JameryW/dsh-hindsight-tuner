"""Manifest-pinned V14 policy loader; both arms deny the new semantic train prefixes."""
from pathlib import Path
from trajectory_semantic import semantic_inputs
from trajectory_train import need,read_json,file_hash,read_dataset,parameter_digest,prefix_hash
from trajectory_lora import adapter_names,subset_digest

def load_semantic_policy(args,model,prefixes,provenance):
    need(args.curriculum_arm=='targeted','semantic baseline must be exact V13 targeted checkpoint')
    root=Path(args.semantic_output);p=root/'semantic-result.json';need(file_hash(p)==args.semantic_result_sha256,'semantic result pin mismatch');r=read_json(p)
    source=read_dataset(args.dataset,'evaluation-only');cdata=read_dataset(args.curriculum_dataset,'evaluation-only')
    reads,writes,proof,_=semantic_inputs(args,source,cdata)
    need(r['schema']=='dsh-hindsight-tuner/semantic-warm-start@1' and r['original_result_sha256']==args.factorial_result_sha256 and r['curriculum_result_sha256']==args.curriculum_result_sha256 and r['curriculum_proof_sha256']==args.curriculum_proof_sha256 and r['semantic_proof_sha256']==args.semantic_proof_sha256 and r['semantic_contrast_sha256']==proof['contrastFileSha'] and r['planHash']==proof['planHash'],'semantic result/source binding mismatch')
    need(r['initial_state_sha256']==args.expected_v13_state==provenance['state_sha256'] and r['frozen_state_sha256']==provenance['frozen_state_sha256'] and r['final_state_sha256']!=r['initial_state_sha256'] and r['optimizer_updates']==1 and file_hash(root/'targeted'/'adapter.safetensors')==r['adapter_sha256'],'semantic checkpoint binding mismatch')
    step=r['step'];need(step['read_forwards']==6 and step['write_forwards']==6 and step['axis']['decision']['pairs']==6 and step['axis']['receipt']['pairs']==5 and step['optimizer_updates']==1,'semantic objective accounting mismatch')
    expected=r['initial_state_sha256']
    if args.semantic_arm=='targeted':
        import torch
        from safetensors.torch import load_file
        ts=load_file(str(root/'targeted'/'adapter.safetensors'),device='cpu');ps=dict(model.named_parameters());need(set(ts)==adapter_names(model),'semantic adapter tensor set mismatch')
        with torch.no_grad():
            for k,t in ts.items():
                need(t.shape==ps[k].shape and t.dtype==ps[k].dtype and bool(torch.isfinite(t).all()),'invalid semantic adapter tensor');ps[k].copy_(t)
        expected=r['final_state_sha256']
    else:need(args.semantic_arm=='frozen','unknown semantic arm')
    need(parameter_digest(model)==expected and subset_digest(model,False)==r['frozen_state_sha256'],'semantic model parameter mismatch')
    prov={**provenance,'kind':'local-semantic-checkpoint','semantic_arm':args.semantic_arm,'state_sha256':expected,'original_v13_state_sha256':r['initial_state_sha256'],'semantic_result_sha256':args.semantic_result_sha256,'semantic_proof_sha256':args.semantic_proof_sha256,'semantic_contrast_sha256':proof['contrastFileSha'],'semantic_plan_hash':proof['planHash'],'adapter_sha256':r['adapter_sha256'] if args.semantic_arm=='targeted' else provenance['adapter_sha256']}
    return model.eval(),prefixes|{prefix_hash(t) for t in reads+[r for r,_ in writes]},prov
