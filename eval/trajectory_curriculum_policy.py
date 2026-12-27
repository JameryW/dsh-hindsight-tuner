"""V13 policy loader extends actual V10 checkpoint; both arms deny fresh
training prefixes. No optimizer and no heldout target data."""
from pathlib import Path
from trajectory_curriculum import curriculum_data,validate_warm_result
from trajectory_train import need,read_dataset,read_json,parameter_digest,prefix_hash
from trajectory_lora import adapter_names,subset_digest

def load_curriculum_policy(args,model,old_prefixes,provenance):
    original_root=Path(args.factorial_output);original=read_json(original_root/'experiment-result.json');plan=read_json(original_root/'plan.json')
    source=read_dataset(args.dataset,'evaluation-only')
    data,proof=curriculum_data(args.curriculum_dataset,args.curriculum_proof,args.curriculum_proof_sha256,source)
    r=validate_warm_result(args.curriculum_output,args.curriculum_result_sha256,original,plan,data,proof,args.curriculum_proof_sha256)
    need(r['original_result_sha256']==args.factorial_result_sha256 and provenance['state_sha256']==r['initial_state_sha256'] and args.arm=='mixed_cdup','original curriculum checkpoint mismatch')
    expected=r['initial_state_sha256']
    if args.curriculum_arm=='targeted':
        import torch
        from safetensors.torch import load_file
        cp=Path(args.curriculum_output)/'targeted'/'adapter.safetensors';ts=load_file(str(cp),device='cpu');params=dict(model.named_parameters())
        need(set(ts)==adapter_names(model),'curriculum adapter tensor set mismatch')
        with torch.no_grad():
            for k,t in ts.items():
                need(t.shape==params[k].shape and t.dtype==params[k].dtype and bool(torch.isfinite(t).all()),'invalid curriculum adapter tensor');params[k].copy_(t)
        expected=r['final_state_sha256']
    else:need(args.curriculum_arm=='frozen','invalid curriculum arm')
    need(parameter_digest(model)==expected and subset_digest(model,False)==r['frozen_state_sha256'],'curriculum checkpoint state mismatch')
    prov={**provenance,'kind':'local-curriculum-checkpoint','state_sha256':expected,'curriculum_arm':args.curriculum_arm,'original_state_sha256':r['initial_state_sha256'],'curriculum_result_sha256':args.curriculum_result_sha256,'curriculum_proof_sha256':args.curriculum_proof_sha256,'curriculum_data_sha256':r['source_data_sha256'],'curriculum_plan_hash':r['planHash'],'adapter_sha256':r['adapter_sha256'] if args.curriculum_arm=='targeted' else provenance['adapter_sha256']}
    return model.eval(),old_prefixes|set(map(prefix_hash,data['rows'])),prov
