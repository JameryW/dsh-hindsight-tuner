#!/usr/bin/env python3
"""Local greedy Qwen policy for the synthetic rollout. No remote model or
network access, no hidden hints, no repair/forced tool choice. Only registry
reads and result writes can reach the actual environment runner.
"""
import argparse
import hashlib
import json
import re
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from trajectory_tokenize import normalize, load_tokenizer, no_reserved, strict_json
from trajectory_train import need, parameter_digest, read_dataset, seed_all, file_hash, prefix_hash


def decode_action_diagnostic(text, eos, call_id, specials=()):
    """Same execution policy as V11; closed, content-free failure categories.
    A rejected action is never repaired or turned into an execution."""
    failed={'content':'[invalid generation]','tool_calls':[]}
    def reject(reason,tool='none',path='none'):
        return failed,{'category':reason,'tool':tool,'path':path}
    def accept(action,reason,tool='none',path='none'):
        return action,{'category':reason,'tool':tool,'path':path}
    if not eos:return reject('no-eos')
    text=text.strip()
    if not text:return reject('empty')
    if '<tool_call>' not in text:
        try:no_reserved(text,specials)
        except ValueError:return reject('reserved-final')
        return accept({'content':text,'tool_calls':[]},'final-text')
    match=re.fullmatch(r'<tool_call>\s*(.*?)\s*</tool_call>',text,re.S)
    if not match:return reject('tool-envelope')
    try:call=strict_json(match.group(1))
    except (ValueError,TypeError,KeyError):return reject('tool-json')
    if not isinstance(call,dict) or set(call)!={'name','arguments'} or not isinstance(call['arguments'],dict):return reject('tool-schema')
    args=call['arguments'];name=call['name']
    tool=name if name in ('read_file','write_file') else 'other'
    raw=args.get('path')
    path={'registry.json':'registry','result.json':'result','./registry.json':'dot-registry','./result.json':'dot-result'}.get(raw,'other') if isinstance(raw,str) else 'missing-or-nonstring'
    try:no_reserved(args,specials)
    except (ValueError,TypeError,KeyError):return reject('reserved-arguments',tool,path)
    if raw in ('./registry.json','./result.json'):args={**args,'path':raw[2:]}
    if tool=='other':return reject('disallowed-tool',tool,path)
    if (name=='read_file' and args.get('path')!='registry.json') or (name=='write_file' and args.get('path')!='result.json'):return reject('disallowed-path',tool,path)
    try:
        if (name=='read_file' and set(args)!={'path'}) or (name=='write_file' and (set(args)!={'path','content'} or not isinstance(args['content'],str) or len(args['content'].encode())>4096)):return reject('tool-arguments',tool,path)
    except (ValueError,TypeError,KeyError):return reject('tool-arguments',tool,path)
    return accept({'content':None,'tool_calls':[{'id':call_id,'type':'function','function':{'name':name,'arguments':json.dumps(args,ensure_ascii=False,separators=(',',':'))}}]},'accepted-tool',tool,path)

def decode_action(text,eos,call_id,specials=()):
    return decode_action_diagnostic(text,eos,call_id,specials)[0]


def render_prefix(tokenizer,request):
    msgs,tools,_=normalize('openai',request,{'role':'assistant','content':'placeholder'},tuple(tokenizer.all_special_tokens))
    prefix=tokenizer.apply_chat_template(msgs,tools=tools,tokenize=False,add_generation_prompt=True)
    return tokenizer.encode(prefix,add_special_tokens=False)


def main():
    p=argparse.ArgumentParser();p.add_argument('--field-probes',action='store_true');p.add_argument('--decode-diagnostics',action='store_true');p.add_argument('--balanced-output');p.add_argument('--balanced-result-sha256');p.add_argument('--balanced-bank');p.add_argument('--balanced-proof');p.add_argument('--balanced-proof-sha256');p.add_argument('--balanced-arm',choices=['frozen','targeted']);p.add_argument('--expected-v14-state');p.add_argument('--semantic-output');p.add_argument('--semantic-result-sha256');p.add_argument('--semantic-bank');p.add_argument('--semantic-proof');p.add_argument('--semantic-proof-sha256');p.add_argument('--semantic-arm',choices=['frozen','targeted']);p.add_argument('--expected-v13-state');p.add_argument('--curriculum-output');p.add_argument('--curriculum-result-sha256');p.add_argument('--curriculum-dataset');p.add_argument('--curriculum-proof');p.add_argument('--curriculum-proof-sha256');p.add_argument('--curriculum-arm',choices=['frozen','targeted']);p.add_argument('--factorial-output');p.add_argument('--factorial-result-sha256');p.add_argument('--heldout-dataset');p.add_argument('--split-proof');p.add_argument('--training-output');p.add_argument('--dataset');p.add_argument('--preflight-model');p.add_argument('--base-model');p.add_argument('--dtype',choices=['float32','bfloat16'],default='float32');p.add_argument('--tokenizer',required=True);p.add_argument('--arm',choices=['baseline','uniform','cdup','observed_uniform','observed_cdup','mixed_uniform','mixed_cdup'],required=True);p.add_argument('--port',type=int,default=0);p.add_argument('--max-new-tokens',type=int,default=128);p.add_argument('--threads',type=int,default=2);args=p.parse_args()
    need(0<=args.port<=65535 and 1<=args.max_new_tokens<=512 and 1<=args.threads<=64,'invalid serve options')
    need(not args.curriculum_output or args.factorial_output,'curriculum requires original factorial checkpoint')
    need(not args.semantic_output or args.curriculum_output,'semantic policy requires prior curriculum checkpoint')
    need(not args.balanced_output or args.semantic_output,'balanced policy requires prior semantic checkpoint')
    from transformers import AutoModelForCausalLM
    import torch
    tok,identity=load_tokenizer(args.tokenizer,None,None)
    if args.factorial_output:
        from trajectory_factorial_policy import load_factorial_policy
        from trajectory_factorial import ARMS
        need(args.arm in ARMS and all((args.factorial_result_sha256,args.dataset,args.heldout_dataset,args.split_proof,args.base_model)) and not args.training_output and not args.preflight_model,'explicit factorial checkpoint inputs required')
        model,train_prefixes,provenance=load_factorial_policy(args,identity)
        if args.curriculum_output:
            need(all((args.curriculum_result_sha256,args.curriculum_dataset,args.curriculum_proof,args.curriculum_proof_sha256,args.curriculum_arm)) and args.arm=='mixed_cdup','explicit curriculum policy inputs required')
            from trajectory_curriculum_policy import load_curriculum_policy
            model,train_prefixes,provenance=load_curriculum_policy(args,model,train_prefixes,provenance)
            if args.semantic_output:
                need(all((args.semantic_result_sha256,args.semantic_bank,args.semantic_proof,args.semantic_proof_sha256,args.semantic_arm,args.expected_v13_state)),'explicit semantic checkpoint inputs required')
                from trajectory_semantic_policy import load_semantic_policy
                model,train_prefixes,provenance=load_semantic_policy(args,model,train_prefixes,provenance)
                if args.balanced_output:
                    need(all((args.balanced_result_sha256,args.balanced_bank,args.balanced_proof,args.balanced_proof_sha256,args.balanced_arm,args.expected_v14_state)),'explicit balanced checkpoint inputs required')
                    from trajectory_balanced_policy import load_balanced_policy
                    model,train_prefixes,provenance=load_balanced_policy(args,model,train_prefixes,provenance)
    elif args.preflight_model:
        need(args.arm=='baseline' and not args.training_output and not args.dataset and not args.base_model,'preflight is baseline only, not a trained pair')
        cp=Path(args.preflight_model).resolve(strict=True);need(list(cp.glob('*.safetensors')),'local safetensors required')
        seed_all(0,args.threads);model=AutoModelForCausalLM.from_pretrained(str(cp),local_files_only=True,trust_remote_code=False,use_safetensors=True,dtype=getattr(torch,args.dtype)).eval()
        train_prefixes=set();provenance={'arm':'baseline','kind':'local-preflight','state_sha256':parameter_digest(model),'weights_sha256':{f.name:file_hash(f) for f in sorted(cp.glob('*.safetensors'))},'tokenizer_assets_sha256':identity['assets_sha256'],'max_new_tokens':args.max_new_tokens,'decode':'greedy','dtype':args.dtype}
    else:
        need(args.arm in ('baseline','uniform','cdup') and args.training_output and args.dataset,'training output and dataset required')
        root=Path(args.training_output).resolve(strict=True);manifest=strict_json((root/'training-manifest.json').read_text());dataset=read_dataset(args.dataset,'training')
        need(manifest.get('schema')=='dsh-hindsight-tuner/sft-trainer@1' and manifest['data_sha256']==dataset['data_sha256'] and manifest['manifest_sha256']==dataset['manifest_sha256'],'training manifest/dataset mismatch')
        train_prefixes=set(map(prefix_hash,dataset['rows']))
        trained=manifest['training'];expected=trained['initial_state_sha256'] if args.arm=='baseline' else trained['arms'][args.arm]['final_state_sha256']
        meta=dataset['manifest']['tokenizer'];need(identity['assets_sha256']==meta['assets_sha256'] and identity['template_sha256']==meta['template_sha256'] and identity['eos_id']==meta['eos_id'],'tokenizer assets differ from training')
        seed_all(manifest['settings']['seed'],args.threads)
        cp=root/args.arm;need(cp.is_dir() and list(cp.glob('*.safetensors')),'local safetensors checkpoint required')
        if trained['model']['kind']=='local-lora-qwen2':
            from trajectory_lora import load_adapter_model
            need(args.base_model,'LoRA checkpoint requires explicit local base model')
            expected_file=trained['baseline_adapter_file_sha256'] if args.arm=='baseline' else trained['arms'][args.arm]['adapter_file_sha256']
            need(file_hash(cp/'adapter.safetensors')==expected_file,'adapter file digest mismatch')
            model=load_adapter_model(args.base_model,cp,trained['model'],manifest['settings']['seed']).eval()
        else:
            need(not args.base_model and args.dtype=='float32','full checkpoint must use original FP32 path')
            model=AutoModelForCausalLM.from_pretrained(str(cp),local_files_only=True,trust_remote_code=False,use_safetensors=True,dtype=torch.float32).eval()
        need(parameter_digest(model)==expected,'model parameter hash mismatch')
        provenance={'arm':args.arm,'state_sha256':expected,'training_manifest_sha256':file_hash(root/'training-manifest.json'),'dataset_sha256':dataset['data_sha256'],'max_new_tokens':args.max_new_tokens,'decode':'greedy','seed':manifest['settings']['seed']}
    need(model.config.model_type=='qwen2','unsupported model type')
    if args.factorial_output:
        import transformers
        provenance['inference_threads']=torch.get_num_threads()
        provenance['torch_version']=torch.__version__
        provenance['transformers_version']=transformers.__version__
    if args.field_probes:
        need(args.semantic_output and args.semantic_arm=='targeted' and not args.balanced_output and args.decode_diagnostics,'field probes require exact semantic targeted eval policy')
        provenance['field_probes']='conditional-first-divergence@1'
    if args.decode_diagnostics:provenance['decode_diagnostics']='dsh-hindsight-tuner/decode-diagnostic@1'
    provenance['path_policy']='fixture-explicit-dot-alias@1'
    provenance['decode_config_sha256']=hashlib.sha256(json.dumps(model.generation_config.to_dict(),sort_keys=True,separators=(',',':')).encode()).hexdigest()
    provenance['generation_repetition_penalty']=model.generation_config.repetition_penalty
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def send_json(self,status,value):
            b=json.dumps(value).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(b)));self.end_headers();self.wfile.write(b)
        def do_GET(self):
            if self.path=='/identity':self.send_json(200,provenance)
            else:self.send_json(404,{'error':'not found'})
        def do_POST(self):
            try:
                need(self.path in ('/chat/completions','/v1/chat/completions') or (args.field_probes and self.path=='/field-probe'),'unknown endpoint');n=int(self.headers.get('Content-Length','0'));need(0<n<=1024*1024,'request limit');req=strict_json(self.rfile.read(n).decode())
                if self.path=='/field-probe':
                    from trajectory_field_probe import field_probe
                    self.send_json(200,field_probe(model,tok,train_prefixes,req));return
                need(req.get('temperature')==0,'greedy decode only')
                ids=render_prefix(tok,req);need(hashlib.sha256(json.dumps(ids,separators=(',',':')).encode()).hexdigest() not in train_prefixes,'exact training prompt prefix overlap');need(len(ids)+args.max_new_tokens<=model.config.max_position_embeddings and max(ids)<model.config.vocab_size,'context/vocab limit; no truncation')
                inp=torch.tensor([ids]);
                with torch.inference_mode():out=model.generate(inp,attention_mask=torch.ones_like(inp),do_sample=False,max_new_tokens=args.max_new_tokens,eos_token_id=tok.eos_token_id,pad_token_id=tok.eos_token_id)
                generated=out[0,len(ids):].tolist();ended=bool(generated and generated[-1]==tok.eos_token_id);text=tok.decode(generated[:-1] if ended else generated,skip_special_tokens=False)
                action,diagnostic=decode_action_diagnostic(text,ended,f'call-{len(req["messages"])}',tuple(tok.all_special_tokens))
                response={'choices':[{'message':action}], 'usage':{'prompt_tokens':len(ids),'completion_tokens':len(generated),'total_tokens':len(ids)+len(generated)}}
                if args.decode_diagnostics:response['trajectory_diagnostic']={'schema':'dsh-hindsight-tuner/decode-diagnostic@1',**diagnostic,'prompt_tokens':len(ids),'generated_tokens':len(generated),'eos':ended,'budget_exhausted':not ended and len(generated)==args.max_new_tokens}
                self.send_json(200,response)
            except Exception:self.send_json(400,{'error':'local policy request or generation failed'})
    with HTTPServer(('127.0.0.1',args.port),Handler) as server:
        print(json.dumps({'url':f'http://127.0.0.1:{server.server_port}',**provenance}),flush=True);server.serve_forever()

if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-policy:',e,file=sys.stderr);sys.exit(1)
