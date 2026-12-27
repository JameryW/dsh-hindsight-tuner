"""Bind a local policy to an actual V10 diagnostic checkpoint, not a V4
training manifest. Data retains evaluation-only purpose. No optimizer."""
from pathlib import Path
from trajectory_train import need, file_hash, read_json, read_dataset, seed_all, parameter_digest, prefix_hash
from trajectory_factorial import ARMS, validate_inputs, make_factorial_plan, verify_completed_accounting
from types import SimpleNamespace

def validate_factorial(root, source, heldout, proof_path, expected_result):
    root=Path(root).resolve(strict=True); p=root/'plan.json'; r=root/'experiment-result.json'
    need(file_hash(r)==expected_result,'factorial result pin mismatch')
    result=read_json(r); plan=read_json(p); proof=read_json(Path(proof_path))
    need(result['schema']=='dsh-hindsight-tuner/factorial-experiment@1' and plan['schema']=='dsh-hindsight-tuner/factorial-plan@1' and result['plan_sha256']==file_hash(p) and plan['split_proof_sha256']==file_hash(Path(proof_path)), 'factorial plan/proof mismatch')
    data=read_dataset(source,'evaluation-only'); evaluation=read_dataset(heldout,'evaluation-only')
    validate_inputs(data,evaluation,proof,plan['sourceJournalHash'])
    need(plan['campaignHash']==proof['campaignHash'] and result['source_data_sha256']==plan['source_data_sha256']==data['data_sha256'] and result['holdout_data_sha256']==plan['holdout_data_sha256']==evaluation['data_sha256'] and plan['source_manifest_sha256']==data['manifest_sha256'] and plan['holdout_manifest_sha256']==evaluation['manifest_sha256'],'factorial dataset pin mismatch')
    s=plan['settings']; m=result['model']
    need(s['dtype']==m['dtype'] and s['rank']==m['rank'] and s['alpha']==m['alpha'] and result['updates_per_arm']==s['updates'] and result['logical_supervised_per_update']==s['supervised_per_update'] and result['replay_supervised_per_mixed_update']==s['replay_per_mixed_update'],'factorial settings mismatch')
    need(set(result['arms'])==set(ARMS) and plan['schedules']==make_factorial_plan(data['rows'],s['supervised_per_update'],s['replay_per_mixed_update'],s['updates']), 'factorial schedules mismatch')
    need(len({a['final_state_sha256'] for a in result['arms'].values()})==4,'distinct checkpoint states required')
    a=SimpleNamespace(updates=s['updates'],supervised_budget=s['supervised_per_update'])
    for arm in ARMS:
        rec=result['arms'][arm]
        verify_completed_accounting(rec,plan['schedules'][arm],a,m['initial_state_sha256'],m['frozen_state_sha256'])
        need(read_json(root/(arm+'-result.json'))==rec and file_hash(root/arm/'adapter.safetensors')==rec['adapter_sha256'],'checkpoint record/file mismatch')
    return root,result,plan,data,evaluation

def load_factorial_policy(args, identity):
    root,result,plan,data,evaluation=validate_factorial(args.factorial_output,args.dataset,args.heldout_dataset,args.split_proof,args.factorial_result_sha256)
    for d in (data,evaluation):
        meta=d['manifest']['tokenizer']
        need(all(identity[k]==meta[k] for k in ('assets_sha256','template_sha256','eos_id')),'tokenizer assets differ from factorial dataset')
    from trajectory_lora import load_adapter_model
    s=plan['settings']; rec=result['arms'][args.arm]; seed_all(s['seed'],args.threads)
    model=load_adapter_model(args.base_model,root/args.arm,{**result['model'],'kind':'local-lora-qwen2'},s['seed']).eval()
    need(parameter_digest(model)==rec['final_state_sha256'],'factorial model parameter hash mismatch')
    # Training prefixes are only a denylist, never model prompt material.
    provenance={'kind':'local-factorial-checkpoint','arm':args.arm,'state_sha256':rec['final_state_sha256'],'adapter_sha256':rec['adapter_sha256'],'factorial_result_sha256':args.factorial_result_sha256,'plan_sha256':result['plan_sha256'],'source_data_sha256':result['source_data_sha256'],'holdout_data_sha256':result['holdout_data_sha256'],'campaignHash':plan['campaignHash'],'max_new_tokens':args.max_new_tokens,'decode':'greedy','seed':s['seed'],'dtype':result['model']['dtype'],'tokenizer_assets_sha256':identity['assets_sha256'],'frozen_state_sha256':result['model']['frozen_state_sha256']}
    return model,set(map(prefix_hash,data['rows'])),provenance
