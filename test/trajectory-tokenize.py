"""Offline Python checks, no optional model dependencies. Real tokenizer
validation is a separate opt-in integration in the README."""
import copy
import importlib.util
import json
import pathlib
import random
import sys
import unittest
sys.dont_write_bytecode=True
path=pathlib.Path(__file__).resolve().parents[1]/'eval'/'trajectory_tokenize.py'
spec=importlib.util.spec_from_file_location('trajectory_tokenize',path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
TOOL={'type':'function','function':{'name':'read_file','description':'Read','parameters':{'type':'object'}}}
CALL={'id':'r1','type':'function','function':{'name':'read_file','arguments':'{"path":"registry.json"}'}}
REQ={'model':'fixture','messages':[{'role':'system','content':'system'},{'role':'user','content':'read registry'},{'role':'assistant','content':None,'tool_calls':[CALL]},{'role':'tool','tool_call_id':'r1','content':'result'}],'tools':[TOOL],'temperature':0}
ACT={'role':'assistant','content':'done','tool_calls':[]}

def row(req=REQ,act=ACT,provider='openai'):
    return dict(provider=provider,request=copy.deepcopy(req),target=copy.deepcopy(act),sessionId='eval-example',step=2,taskId='fixture',family='revenue',stage='definition',cohortKey='key',stateHash='s',actionHash='a',receiptId='r',verifierId='v',snapshotId='snapshot',source='observed',sampleWeight=1)

class MockTokenizer:
    """Intentionally NOT a real tokenizer: tests compiler contracts only."""
    all_special_tokens=[m.EOS];eos_token_id=1000000
    def apply_chat_template(self, msgs,tools,tokenize,add_generation_prompt):
        prefix='P:'+json.dumps(msgs if add_generation_prompt else msgs[:-1],sort_keys=True)+'|assistant\n'
        return prefix if add_generation_prompt else prefix+json.dumps(msgs[-1],sort_keys=True)+m.EOS+'\n'
    def encode(self,text,add_special_tokens=False):
        result=[]
        while text:
            if text.startswith(m.EOS):result.append(self.eos_token_id);text=text[len(m.EOS):]
            else:result.append(ord(text[0]));text=text[1:]
        return result

class TestTrajectoryTokenizer(unittest.TestCase):
    def test_openai_ordered_tool_and_context(self):
        msgs,tools,target=m.normalize('openai',REQ,ACT)
        self.assertEqual(msgs[2]['tool_calls'][0]['function']['arguments'],{'path':'registry.json'})
        self.assertEqual(msgs[3],{'role':'tool','content':'result'});self.assertEqual(target['content'],'done');self.assertEqual(tools,[TOOL])
    def test_anthropic_supported_normalization(self):
        req={'model':'fixture','system':'system','messages':[{'role':'user','content':[{'type':'text','text':'read registry'}]},{'role':'assistant','content':[{'type':'tool_use','id':'r1','name':'read_file','input':{'path':'registry.json'}}]},{'role':'user','content':[{'type':'tool_result','tool_use_id':'r1','content':'result'}]}],'tools':[{'name':'read_file','description':'Read','input_schema':{'type':'object'}}]}
        a={'role':'assistant','content':[{'type':'text','text':'done'}]};self.assertEqual(m.normalize('anthropic',req,a),m.normalize('openai',REQ,ACT))
        req['messages'][1]['content'].insert(0,{'type':'thinking','thinking':'privileged'});self.assertRaisesRegex(ValueError,'unsupported assistant block',m.normalize,'anthropic',req,a)
    def test_tool_id_order_and_missing_result_fail_closed(self):
        req=copy.deepcopy(REQ);req['messages'][-1]['tool_call_id']='other';self.assertRaisesRegex(ValueError,'out-of-order',m.normalize,'openai',req,ACT)
        req=copy.deepcopy(REQ);req['messages'].pop();self.assertRaisesRegex(ValueError,'incomplete conversation',m.normalize,'openai',req,ACT)
    def test_reserved_tokens_and_duplicate_arguments(self):
        req=copy.deepcopy(REQ);req['messages'][1]['content']+=' '+m.EOS;self.assertRaisesRegex(ValueError,'reserved control',m.normalize,'openai',req,ACT)
        req=copy.deepcopy(REQ);req['messages'][2]['tool_calls'][0]['function']['arguments']='{"path":"a","path":"b"}';self.assertRaisesRegex(ValueError,'duplicate JSON',m.normalize,'openai',req,ACT)
        req=copy.deepcopy(REQ);req['messages'][2]['tool_calls'][0]['function']['arguments']='{"path":"\\u003ctool_call>"}';self.assertRaisesRegex(ValueError,'reserved control',m.normalize,'openai',req,ACT)
    def test_strict_target_mask_and_eos(self):
        out=m.render_decision(MockTokenizer(),row(),10000)
        p=out['prefix_tokens'];self.assertEqual(out['labels'][:p],[-100]*p);self.assertEqual(out['labels'][p:],out['input_ids'][p:]);self.assertEqual(out['input_ids'][-1],MockTokenizer.eos_token_id);self.assertEqual(out['supervised_tokens'],len(out['labels'])-p)
        self.assertEqual(len(out['attention_mask']),len(out['input_ids']));self.assertRaisesRegex(ValueError,'max length',m.render_decision,MockTokenizer(),row(),4)
    def test_boundary_collision_is_not_guessed(self):
        class BoundaryTokenizer(MockTokenizer):
            def encode(self,text,add_special_tokens=False):
                ids=super().encode(text,add_special_tokens)
                if m.EOS in text:ids[0]+=10
                return ids
        self.assertRaisesRegex(ValueError,'boundary merged',m.render_decision,BoundaryTokenizer(),row(),10000)
    def test_exact_allocation_and_impossible_budget(self):
        self.assertEqual(m.allocate_tokens([3,7,11],[1,1,8],100),m.allocate_tokens([3,7,11],[1,1,8],100))
        counts=m.allocate_tokens([3,7,11],[1,1,8],100);self.assertEqual(sum(c*n for c,n in zip([3,7,11],counts)),100)
        self.assertRaisesRegex(ValueError,'unreachable',m.allocate_tokens,[6,10],[1,1],7)
        self.assertRaisesRegex(ValueError,'unreachable',m.allocate_tokens,[6,10],[1,1],8)
        self.assertEqual(m.allocate_tokens([6,10],[1,8],16,1),[1,1]);self.assertRaisesRegex(ValueError,'minimum coverage',m.allocate_tokens,[6,10],[1,8],12,1)
    def test_small_exact_feasibility_property(self):
        rng=random.Random(11)
        for _ in range(80):
            costs=[rng.randint(2,13) for _ in range(rng.randint(1,5))];budget=rng.randint(1,70);reachable={0}
            for k in range(1,budget+1):
                if any(k-c in reachable for c in costs):reachable.add(k)
            if budget in reachable:
                n=m.allocate_tokens(costs,[1 if i%2 else 8 for i in range(len(costs))],budget);self.assertEqual(sum(c*x for c,x in zip(costs,n)),budget);self.assertTrue(all(type(x) is int and x>=0 for x in n))
            else:self.assertRaisesRegex(ValueError,'unreachable',m.allocate_tokens,costs,[1]*len(costs),budget)
    def test_two_budget_denominators_report_other_token_count(self):
        rs=[dict(sampleWeight=1,supervised_tokens=3,sequence_tokens=20,cohortKey='x',stage='read'),dict(sampleWeight=8,supervised_tokens=7,sequence_tokens=31,cohortKey='x',stage='write')]
        _,_,sup=m.token_arms(rs,100,'supervised');self.assertEqual(sup['uniform']['supervised_tokens'],100);self.assertEqual(sup['cdup']['supervised_tokens'],100);self.assertNotEqual(sup['uniform']['sequence_tokens'],sup['cdup']['sequence_tokens'])
        _,_,seq=m.token_arms(rs,1000,'sequence');self.assertEqual(seq['uniform']['sequence_tokens'],1000);self.assertEqual(seq['cdup']['sequence_tokens'],1000)
        u,c,_=m.token_arms(rs,100,'supervised',1);self.assertTrue(all(n>=1 for n in u+c))
        _,_,same=m.token_arms(rs[:1],30,'supervised');self.assertTrue(same['identical_draw_schedule']);self.assertFalse(same['stage_supervised_mix_changed'])
    def test_source_stage_mix_exact_token_counts(self):
        rows=[dict(sampleWeight=1,supervised_tokens=3,sequence_tokens=20,cohortKey='x',stage='read',source='observed'),dict(sampleWeight=8,supervised_tokens=7,sequence_tokens=31,cohortKey='x',stage='write',source='replayed')]
        u,c,s=m.token_arms(rows,100,'supervised',1)
        for arm,counts in [('uniform',u),('cdup',c)]:
            mix=s['source_stage_mix'][arm]
            self.assertEqual(sum(r['supervised_tokens'] for r in mix),100)
            self.assertEqual({r['source']:r['supervised_tokens'] for r in mix},{r['source']:r['supervised_tokens']*n for r,n in zip(rows,counts)})
            self.assertEqual(sum(x['sequence_tokens'] for x in mix),s[arm]['sequence_tokens'])
    def test_unsupported_metadata_and_extra_system(self):
        req=copy.deepcopy(REQ);req['response_format']={'type':'json_object'};self.assertRaisesRegex(ValueError,'metadata',m.normalize,'openai',req,ACT)
        req=copy.deepcopy(REQ);req['messages'].insert(1,{'role':'user','content':[{'type':'image','image':'x'}]});self.assertRaisesRegex(ValueError,'text message',m.normalize,'openai',req,ACT)

if __name__=='__main__':unittest.main(verbosity=2)
