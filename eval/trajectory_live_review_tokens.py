#!/usr/bin/env python3
"""V58 tokenizer acceptance, never train or mix heldout rows into training."""
import argparse, hashlib, json
from pathlib import Path
from trajectory_tokenize import load_tokenizer,normalize,need,EOS,IGNORE,strict_json

def render(tok,sample,target):
    msgs,tools,action=normalize(sample['provider'],sample['request'],target,tuple(tok.all_special_tokens))
    prefix=tok.apply_chat_template(msgs,tools=tools,tokenize=False,add_generation_prompt=True)
    full=tok.apply_chat_template([*msgs,action],tools=tools,tokenize=False,add_generation_prompt=False)
    need(full.startswith(prefix) and full.endswith(EOS+'\n'),'template prefix/EOS mismatch')
    p=tok.encode(prefix,add_special_tokens=False); f=tok.encode(full,add_special_tokens=False)
    need(p and f[:len(p)]==p,'token prefix mismatch')
    suffix=f[len(p):]; eos=tok.eos_token_id
    need(suffix.count(eos)==1 and suffix[suffix.index(eos)+1:]==tok.encode('\n',add_special_tokens=False),'invalid target boundary')
    t=suffix[:suffix.index(eos)+1]
    need(len(t)>1 and len(p)+len(t)<=2048,'empty or oversize action')
    h=hashlib.sha256(json.dumps(p,separators=(',',':')).encode()).hexdigest()
    return {'prefix_hash':h,'prefix_tokens':len(p),'supervised_tokens':len(t),'input_ids':p+t,'labels':[IGNORE]*len(p)+t,'attention_mask':[1]*(len(p)+len(t))}

def main():
    a=argparse.ArgumentParser();a.add_argument('summary');a.add_argument('tokenizer');a.add_argument('out');args=a.parse_args()
    result=strict_json(Path(args.summary).read_text())
    need(result['schema']=='dsh-hindsight-tuner/live-review@1' and result['mode']=='live-model','requires actual live model result')
    tok,identity=load_tokenizer(args.tokenizer,'Qwen/Qwen2.5-0.5B-Instruct','7ae557604adf67be50417f59c2c2f167def9a775')
    need(identity['assets_sha256']==result['identity']['tokenizer_assets_sha256'],'tokenizer identity mismatch')
    out=Path(args.out);out.mkdir(mode=0o700,exist_ok=False)
    stats={}; hashes={}; rows={x['id']:x for x in result['rows']}
    for split in ('train','heldout'):
        groups=result['partitions'][split]; positives=[];preferences=[]
        def check_prefix(entry,r):
            for source in entry['sourceIds']:
                case,stage=source.rsplit(':',1)
                need(rows[case]['split']==split,'cross-split source')
                need(r['prefix_tokens']==rows[case][stage+'Usage']['prompt_tokens'],'rendered prefix differs from model prompt token count')
        for entry in groups['sft']:
            sample=entry['sample'];r=render(tok,sample,sample['target']);check_prefix(entry,r)
            positives.append({'source_ids':entry['sourceIds'],**r})
        for entry in groups['preferences']:
            sample=entry['sample'];accepted=render(tok,sample,sample['target']);rejected=render(tok,sample,sample['rejected'])
            check_prefix(entry,accepted)
            need(accepted['prefix_hash']==rejected['prefix_hash'] and accepted['input_ids'][:accepted['prefix_tokens']]==rejected['input_ids'][:rejected['prefix_tokens']] and accepted['input_ids']!=rejected['input_ids'],'preference is not same-state distinct target')
            preferences.append({'source_ids':entry['sourceIds'],'preferred':accepted,'rejected':rejected})
        hashes[split]={r['prefix_hash'] for r in positives}
        for kind,items in [('sft',positives),('preferences',preferences)]:
            with (out/f'{split}-{kind}-tokens.jsonl').open('x') as f:
                for r in items:f.write(json.dumps(r,separators=(',',':'))+'\n')
        stats[split]={'sft':len(positives),'preferences':len(preferences),'supervised_tokens':sum(r['supervised_tokens'] for r in positives),'prefix_tokens':sum(r['prefix_tokens'] for r in positives),'all_history_masked':all(r['labels'][:r['prefix_tokens']]==[IGNORE]*r['prefix_tokens'] for r in positives)}
    need(not hashes['train']&hashes['heldout'],'tokenized prefix crosses partitions')
    print(json.dumps({'schema':'dsh-hindsight-tuner/live-review-token-audit@1','tokenizer':identity,'partitions':stats,'cross_split_prefix_overlap':0,'optimizer_updates':0},indent=2,sort_keys=True))
if __name__=='__main__':main()
