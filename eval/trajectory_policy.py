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


def decode_action(text, eos, call_id, specials=()):
    """Do not turn invalid generations into executable actions. A malformed
    or non-terminated output becomes an explicit final failure, not a repair."""
    failed={'content':'[invalid generation]','tool_calls':[]}
    if not eos:return failed
    text=text.strip()
    if not text:return failed
    if '<tool_call>' not in text:
        try:no_reserved(text,specials)
        except ValueError:return failed
        return {'content':text,'tool_calls':[]}
    match=re.fullmatch(r'<tool_call>\s*(.*?)\s*</tool_call>',text,re.S)
    if not match:return failed
    try:
        call=strict_json(match.group(1));need(isinstance(call,dict) and set(call)=={'name','arguments'},'invalid call')
        args=call['arguments'];need(isinstance(args,dict),'invalid args');no_reserved(args,specials)
        name=call['name']
        allowed=(name=='read_file' and args=={'path':'registry.json'}) or (name=='write_file' and set(args)=={'path','content'} and args['path']=='result.json' and isinstance(args['content'],str) and len(args['content'].encode())<=4096)
        need(allowed,'disallowed tool/path')
        return {'content':None,'tool_calls':[{'id':call_id,'type':'function','function':{'name':name,'arguments':json.dumps(args,ensure_ascii=False,separators=(',',':'))}}]}
    except (ValueError,TypeError,KeyError):return failed


def render_prefix(tokenizer,request):
    msgs,tools,_=normalize('openai',request,{'role':'assistant','content':'placeholder'},tuple(tokenizer.all_special_tokens))
    prefix=tokenizer.apply_chat_template(msgs,tools=tools,tokenize=False,add_generation_prompt=True)
    return tokenizer.encode(prefix,add_special_tokens=False)


def main():
    p=argparse.ArgumentParser();p.add_argument('--training-output',required=True);p.add_argument('--dataset',required=True);p.add_argument('--tokenizer',required=True);p.add_argument('--arm',choices=['baseline','uniform','cdup'],required=True);p.add_argument('--port',type=int,default=0);p.add_argument('--max-new-tokens',type=int,default=128);p.add_argument('--threads',type=int,default=2);args=p.parse_args()
    need(0<=args.port<=65535 and 1<=args.max_new_tokens<=512 and 1<=args.threads<=64,'invalid serve options')
    root=Path(args.training_output).resolve(strict=True);manifest=strict_json((root/'training-manifest.json').read_text());dataset=read_dataset(args.dataset,'training')
    need(manifest.get('schema')=='dsh-hindsight-tuner/sft-trainer@1' and manifest['data_sha256']==dataset['data_sha256'] and manifest['manifest_sha256']==dataset['manifest_sha256'],'training manifest/dataset mismatch')
    train_prefixes=set(map(prefix_hash,dataset['rows']))
    trained=manifest['training'];expected=trained['initial_state_sha256'] if args.arm=='baseline' else trained['arms'][args.arm]['final_state_sha256']
    tok,identity=load_tokenizer(args.tokenizer,None,None);meta=dataset['manifest']['tokenizer'];need(identity['assets_sha256']==meta['assets_sha256'] and identity['template_sha256']==meta['template_sha256'] and identity['eos_id']==meta['eos_id'],'tokenizer assets differ from training')
    from transformers import AutoModelForCausalLM
    import torch
    seed_all(manifest['settings']['seed'],args.threads)
    cp=root/args.arm;need(cp.is_dir() and list(cp.glob('*.safetensors')),'local safetensors checkpoint required')
    model=AutoModelForCausalLM.from_pretrained(str(cp),local_files_only=True,trust_remote_code=False,use_safetensors=True,dtype=torch.float32).eval()
    need(model.config.model_type=='qwen2' and parameter_digest(model)==expected,'model parameter hash mismatch')
    provenance={'arm':args.arm,'state_sha256':expected,'training_manifest_sha256':file_hash(root/'training-manifest.json'),'dataset_sha256':dataset['data_sha256'],'max_new_tokens':args.max_new_tokens,'decode':'greedy','seed':manifest['settings']['seed']}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def send_json(self,status,value):
            b=json.dumps(value).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(b)));self.end_headers();self.wfile.write(b)
        def do_GET(self):
            if self.path=='/identity':self.send_json(200,provenance)
            else:self.send_json(404,{'error':'not found'})
        def do_POST(self):
            try:
                need(self.path in ('/chat/completions','/v1/chat/completions'),'unknown endpoint');n=int(self.headers.get('Content-Length','0'));need(0<n<=1024*1024,'request limit');req=strict_json(self.rfile.read(n).decode());need(req.get('temperature')==0,'greedy decode only')
                ids=render_prefix(tok,req);need(hashlib.sha256(json.dumps(ids,separators=(',',':')).encode()).hexdigest() not in train_prefixes,'exact training prompt prefix overlap');need(len(ids)+args.max_new_tokens<=model.config.max_position_embeddings and max(ids)<model.config.vocab_size,'context/vocab limit; no truncation')
                inp=torch.tensor([ids]);
                with torch.inference_mode():out=model.generate(inp,attention_mask=torch.ones_like(inp),do_sample=False,max_new_tokens=args.max_new_tokens,eos_token_id=tok.eos_token_id,pad_token_id=tok.eos_token_id)
                generated=out[0,len(ids):].tolist();ended=bool(generated and generated[-1]==tok.eos_token_id);text=tok.decode(generated[:-1] if ended else generated,skip_special_tokens=False)
                action=decode_action(text,ended,f'call-{len(req["messages"])}',tuple(tok.all_special_tokens));self.send_json(200,{'choices':[{'message':action}], 'usage':{'prompt_tokens':len(ids),'completion_tokens':len(generated),'total_tokens':len(ids)+len(generated)}})
            except Exception:self.send_json(400,{'error':'local policy request or generation failed'})
    with HTTPServer(('127.0.0.1',args.port),Handler) as server:
        print(json.dumps({'url':f'http://127.0.0.1:{server.server_port}',**provenance}),flush=True);server.serve_forever()

if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-policy:',e,file=sys.stderr);sys.exit(1)
