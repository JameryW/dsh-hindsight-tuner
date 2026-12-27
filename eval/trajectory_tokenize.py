#!/usr/bin/env python3
"""Local tokenizer adapter and exact whole-decision token-budget scheduler.
Only the pinned Qwen2.5 tool-aware ChatML template is supported in V3. Do not
pretend another model's renderer is compatible. No model weights are loaded.
"""
import argparse
import hashlib
import heapq
import json
import math
import os
import re
import shutil
import sys
from collections import defaultdict
from pathlib import Path

PROFILE = 'qwen2.5-chatml-tools@1'
TEMPLATE_SHA = 'cd8e9439f0570856fd70470bf8889ebd8b5d1107207f67a5efb46e342330527f'
EOS = '<|im_end|>'
IGNORE = -100
MAX_BUDGET = 10_000_000
MAX_EXPANDED_TOKENS = 5_000_000
MAX_POOL_TOKENS = 5_000_000
RESERVED = ('<|im_start|>', EOS, '<|endoftext|>', '<tool_call>', '</tool_call>', '<tool_response>', '</tool_response>', '<tools>', '</tools>')


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def no_duplicates(pairs):
    obj = {}
    for k, v in pairs:
        need(k not in obj, 'duplicate JSON key')
        obj[k] = v
    return obj


def strict_json(s):
    def reject(v):
        raise ValueError('non-finite JSON constant')
    return json.loads(s, object_pairs_hook=no_duplicates, parse_constant=reject)


def no_reserved(x, additional=()):
    if isinstance(x, str):
        need(not any(t and t in x for t in (*RESERVED, *additional)), 'reserved control token in supplied content')
    elif isinstance(x, list):
        for v in x:
            no_reserved(v, additional)
    elif isinstance(x, dict):
        for k, v in x.items():
            no_reserved(k, additional)
            no_reserved(v, additional)
    elif isinstance(x, float):
        need(math.isfinite(x), 'non-finite input')


def only_keys(obj, allowed, required=()):
    return isinstance(obj, dict) and set(obj) <= set(allowed) and set(required) <= set(obj)


def normalize_tools(provider, tools):
    need(isinstance(tools, list), 'missing tool schema list')
    normalized = []
    names = set()
    for tool in tools:
        if provider == 'anthropic':
            need(only_keys(tool, ['name', 'description', 'input_schema'], ['name', 'input_schema']), 'unsupported Anthropic tool schema')
            function = {'name': tool['name'], 'parameters': tool['input_schema']}
            if 'description' in tool:
                function['description'] = tool['description']
        else:
            need(only_keys(tool, ['type', 'function'], ['type', 'function']) and tool['type'] == 'function', 'unsupported tool type')
            function = tool['function']
            need(only_keys(function, ['name', 'description', 'parameters'], ['name', 'parameters']), 'unsupported function schema')
        name = function['name']
        need(isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,64}',name) is not None and name not in names and isinstance(function['parameters'], dict), 'invalid or duplicate tool schema')
        names.add(name)
        normalized.append({'type': 'function', 'function': function})
    return normalized, names


def normalize(provider, request, target, additional_special=()):
    """Preserve public content and ordered tool semantics. Qwen's pinned template
    does not represent provider call IDs, so only unambiguous ordered response
    batches are allowed. Reject unsupported blocks instead of silently dropping them.
    """
    need(provider in ('openai', 'deepseek', 'ollama', 'anthropic'), 'unsupported provider')
    need(only_keys(request, ['model', 'messages', 'tools', 'temperature', 'max_tokens', 'system'], ['model', 'messages', 'tools']), 'unsupported request metadata')
    need(isinstance(request['messages'], list) and request['messages'], 'empty request messages')
    need(isinstance(target, dict) and target.get('role') == 'assistant', 'invalid target role')
    no_reserved(request, additional_special)
    no_reserved(target, additional_special)
    tools, names = normalize_tools(provider, request['tools'])
    result, pending, seen = [], [], set()

    def add_call(call_id, name, args):
        need(isinstance(call_id, str) and call_id and call_id not in seen and name in names and isinstance(args, dict), 'unbound/invalid/duplicate tool call')
        seen.add(call_id)
        pending.append(call_id)
        return {'type': 'function', 'function': {'name': name, 'arguments': args}}

    def assistant(m):
        need(not pending, 'unanswered prior tool call')
        calls, text = [], ''
        if provider == 'anthropic':
            need(only_keys(m, ['role', 'content'], ['role', 'content']) and isinstance(m['content'], list), 'unsupported Anthropic assistant')
            for block in m['content']:
                if block.get('type') == 'text':
                    need(not calls and only_keys(block, ['type', 'text'], ['type', 'text']) and isinstance(block['text'], str), 'unsupported assistant text ordering')
                    need(not text, 'multiple assistant text blocks are ambiguous')
                    text = block['text']
                elif block.get('type') == 'tool_use':
                    need(only_keys(block, ['type', 'id', 'name', 'input'], ['type', 'id', 'name', 'input']), 'unsupported tool_use block')
                    calls.append(add_call(block['id'], block['name'], block['input']))
                else:
                    raise ValueError('unsupported assistant block (including private thinking)')
        else:
            need(only_keys(m, ['role', 'content', 'tool_calls'], ['role', 'content']), 'unsupported OpenAI assistant fields')
            text = m['content'] if m['content'] is not None else ''
            need(isinstance(text, str) and isinstance(m.get('tool_calls', []), list), 'invalid assistant content')
            for c in m.get('tool_calls', []):
                need(only_keys(c, ['id', 'type', 'function'], ['id', 'type', 'function']) and c['type'] == 'function' and only_keys(c['function'], ['name', 'arguments'], ['name', 'arguments']), 'unsupported function call')
                need(isinstance(c['function']['arguments'], str), 'tool arguments must be JSON text')
                args = strict_json(c['function']['arguments'])
                no_reserved(args, additional_special)
                calls.append(add_call(c['id'], c['function']['name'], args))
        need(text or calls, 'assistant target has no content')
        return {'role': 'assistant', 'content': text, **({'tool_calls': calls} if calls else {})}

    def tool_result(call_id, content):
        need(pending and call_id == pending[0] and isinstance(content, str), 'missing, out-of-order, or non-text tool result')
        pending.pop(0)
        result.append({'role': 'tool', 'content': content})

    if provider == 'anthropic':
        need(isinstance(request.get('system'), str), 'unsupported Anthropic system prompt')
        result.append({'role': 'system', 'content': request['system']})
    else:
        need('system' not in request, 'unexpected separate system prompt')
    for m in request['messages']:
        role = m.get('role')
        if role == 'assistant':
            result.append(assistant(m))
        elif provider == 'anthropic' and role == 'user':
            need(only_keys(m, ['role', 'content'], ['role', 'content']) and isinstance(m['content'], list) and m['content'], 'invalid Anthropic user content')
            blocks = m['content']
            if all(b.get('type') == 'tool_result' for b in blocks):
                for b in blocks:
                    need(only_keys(b, ['type', 'tool_use_id', 'content', 'is_error'], ['type', 'tool_use_id', 'content']) and not b.get('is_error'), 'unsupported/error Anthropic result')
                    tool_result(b['tool_use_id'], b['content'])
            else:
                need(not pending and len(blocks) == 1 and blocks[0].get('type') == 'text' and only_keys(blocks[0], ['type', 'text'], ['type', 'text']) and isinstance(blocks[0]['text'], str), 'unsupported mixed/multiple user blocks')
                result.append({'role': 'user', 'content': blocks[0]['text']})
        elif provider != 'anthropic' and role in ('user', 'system'):
            need(not pending and only_keys(m, ['role', 'content'], ['role', 'content']) and isinstance(m['content'], str), 'unsupported or interrupted text message')
            result.append({'role': role, 'content': m['content']})
        elif provider != 'anthropic' and role == 'tool':
            need(only_keys(m, ['role', 'tool_call_id', 'content'], ['role', 'tool_call_id', 'content']), 'unsupported tool message')
            tool_result(m['tool_call_id'], m['content'])
        else:
            raise ValueError('unsupported message role')
    need(not pending and result and result[0]['role'] == 'system' and len(result) >= 2 and result[-1]['role'] in ('user','tool') and any(m['role']=='user' for m in result), 'incomplete conversation/system/user context')
    current = assistant(target)
    return result, tools, current


def render_decision(tokenizer, row, max_length):
    """Mask all prefix tokens, including prior assistant/tool turns and schema.
    Verify text and token prefix, keep target EOS, discard only template newline.
    Never truncate a decision or try to repair a boundary by guessing offsets.
    """
    msgs, tools, target = normalize(row['provider'], row['request'], row['target'], tuple(tokenizer.all_special_tokens))
    prefix = tokenizer.apply_chat_template(msgs, tools=tools, tokenize=False, add_generation_prompt=True)
    full = tokenizer.apply_chat_template([*msgs, target], tools=tools, tokenize=False, add_generation_prompt=False)
    need(full.startswith(prefix) and full.endswith(EOS+'\n'), 'chat template prefix/EOS mismatch')
    need(EOS not in full[len(prefix):-len(EOS+'\n')], 'multiple target EOS markers')
    prefix_ids = tokenizer.encode(prefix, add_special_tokens=False)
    full_ids = tokenizer.encode(full, add_special_tokens=False)
    need(prefix_ids and full_ids[:len(prefix_ids)] == prefix_ids, 'token boundary merged across target prefix')
    target_ids = full_ids[len(prefix_ids):]
    eos_id = tokenizer.eos_token_id
    need(isinstance(eos_id, int) and target_ids.count(eos_id) == 1, 'target EOS not unique')
    stop = target_ids.index(eos_id)+1
    need(target_ids[stop:] == tokenizer.encode('\n', add_special_tokens=False), 'unexpected tokens after target EOS')
    target_ids = target_ids[:stop]
    need(len(target_ids)>1, 'empty supervised target')
    ids = prefix_ids+target_ids
    need(len(ids)<=max_length, 'decision exceeds max length; no truncation permitted')
    return {k:row[k] for k in ('sessionId','step','taskId','family','stage','cohortKey','provider','stateHash','actionHash','receiptId','verifierId','snapshotId','source','sampleWeight')} | {
        'input_ids':ids, 'labels':[IGNORE]*len(prefix_ids)+target_ids, 'attention_mask':[1]*len(ids),
        'prefix_tokens':len(prefix_ids),'supervised_tokens':len(target_ids),'sequence_tokens':len(ids)}


class Reachability:
    """Exact unbounded integer-sum reachability via minimum cost per residue.
    Bounded complexity; an unreachable token budget is rejected, never rounded.
    """
    def __init__(self, costs):
        need(costs and all(type(c) is int and c>0 for c in costs),'invalid token costs')
        self.gcd=math.gcd(*costs)
        units=sorted({c//self.gcd for c in costs});self.mod=units[0]
        edges={}
        for c in units:
            k=c%self.mod
            if k and k not in edges:
                edges[k]=c
        need(self.mod<=16384 and self.mod*max(1,len(edges))<=5_000_000,'token-budget feasibility limit; use a smaller cohort')
        self.dist=[math.inf]*self.mod;self.dist[0]=0;queue=[(0,0)]
        while queue:
            d,r=heapq.heappop(queue)
            if d!=self.dist[r]:continue
            for k,c in edges.items():
                rr=(r+k)%self.mod;nd=d+c
                if nd<self.dist[rr]:self.dist[rr]=nd;heapq.heappush(queue,(nd,rr))
    def possible(self,b):
        return b>=0 and b%self.gcd==0 and self.dist[(b//self.gcd)%self.mod]<=b//self.gcd


def allocate_tokens(costs, weights, budget, min_draws=0):
    """Whole-target counts approximate desired weighted draw rates at an exact
    budget. Quantization can change rates; manifest reports actual distribution.
    Start with fractional floor allocation, repair remainder feasibility by
    removing complete draws, then choose largest remaining count deficit among
    feasible additions. Deterministic input-order ties; no partial labels.
    """
    need(type(budget) is int and 0<budget<=MAX_BUDGET,'invalid token budget')
    need(len(costs)==len(weights) and all(isinstance(w,(int,float)) and not isinstance(w,bool) and math.isfinite(w) and w>0 for w in weights),'invalid weights')
    need(type(min_draws) is int and min_draws in (0,1),'minimum draws must be 0 or 1')
    reach=Reachability(costs)
    original_budget=budget;budget-=sum(costs)*min_draws
    need(budget>=0,'budget below minimum coverage cost')
    need(reach.possible(budget),f'exact budget {original_budget} unreachable with minimum coverage {min_draws} (length gcd={reach.gcd})')
    if budget==0:return [min_draws]*len(costs)
    denom=sum(c*w for c,w in zip(costs,weights));ideal=[budget*w/denom for w in weights];counts=[math.floor(x) for x in ideal]
    remaining=budget-sum(c*n for c,n in zip(costs,counts))
    while not reach.possible(remaining):
        eligible=[i for i,n in enumerate(counts) if n>0]
        need(eligible,'unable to repair token budget')
        solutions=[i for i in eligible if reach.possible(remaining+costs[i])]
        i=max(solutions or eligible,key=lambda j:(counts[j]-ideal[j],costs[j],-j));counts[i]-=1;remaining+=costs[i]
    while remaining:
        eligible=[i for i,c in enumerate(costs) if c<=remaining and reach.possible(remaining-c)]
        need(eligible,'no feasible whole-decision allocation')
        i=max(eligible,key=lambda j:(ideal[j]-counts[j],weights[j],-j));counts[i]+=1;remaining-=costs[i]
    counts=[n+min_draws for n in counts]
    need(sum(c*n for c,n in zip(costs,counts))==original_budget,'internal token allocation mismatch')
    return counts


def arm_summary(rows, counts):
    summary={'draws':sum(counts),'supervised_tokens':0,'sequence_tokens':0,'zero_draw_examples':0,'stages':{}}
    stages=defaultdict(lambda:{'draws':0,'supervised_tokens':0,'sequence_tokens':0})
    for r,n in zip(rows,counts):
        sup=n*r['supervised_tokens'];seq=n*r['sequence_tokens'];s=stages[(r['cohortKey'],r['stage'])];s['draws']+=n;s['supervised_tokens']+=sup;s['sequence_tokens']+=seq
        summary['supervised_tokens']+=sup;summary['sequence_tokens']+=seq;summary['zero_draw_examples']+=n==0
    summary['stages']=[{'cohortKey':k[0],'stage':k[1],**v} for k,v in sorted(stages.items())]
    return summary


def source_stage_summary(rows,counts):
    # Source and stage are correlated in a mixed oracle/behavior pool. Report
    # this separately from arm_summary to preserve older trainer manifests.
    cells=defaultdict(lambda:{'draws':0,'supervised_tokens':0,'sequence_tokens':0})
    for r,n in zip(rows,counts):
        c=cells[(r['cohortKey'],r.get('source','unspecified'),r['stage'])]
        c['draws']+=n;c['supervised_tokens']+=n*r['supervised_tokens'];c['sequence_tokens']+=n*r['sequence_tokens']
    return [{'cohortKey':k[0],'source':k[1],'stage':k[2],**v} for k,v in sorted(cells.items())]


def token_arms(rows,budget,kind,min_draws=0):
    need(rows and kind in ('supervised','sequence'),'invalid token-budget kind or empty pool')
    key=kind+'_tokens';costs=[r[key] for r in rows]
    uniform=allocate_tokens(costs,[1]*len(rows),budget,min_draws);cdup=allocate_tokens(costs,[r['sampleWeight'] for r in rows],budget,min_draws)
    a,b=arm_summary(rows,uniform),arm_summary(rows,cdup)
    need(a[key]==b[key]==budget,'budget equality mismatch')
    return uniform,cdup,{'uniform':a,'cdup':b,'budget_kind':kind,'budget':budget,'minimum_draws_per_decision':min_draws,'equal_budget':True,'identical_draw_schedule':uniform==cdup,'stage_supervised_mix_changed':[(x['cohortKey'],x['stage'],x['supervised_tokens']) for x in a['stages']]!=[(x['cohortKey'],x['stage'],x['supervised_tokens']) for x in b['stages']], 'source_stage_mix':{'uniform':source_stage_summary(rows,uniform),'cdup':source_stage_summary(rows,cdup)}}


def file_hash(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()


def load_tokenizer(path,model_id,revision):
    p=Path(path).resolve(strict=True);need(p.is_dir(),'tokenizer must be a local directory')
    from transformers import AutoTokenizer, __version__ as tf_version
    from tokenizers import __version__ as tok_version
    # Never load weights, fetch remotely, execute custom tokenizer or model code.
    tok=AutoTokenizer.from_pretrained(str(p),local_files_only=True,trust_remote_code=False,use_fast=True)
    need(tok.is_fast and isinstance(tok.chat_template,str),'fast tokenizer with explicit template required')
    template_hash=hashlib.sha256(tok.chat_template.encode()).hexdigest()
    need(template_hash==TEMPLATE_SHA and tok.eos_token==EOS,'unsupported chat template; V3 supports only pinned Qwen2.5 tool ChatML')
    files={}
    for name in ('tokenizer.json','tokenizer_config.json','config.json','vocab.json','merges.txt','special_tokens_map.json','added_tokens.json','chat_template.jinja','tokenizer.model'):
        f=p/name
        if f.is_file():files[name]=file_hash(f)
    need('tokenizer.json' in files and 'tokenizer_config.json' in files,'missing tokenizer assets')
    config=strict_json((p/'config.json').read_text(encoding='utf-8')) if (p/'config.json').is_file() else {}
    limits=[v for v in (getattr(tok,'model_max_length',None),config.get('max_position_embeddings')) if type(v) is int and 1<v<=1_000_000]
    model_limit=min(limits) if limits else None
    meta={'profile':PROFILE,'configured_context_limit':model_limit,'configured_vocab_size':config.get('vocab_size'),'tokenizer_id_asserted':model_id,'revision_asserted':revision,'template_sha256':template_hash,'assets_sha256':files,'transformers_version':tf_version,'tokenizers_version':tok_version,'eos_id':tok.eos_token_id,'vocab_size':len(tok)}
    return tok,meta


def write_jsonl(path,rows):
    # Explicit owner-only files (POSIX); destination directory must also be private.
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w',encoding='utf-8',newline='\n') as f:
        for r in rows:f.write(json.dumps(r,ensure_ascii=False,separators=(',',':'))+'\n')


def write_json(path,obj):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w',encoding='utf-8',newline='\n') as f:json.dump(obj,f,ensure_ascii=False,indent=2);f.write('\n')


def main():
    p=argparse.ArgumentParser();p.add_argument('--tokenizer',required=True);p.add_argument('--out',required=True);p.add_argument('--budget',type=int,required=True);p.add_argument('--budget-kind',choices=['supervised','sequence'],default='supervised');p.add_argument('--min-draws',type=int,choices=[0,1],default=0);p.add_argument('--max-length',type=int,default=32768);p.add_argument('--tokenizer-id');p.add_argument('--tokenizer-revision');p.add_argument('--expand',choices=['true','false'],default='false');args=p.parse_args()
    need(1<args.max_length<=131072,'invalid max length')
    source=strict_json(sys.stdin.read());need(isinstance(source.get('rows'),list) and source['rows'] and isinstance(source.get('source'),dict) and re.fullmatch(r'[0-9a-f]{64}',source['source'].get('examplesHash','')),'empty or unverified dataset envelope')
    tokenizer,meta=load_tokenizer(args.tokenizer,args.tokenizer_id,args.tokenizer_revision)
    need(meta['configured_context_limit'] is None or args.max_length<=meta['configured_context_limit'],'max length exceeds tokenizer/model configured context')
    rows=[];pool_tokens=0
    for row in source['rows']:
        try:rows.append(render_decision(tokenizer,row,args.max_length))
        except ValueError as e:raise ValueError(f"decision {row.get('sessionId')}/{row.get('step')}: {e}") from None
        except Exception:raise ValueError(f"decision {row.get('sessionId')}/{row.get('step')}: unsupported or malformed rendering") from None
        pool_tokens+=rows[-1]['sequence_tokens'];need(pool_tokens<=MAX_POOL_TOKENS,'tokenized pool exceeds local size limit; shard the input')
    if type(meta['configured_vocab_size']) is int:need(all(0<=t<meta['configured_vocab_size'] for r in rows for t in r['input_ids']),'token ID exceeds configured model vocabulary')
    u,c,comparison=token_arms(rows,args.budget,args.budget_kind,args.min_draws)
    for row,x,y in zip(rows,u,c):row['uniform_draws']=x;row['cdup_draws']=y
    if args.expand=='true':need(all(comparison[k]['sequence_tokens']<=MAX_EXPANDED_TOKENS for k in ('uniform','cdup')),'expanded output exceeds sequence-token safety limit; use compact schedule')
    out=Path(args.out).resolve();out.mkdir(mode=0o700)
    try:
        examples=out/'tokenized.jsonl';write_jsonl(examples,rows)
        artifacts={'tokenized.jsonl':file_hash(examples)}
        if args.expand=='true':
            # Exact deterministic expansion; shuffle whole examples in the trainer
            # only if desired, not by random weighted resampling.
            for name,counts in [('uniform',u),('cdup',c)]:
                path=out/(name+'.jsonl');write_jsonl(path,({k:r[k] for k in ('input_ids','labels','attention_mask','sessionId','step')} for r,n in zip(rows,counts) for _ in range(n)));artifacts[path.name]=file_hash(path)
        manifest={'schema':'dsh-hindsight-tuner/token-sft@1','source':source['source'],'tokenizer':meta,'comparison':comparison,'unique_decisions':len(rows),'max_length':args.max_length,'files_sha256':artifacts,'scope':'whole decision data allocation only; no training or equal FLOPs claim'}
        write_json(out/'token-manifest.json',manifest)
        print(f"tokenized {len(rows)} verified decisions; exact {args.budget} {args.budget_kind} tokens per arm")
    except Exception:
        shutil.rmtree(out);raise


if __name__=='__main__':
    try:main()
    except Exception as e:print('trajectory-tokenize:',str(e),file=sys.stderr);sys.exit(1)
