"""Macro-class loss accounting and optional tiny actual-gradient reference."""
import sys,pathlib,unittest
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
from trajectory_balanced import weights_for,balanced_step
from trajectory_tokenize import IGNORE
def row(c,ids,step=2):
    return {'decision_class':c,'step':step,'input_ids':ids,'labels':[IGNORE,IGNORE]+ids[2:],'attention_mask':[1]*len(ids),'prefix_tokens':2,'supervised_tokens':len(ids)-2,'sequence_tokens':len(ids)}
def pairs(axes):
    return [{'axis':a,'position':2+i,'chosen_token':5+i,'rejected_token':10+i} for i,a in enumerate(axes)]
def fixture():
    return [(row('reuse',[1,2,5,6,7]),pairs(['decision','receipt'])),(row('recompute',[2,3,5,6,7,8]),pairs(['decision','receipt','numeric'])),(row('recompute',[3,4,5,6,7,8]),pairs(['decision','receipt'])),(row('defer',[4,5,5,6]),pairs(['decision']))]
class Core(unittest.TestCase):
    def test_explicit_macro_denominators(self):
        c,t,a=weights_for(fixture());self.assertEqual(dict(c),{'reuse':1,'recompute':2,'defer':1});self.assertEqual(t,{'reuse':3,'recompute':8,'defer':2});self.assertEqual(dict(a['receipt']),{'reuse':1,'recompute':2});self.assertEqual(dict(a['numeric']),{'recompute':1})
        with self.assertRaisesRegex(ValueError,'all decision classes'):weights_for(fixture()[:-1])
        bad=fixture();bad[1]=(bad[1][0],pairs(['decision','receipt']))
        with self.assertRaisesRegex(ValueError,'missing contrast class'):weights_for(bad)
    def test_duplicate_axis_rejected(self):
        bad=fixture();bad[0][1].append(bad[0][1][0])
        with self.assertRaisesRegex(ValueError,'axis multiplicity'):weights_for(bad)
class Torch(unittest.TestCase):
    def test_macro_gradient_matches_reference(self):
        import torch
        import torch.nn.functional as F
        from torch import nn
        from types import SimpleNamespace
        import copy
        from trajectory_train import causal_loss,collate
        class Tiny(nn.Module):
            def __init__(self):super().__init__();self.emb=nn.Embedding(15,6);self.out=nn.Linear(6,15)
            def forward(self,input_ids,attention_mask,use_cache):return SimpleNamespace(logits=self.out(self.emb(input_ids)))
        torch.manual_seed(7);m=Tiny();ref=copy.deepcopy(m);reads=[row('none',[1,2,3,4],1)];writes=fixture()
        opt=torch.optim.SGD(m.parameters(),lr=.01);other=torch.optim.SGD(ref.parameters(),lr=.01);r=balanced_step(m,reads,writes,opt,0,tail=False,max_grad_norm=100.)
        self.assertEqual(r['class_counts'],{'reuse':1,'recompute':2,'defer':1});self.assertEqual(r['optimizer_updates'],1)
        ce,n,_,_=causal_loss(ref,collate(reads,0,'cpu'));(ce/(5*n)).backward()
        # Independently specified per-class denominators, no call to production weights_for.
        den={'reuse':3,'recompute':8,'defer':2};dec={'reuse':1,'recompute':2,'defer':1};receipt={'reuse':1,'recompute':2}
        for w,ps in writes:
            c=w['decision_class'];ce,n,_,_=causal_loss(ref,collate([w],0,'cpu'));raw=ref(torch.tensor([w['input_ids']]),None,False).logits;loss=ce/(15*den[c])
            for q in ps:
                k=q['position']-1;v=F.softplus(-(raw[0,k,q['chosen_token']]-raw[0,k,q['rejected_token']]))
                loss+=v/({'decision':15*dec[c],'receipt':10*receipt.get(c,1),'numeric':5}[q['axis']])
            loss.backward()
        other.step()
        for a,b in zip(m.parameters(),ref.parameters()):torch.testing.assert_close(a,b,rtol=1e-5,atol=1e-6)
if __name__=='__main__':
    if '--torch' in sys.argv:sys.argv.remove('--torch')
    else:Torch=unittest.skip('explicit --torch required')(Torch)
    unittest.main()
