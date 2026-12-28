import importlib.util
import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'eval'))
from trajectory_field_probe import candidate_positions,score_conditional,result_fields

class ProbeTest(unittest.TestCase):
    def test_first_divergence_in_correct_prefix(self):
        a={'prefix_tokens':2,'input_ids':[1,2,3,4,5,9]}
        b={'prefix_tokens':2,'input_ids':[1,2,3,8,5,9]}
        self.assertEqual(candidate_positions(a,b),(3,4,8))
        with self.assertRaises(ValueError):candidate_positions(a,{**b,'input_ids':[2,2,3,8,5,9]})
        with self.assertRaises(ValueError):candidate_positions(a,a)
    def test_write_validation(self):
        a={'content':None,'tool_calls':[{'function':{'name':'write_file','arguments':'{"path":"result.json","content":"{\\"decision\\":\\"defer\\"}"}'}}]}
        self.assertEqual(result_fields(a),{'decision':'defer'})
        with self.assertRaises(ValueError):result_fields({**a,'content':'unexpected'})
    @unittest.skipUnless(importlib.util.find_spec('torch'),'optional torch')
    def test_conditional_logit_alignment(self):
        import torch
        from types import SimpleNamespace
        class Model(torch.nn.Module):
            config=SimpleNamespace(max_position_embeddings=20,vocab_size=10)
            def forward(self,input_ids,attention_mask,use_cache,logits_to_keep):
                logits=torch.zeros((1,input_ids.shape[1],10));logits[0,2,4]=3;logits[0,2,8]=1;logits[0,4,9]=4
                return SimpleNamespace(logits=logits[:,-logits_to_keep:])
        row={'prefix_tokens':2,'input_ids':[1,2,3,4,5,9]}
        other={'prefix_tokens':2,'input_ids':[1,2,3,8,5,9]}
        m,e=score_conditional(Model(),row,[('version',other)],9)
        self.assertEqual(m,[{'axis':'version','margin':2.,'chosenPreferred':True,'targetOffset':1}]);self.assertGreater(e,-.3)
if __name__=='__main__':unittest.main()
