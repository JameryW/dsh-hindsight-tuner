"""Exact same-prefix divergence and optional tiny actual gradient test."""
import pathlib,sys,unittest
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
from trajectory_semantic import first_divergence,score_write,semantic_step
from trajectory_tokenize import IGNORE
class Core(unittest.TestCase):
    def test_same_prefix_first_divergence(self):
        a={'prefix_tokens':2,'input_ids':[1,2,3,4,5,6]}
        b={'prefix_tokens':2,'input_ids':[1,2,3,9,5,6]}
        self.assertEqual(first_divergence(a,b),(3,4,9))
        with self.assertRaisesRegex(ValueError,'prompt prefix'):first_divergence(a,{**b,'input_ids':[8,2,3,9,5,6]})
        with self.assertRaisesRegex(ValueError,'divergence'):first_divergence(a,a)
        with self.assertRaisesRegex(ValueError,'divergence'):first_divergence(a,{'prefix_tokens':2,'input_ids':[1,2,3]})
    def test_earliest_not_shared_suffix(self):
        a={'prefix_tokens':2,'input_ids':[1,2,3,4,6,8,9]}
        b={'prefix_tokens':2,'input_ids':[1,2,3,5,7,8,9]}
        self.assertEqual(first_divergence(a,b),(3,4,5))
class Torch(unittest.TestCase):
    def test_semantic_gradient_matches_reference(self):
        import torch
        import torch.nn.functional as F
        from torch import nn
        from types import SimpleNamespace
        import copy
        from trajectory_train import causal_loss,collate
        class Tiny(nn.Module):
            def __init__(self):super().__init__();self.emb=nn.Embedding(12,6);self.out=nn.Linear(6,12)
            def forward(self,input_ids,attention_mask,use_cache):return SimpleNamespace(logits=self.out(self.emb(input_ids)))
        def mk(step,ids):return {'step':step,'input_ids':ids,'labels':[IGNORE,IGNORE]+ids[2:],'attention_mask':[1]*len(ids),'prefix_tokens':2,'supervised_tokens':len(ids)-2,'sequence_tokens':len(ids)}
        r=mk(1,[1,2,3,4]);w=mk(2,[1,2,5,6,7,8]);pairs=[{'axis':'decision','position':3,'chosen_token':6,'rejected_token':9},{'axis':'receipt','position':4,'chosen_token':7,'rejected_token':10}]
        torch.manual_seed(7);m=Tiny();ref=copy.deepcopy(m)
        _,_,margin,_=score_write(m,w,pairs,0,False)
        raw=m(torch.tensor([w['input_ids']]),None,False).logits
        self.assertTrue(torch.allclose(margin['decision'],raw[0,2,6]-raw[0,2,9]))
        self.assertTrue(torch.allclose(margin['receipt'],raw[0,3,7]-raw[0,3,10]))
        opt=torch.optim.SGD(m.parameters(),lr=.01);other=torch.optim.SGD(ref.parameters(),lr=.01)
        s=semantic_step(m,[r],[(w,pairs)],opt,0,max_grad_norm=100,tail=False)
        a,n,_,_=causal_loss(ref,collate([r],0,'cpu'));(a/(4*n)).backward()
        ce,n,_,_=causal_loss(ref,collate([w],0,'cpu'));raw=ref(torch.tensor([w['input_ids']]),None,False).logits
        l=ce/(4*n)+F.softplus(-(raw[0,2,6]-raw[0,2,9]))/4+F.softplus(-(raw[0,3,7]-raw[0,3,10]))/4
        l.backward();other.step()
        for a,b in zip(m.parameters(),ref.parameters()):torch.testing.assert_close(a,b,rtol=1e-5,atol=1e-6)
        self.assertEqual(s['optimizer_updates'],1);self.assertEqual(s['axis']['decision']['pairs'],1)
if __name__=='__main__':
    if '--torch' in sys.argv:sys.argv.remove('--torch')
    else:Torch=unittest.skip('explicit --torch required')(Torch)
    unittest.main()
