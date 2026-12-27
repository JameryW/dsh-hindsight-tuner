"""Offline factorial planner tests; optional torch verifies compressed update."""
import copy
import pathlib
import sys
import unittest
from types import SimpleNamespace
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
import trajectory_factorial as f
from trajectory_train import collate,causal_loss
from trajectory_tokenize import IGNORE
def fixture():
    costs=[21,21,64,66,66,66,62,67,68]
    return [dict(stateHash=f's{i}',actionHash=f'a{i}',cohortKey='one',source='observed' if i<3 else 'replayed',stage='definition' if i<2 else 'calculation',supervised_tokens=c,sequence_tokens=c+600,sampleWeight=1 if i<2 else 8) for i,c in enumerate(costs)]
class Core(unittest.TestCase):
    def test_equal_per_update_quota_and_nonidentical_treatment(self):
        rows=fixture();p=f.make_factorial_plan(rows,4000,1024,2)
        self.assertEqual(set(p),set(f.ARMS))
        for a,s in p.items():
            self.assertEqual(s['per_update_supervised_tokens'],4000)
            self.assertEqual(s['updates'],2)
            self.assertEqual(sum(r['supervised_tokens']*n for r,n in zip(rows,s['counts'])),4000)
            self.assertEqual(sum(r['supervised_tokens']*n for r,n in zip(rows,s['counts']) if r['source']=='replayed'),1024 if a.startswith('mixed') else 0)
            self.assertEqual(s['per_update_unique_forwards'],9 if a.startswith('mixed') else 3)
            self.assertLess(s['per_update_physical_sequence_tokens'],s['per_update_logical_sequence_tokens'])
        self.assertEqual(p['mixed_uniform']['counts'][3:],p['mixed_cdup']['counts'][3:])
        for weighting in ('uniform','cdup'):
            a,b=p['observed_'+weighting],p['mixed_'+weighting]
            for stage in ('definition','calculation'):
                total=lambda arm:sum(n*r['supervised_tokens'] for n,r in zip(arm['counts'],rows) if r['stage']==stage)
                self.assertEqual(total(a),total(b))
        for pool in ('mixed','observed'):
            def calc(a):return sum(r['supervised_tokens']*n for r,n in zip(rows,p[a]['counts']) if r['stage']=='calculation')
            self.assertEqual(calc(pool+'_cdup')-calc(pool+'_uniform'),1344)
    def test_infeasible_or_no_actual_stage_change_rejected(self):
        rows=fixture()
        with self.assertRaises(ValueError):f.make_factorial_plan(rows,4000,1,2)
        with self.assertRaisesRegex(ValueError,'source replacement changes stage token budget'):f.make_factorial_plan(rows,4000,1000,2)
        with self.assertRaisesRegex(ValueError,'identical or non-increasing'):f.make_factorial_plan(rows,4000,1500,2)
    def test_duplicate_state_and_source_drift_rejected(self):
        rows=fixture();bad=rows+[copy.deepcopy(rows[0])]
        with self.assertRaisesRegex(ValueError,'duplicate state/action'):f.make_factorial_plan(bad,4000,1024,2)
        bad=copy.deepcopy(rows);bad[-1]['source']='teacher'
        with self.assertRaisesRegex(ValueError,'invalid mixed pool'):f.make_factorial_plan(bad,4000,1024,2)
        bad=copy.deepcopy(rows);bad[-1]['stage']='definition'
        with self.assertRaisesRegex(ValueError,'required observed stages'):f.make_factorial_plan(bad,4000,1024,2)
        bad=copy.deepcopy(rows);bad[-1]['sampleWeight']=7
        with self.assertRaisesRegex(ValueError,'common CDUP'):f.make_factorial_plan(bad,4000,1024,2)
    def test_resume_completed_accounting_rejects_incomplete_or_mismatched_arm(self):
        plan=f.make_factorial_plan(fixture(),4000,1024,2)['mixed_uniform']
        args=SimpleNamespace(updates=2,supervised_budget=4000)
        step=dict(logical_supervised_tokens=4000,logical_sequence_tokens=plan['per_update_logical_sequence_tokens'],physical_sequence_tokens=plan['per_update_physical_sequence_tokens'],unique_forwards=plan['per_update_unique_forwards'])
        record=dict(initial_state_sha256='i',frozen_state_sha256='f',final_state_sha256='end',by_update=[copy.deepcopy(step),copy.deepcopy(step)])
        f.verify_completed_accounting(record,plan,args,'i','f')
        for change in [lambda x:x['by_update'].pop(),lambda x:x['by_update'][0].update(logical_supervised_tokens=3999),lambda x:x.update(frozen_state_sha256='wrong')]:
            bad=copy.deepcopy(record);change(bad)
            with self.assertRaises(ValueError):f.verify_completed_accounting(bad,plan,args,'i','f')
    def test_split_and_provenance_gate(self):
        rows=fixture();meta={'profile':'x','assets_sha256':{'x':'y'},'template_sha256':'t','eos_id':99}
        train=[f't{i}' for i in range(12)];held=[f'h{i}' for i in range(6)]
        for i,r in enumerate(rows):r.update(taskId=train[i],verifierId='fixture-revenue-v2' if r['source']=='observed' else 'fixture-revenue-matched-replay-v9',input_ids=[i,4],prefix_tokens=1)
        e=[dict(taskId=h,stateHash=f'h{i}',source='observed',verifierId='fixture-revenue-v2',input_ids=[i+100,4],prefix_tokens=1) for i,h in enumerate(held)]
        data={'rows':rows,'manifest':{'tokenizer':meta,'source':{'purpose':'evaluation-only','campaignComparisonReady':False,'sourceJournalHash':'a'*64,'replayOnlySessionsHash':'b'*64,'sourceCounts':{'observed':3,'replayed':6},'campaignHash':'c'*64}}}
        evaldata={'rows':e,'manifest':{'tokenizer':meta,'source':{'purpose':'evaluation-only','campaignComparisonReady':False,'examplesHash':'e'*64,'campaignHash':'c'*64}}}
        proof={'schema':'dsh-hindsight-tuner/factorial-split@1','campaignHash':'c'*64,'holdoutExamplesHash':'e'*64,'campaignFileSha':'d'*64,'trainTaskIds':train,'heldoutTaskIds':held,'holdoutUniqueDecisions':6,'holdoutEpisodes':6}
        f.validate_inputs(data,evaldata,proof,'a'*64)
        for change in [lambda d,e,p:d['manifest']['source'].update(sourceCounts={'observed':9}),lambda d,e,p:d['manifest']['source'].update(purpose='training'),lambda d,e,p:e['rows'][0].update(taskId=train[0]),lambda d,e,p:e['rows'][0].update(input_ids=[0,4]),lambda d,e,p:p.update(campaignHash='bad')]:
            d,x,p=copy.deepcopy((data,evaldata,proof));change(d,x,p)
            with self.assertRaises(ValueError):f.validate_inputs(d,x,p,'a'*64)

class Torch(unittest.TestCase):
    def test_multiplicity_gradient_matches_expanded_reference(self):
        import torch
        from torch import nn
        class Tiny(nn.Module):
            def __init__(self):
                super().__init__();self.emb=nn.Embedding(11,5);self.out=nn.Linear(5,11)
            def forward(self,input_ids,attention_mask,use_cache):
                return SimpleNamespace(logits=self.out(self.emb(input_ids)))
        torch.manual_seed(7);m=Tiny();ref=copy.deepcopy(m)
        def row(ids,p):
            return {'input_ids':ids,'labels':[IGNORE]*p+ids[p:],'attention_mask':[1]*len(ids),'supervised_tokens':len(ids)-p,'sequence_tokens':len(ids)}
        rows=[row([1,2,3],1),row([4,5,6,7],2)];counts=[7,2];args=SimpleNamespace(device='cpu',tail_logits=False,max_grad_norm=1.)
        opt=torch.optim.AdamW(m.parameters(),lr=.01);other=torch.optim.AdamW(ref.parameters(),lr=.01)
        actual=f.weighted_step(m,rows,counts,opt,args,0)
        den=sum(n*r['supervised_tokens'] for n,r in zip(counts,rows));other.zero_grad()
        for r,n in zip(rows,counts):
            for _ in range(n):
                loss,c,_,_=causal_loss(ref,collate([r],0,'cpu'))
                (loss/den).backward()
        torch.nn.utils.clip_grad_norm_(ref.parameters(),1.);other.step()
        for a,b in zip(m.parameters(),ref.parameters()):torch.testing.assert_close(a,b,rtol=1e-5,atol=1e-6)
        self.assertEqual(actual['logical_supervised_tokens'],den)
        self.assertEqual(actual['physical_sequence_tokens'],7)
        self.assertEqual(actual['logical_sequence_tokens'],29)
        self.assertEqual(actual['unique_forwards'],2)
    def test_restore_completed_checkpoint_rechecks_model_and_heldout(self):
        import torch
        from torch import nn
        from tempfile import TemporaryDirectory
        from trajectory_train import parameter_digest
        from trajectory_lora import subset_digest,save_adapter
        class Tiny(nn.Module):
            def __init__(self):
                super().__init__();self.emb=nn.Embedding(11,5);self.head=nn.Linear(5,11)
                self.head.lora_A=nn.Parameter(torch.ones(2,5));self.head.lora_B=nn.Parameter(torch.zeros(11,2))
            def forward(self,input_ids,attention_mask,use_cache):
                x=self.emb(input_ids)
                return SimpleNamespace(logits=self.head(x)+(x@self.head.lora_A.T)@self.head.lora_B.T)
        torch.manual_seed(11);m=Tiny();initial=parameter_digest(m);frozen=subset_digest(m,False);target=copy.deepcopy(m)
        with torch.no_grad():target.head.lora_B.fill_(.01)
        args=SimpleNamespace(updates=1,supervised_budget=2,device='cpu',tail_logits=False)
        rows=[dict(stage='calculation',input_ids=[1,2,3],labels=[IGNORE,2,3],attention_mask=[1,1,1],supervised_tokens=2,sequence_tokens=3)]
        plan={'per_update_logical_sequence_tokens':3,'per_update_physical_sequence_tokens':3,'per_update_unique_forwards':1}
        step=dict(logical_supervised_tokens=2,logical_sequence_tokens=3,physical_sequence_tokens=3,unique_forwards=1)
        with TemporaryDirectory() as d:
            checkpoint=pathlib.Path(d)/'adapter';sha=save_adapter(target,checkpoint)
            record=dict(initial_state_sha256=initial,frozen_state_sha256=frozen,final_state_sha256=parameter_digest(target),adapter_sha256=sha,by_update=[step],heldout=f.evaluate_stages(target,rows,args,0))
            f.restore_completed(m,dict(m.named_parameters()),record,checkpoint,plan,args,initial,frozen,{'rows':rows},0)
            self.assertEqual(parameter_digest(m),record['final_state_sha256'])
            with self.assertRaisesRegex(ValueError,'adapter hash mismatch'):
                f.restore_completed(m,dict(m.named_parameters()),dict(record,adapter_sha256='bad'),checkpoint,plan,args,initial,frozen,{'rows':rows},0)
if __name__=='__main__':
    torch_enabled='--torch' in sys.argv
    if torch_enabled:sys.argv.remove('--torch')
    else:Torch=unittest.skip('explicit --torch required')(Torch)
    unittest.main(verbosity=2)
