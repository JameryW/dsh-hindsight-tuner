"""Offline phase balance contract and optional real tiny-gradient check."""
import pathlib,sys,unittest,tempfile,json
from unittest.mock import patch
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
from trajectory_curriculum import curriculum_data,grouped,balanced_step
from trajectory_train import file_hash
from trajectory_tokenize import IGNORE
class Core(unittest.TestCase):
    def test_groups(self):
        r=[{'step':1},{'step':1},{'step':2}]
        self.assertEqual([len(v) for v in grouped(r).values()],[2,1])
        for invalid in ([{'step':1}],[{'step':3}],[{'step':1},{'step':2},{'step':3}]):
            with self.assertRaises(ValueError):grouped(invalid)
    def test_proof_and_overlap(self):
        ids=[f't{i}' for i in range(12)];held=[f'h{i}' for i in range(12)]
        rows=[dict(step=1,taskId=ids[i],stateHash=f'r{i}',actionHash=f'ra{i}',input_ids=[i+10,99],prefix_tokens=1,source='observed',verifierId='fixture-revenue-v2') for i in range(4)]+[dict(step=2,taskId=t,stateHash=f'w{i}',actionHash=f'wa{i}',input_ids=[i+40,99],prefix_tokens=1,source='observed',verifierId='fixture-revenue-v2') for i,t in enumerate(ids)]
        proof={'schema':'dsh-hindsight-tuner/curriculum-proof@1','planHash':'a'*64,'examplesHash':'b'*64,'trainTaskIds':ids,'heldoutTaskIds':held,'verifiedOracleEpisodes':12,'uniqueReads':4,'uniqueWrites':12}
        meta={'profile':'x','assets_sha256':{'x':'y'},'template_sha256':'t','eos_id':99}
        data={'rows':rows,'manifest':{'tokenizer':meta,'source':{'purpose':'evaluation-only','campaignComparisonReady':False,'campaignHash':proof['planHash'],'examplesHash':proof['examplesHash']}}}
        old={'rows':[dict(taskId='old',stateHash='old',input_ids=[1,99],prefix_tokens=1)],'manifest':{'tokenizer':meta}}
        with tempfile.TemporaryDirectory() as d:
            p=pathlib.Path(d)/'proof';p.write_text(json.dumps(proof));sha=file_hash(p)
            with patch('trajectory_curriculum.read_dataset',return_value=data):
                self.assertEqual(curriculum_data('new',p,sha,old)[0],data)
                with self.assertRaisesRegex(ValueError,'proof pin'):curriculum_data('new',p,'0'*64,old)
                old['rows'][0]['input_ids']=[10,99]
                with self.assertRaisesRegex(ValueError,'rendered prefix overlap'):curriculum_data('new',p,sha,old)
                old['rows'][0]['input_ids']=[1,99];rows[0]['taskId']=held[0]
                with self.assertRaisesRegex(ValueError,'provenance'):curriculum_data('new',p,sha,old)
class Torch(unittest.TestCase):
    def test_balanced_group_gradient(self):
        import torch
        from torch import nn
        from types import SimpleNamespace
        import copy
        class Tiny(nn.Module):
            def __init__(self):super().__init__();self.emb=nn.Embedding(12,4);self.out=nn.Linear(4,12)
            def forward(self,input_ids,attention_mask,use_cache):return SimpleNamespace(logits=self.out(self.emb(input_ids)))
        def row(step,ids):return {'step':step,'input_ids':ids,'labels':[IGNORE]+ids[1:],'attention_mask':[1]*len(ids),'supervised_tokens':len(ids)-1,'sequence_tokens':len(ids)}
        torch.manual_seed(7);m=Tiny();ref=copy.deepcopy(m)
        rows=[row(1,[1,2]),row(2,[3,4,5,6]),row(2,[5,6,7])]
        opt=torch.optim.SGD(m.parameters(),lr=.03);other=torch.optim.SGD(ref.parameters(),lr=.03)
        r=balanced_step(m,rows,opt,0,tail_logits=False,max_grad_norm=100.)
        self.assertEqual(r['groups']['read']['supervised_tokens'],1);self.assertEqual(r['groups']['write']['supervised_tokens'],5);self.assertEqual(r['optimizer_updates'],1)
        from trajectory_train import collate,causal_loss
        for g in grouped(rows).values():
            n=sum(x['supervised_tokens'] for x in g)
            for x in g:loss,*_=causal_loss(ref,collate([x],0,'cpu'));(loss/(2*n)).backward()
        other.step()
        for a,b in zip(m.parameters(),ref.parameters()):torch.testing.assert_close(a,b,rtol=1e-5,atol=1e-6)
if __name__=='__main__':
    if '--torch' in sys.argv:sys.argv.remove('--torch')
    else:Torch=unittest.skip('explicit --torch required')(Torch)
    unittest.main()
