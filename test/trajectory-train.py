"""Offline dataset/plan contract tests (stdlib only); --torch additionally runs
real CPU gradient checks. No pretrained model or downloads."""
import copy
import json
import math
import pathlib
import subprocess
import sys
import tempfile
import unittest
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
import trajectory_train as t
import trajectory_tokenize as m

META={'profile':m.PROFILE,'template_sha256':m.TEMPLATE_SHA,'assets_sha256':{'tokenizer.json':'test','tokenizer_config.json':'test'},'eos_id':17,'configured_vocab_size':32,'vocab_size':32}

def rows_for(prefix_delta=0,task='train'):
    def row(i,ids,p,u,c):return {'sessionId':f'eval-{task}-{i}','step':1,'taskId':task+str(i),'stateHash':task+'state'+str(i),'actionHash':'action','cohortKey':'fixture','stage':'early' if i==0 else 'late','receiptId':task+'receipt'+str(i),'verifierId':'test','snapshotId':'fixture-snapshot','input_ids':ids,'labels':[-100]*p+ids[p:],'attention_mask':[1]*len(ids),'prefix_tokens':p,'sequence_tokens':len(ids),'supervised_tokens':len(ids)-p,'uniform_draws':u,'cdup_draws':c}
    return [row(0,[1+prefix_delta,3,4,17],2,3,0),row(1,[2+prefix_delta,5,6,7,17],2,2,4)]


def write_dataset(directory,rows,purpose='training',meta=META):
    directory.mkdir(exist_ok=True)
    path=directory/'tokenized.jsonl';path.write_text(''.join(json.dumps(r)+'\n' for r in rows),encoding='utf-8')
    cmp={arm:m.arm_summary(rows,[r[arm+'_draws'] for r in rows]) for arm in ('uniform','cdup')};cmp.update(budget_kind='supervised',budget=cmp['uniform']['supervised_tokens'],equal_budget=True)
    manifest={'schema':t.SCHEMA,'source':{'purpose':purpose},'tokenizer':meta,'unique_decisions':len(rows),'max_length':32,'comparison':cmp,'files_sha256':{'tokenized.jsonl':m.file_hash(path)}}
    (directory/'token-manifest.json').write_text(json.dumps(manifest),encoding='utf-8')
    return manifest

class TestCore(unittest.TestCase):
    def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.tmp.name);self.rows=rows_for();write_dataset(self.root/'train',self.rows)
    def tearDown(self):self.tmp.cleanup()
    def test_dataset_matches_whole_arm_budget(self):
        data=t.read_dataset(self.root/'train','training');self.assertEqual(data['manifest']['comparison']['budget'],12)
        groups,plans=t.make_plan(data,3,2,11)
        for arm in ('uniform','cdup'):
            self.assertEqual(len(groups[arm]),3);self.assertTrue(all(groups[arm]));self.assertEqual(plans[arm]['supervised_tokens'],12);self.assertEqual(plans[arm]['updates'],3)
            self.assertEqual([sum(self.rows[i]['supervised_tokens'] for i in g) for g in groups[arm]],[s['supervised_tokens'] for s in plans[arm]['by_update']])
            for i,r in enumerate(self.rows):self.assertEqual(sum(g.count(i) for g in groups[arm]),r[arm+'_draws'])
        self.assertEqual((groups,plans),t.make_plan(data,3,2,11));self.assertNotEqual(plans['uniform']['sequence_tokens'],plans['cdup']['sequence_tokens'])
    def test_bad_hash_and_invalid_mask_with_rehashed_file(self):
        path=self.root/'train'/'tokenized.jsonl';path.write_text(path.read_text()+' ');self.assertRaisesRegex(ValueError,'file hash',t.read_dataset,self.root/'train','training')
        rows=copy.deepcopy(self.rows);rows[0]['labels'][0]=rows[0]['input_ids'][0];write_dataset(self.root/'train',rows);self.assertRaisesRegex(ValueError,'target mask',t.read_dataset,self.root/'train','training')
    def test_false_manifest_budget_is_rejected(self):
        p=self.root/'train'/'token-manifest.json';d=json.loads(p.read_text());d['comparison']['uniform']['draws']+=1;p.write_text(json.dumps(d));self.assertRaisesRegex(ValueError,'manifest arm totals',t.read_dataset,self.root/'train','training')
    def test_disjoint_holdout_and_hash_identity(self):
        tr=t.read_dataset(self.root/'train','training');write_dataset(self.root/'eval',rows_for(8,'holdout'),'evaluation-only');ev=t.read_dataset(self.root/'eval','evaluation-only');t.check_holdout(tr,ev)
        self.assertRaisesRegex(ValueError,'purpose',t.read_dataset,self.root/'eval','training')
        altered=copy.deepcopy(ev);altered['rows'][0]['taskId']=tr['rows'][0]['taskId'];self.assertRaisesRegex(ValueError,'taskId',t.check_holdout,tr,altered)
        altered=copy.deepcopy(ev);altered['rows'][0]['stateHash']=tr['rows'][0]['stateHash'];self.assertRaisesRegex(ValueError,'stateHash',t.check_holdout,tr,altered)
        altered=copy.deepcopy(ev);altered['rows'][0]['input_ids'][:2]=tr['rows'][0]['input_ids'][:2];self.assertRaisesRegex(ValueError,'prefix overlap',t.check_holdout,tr,altered)
        altered=copy.deepcopy(ev);altered['manifest']['tokenizer']['assets_sha256']['tokenizer.json']='other';self.assertRaisesRegex(ValueError,'tokenizer differs',t.check_holdout,tr,altered)
    def test_collection_readiness_cannot_be_promoted(self):
        p=self.root/'train'/'token-manifest.json';d=json.loads(p.read_text());d['source'].update(campaignHash='a'*64,campaignComparisonReady=False);p.write_text(json.dumps(d));self.assertRaisesRegex(ValueError,'not ready for training',t.read_dataset,self.root/'train','training')
        d['source']['purpose']='evaluation-only';p.write_text(json.dumps(d));self.assertEqual(t.read_dataset(self.root/'train','evaluation-only')['purpose'],'evaluation-only')
        d['source'].update(purpose='training',campaignComparisonReady=True);p.write_text(json.dumps(d));self.assertEqual(t.read_dataset(self.root/'train','training')['purpose'],'training')
        d['source']['campaignHash']='bad';p.write_text(json.dumps(d));self.assertRaisesRegex(ValueError,'campaign provenance',t.read_dataset,self.root/'train','training')
    def test_impossible_updates_and_identical_treatment(self):
        data=t.read_dataset(self.root/'train','training');self.assertRaisesRegex(ValueError,'exceed whole-decision',t.make_plan,data,5,1,42)
        for r in data['rows']:r['cdup_draws']=r['uniform_draws']
        self.assertRaisesRegex(ValueError,'identical draw',t.make_plan,data,3,1,42)
    def test_plan_only_cli_stdlib(self):
        out=self.root/'plan';p=subprocess.run([sys.executable,str(pathlib.Path(t.__file__)), '--input',str(self.root/'train'),'--out',str(out),'--updates','3','--plan-only'],capture_output=True,text=True);self.assertEqual(p.returncode,0,p.stderr)
        s=json.loads((out/'training-manifest.json').read_text());self.assertNotIn('training',s);self.assertEqual(s['plans']['uniform']['supervised_tokens'],12);self.assertEqual(s['plans']['cdup']['updates'],3)


class TestTorch(unittest.TestCase):
    def test_qwen2_real_model_full_tail_and_accumulation(self):
        import torch
        from transformers import Qwen2Config,Qwen2ForCausalLM
        t.seed_all(9,2);cfg=Qwen2Config(vocab_size=32,hidden_size=16,intermediate_size=32,num_hidden_layers=1,num_attention_heads=2,num_key_value_heads=1,max_position_embeddings=32,tie_word_embeddings=True,attention_dropout=0.,eos_token_id=17,pad_token_id=17)
        a=Qwen2ForCausalLM(cfg);b=copy.deepcopy(a);c=copy.deepcopy(a);rows=rows_for();group=t.collate(rows,17,'cpu');den=group[-1]
        la,na,_,_=t.causal_loss(a,group,False);(la/den).backward();lb,nb,_,_=t.causal_loss(b,group,True);(lb/den).backward()
        self.assertEqual(na,nb);self.assertTrue(torch.allclose(la,lb,atol=1e-5))
        for r in rows:
            lc,_,_,_=t.causal_loss(c,t.collate([r],17,'cpu'),True);(lc/den).backward()
        for p,q,z in zip(a.parameters(),b.parameters(),c.parameters()):self.assertTrue(torch.allclose(p.grad,q.grad,atol=2e-5,rtol=1e-4));self.assertTrue(torch.allclose(p.grad,z.grad,atol=2e-5,rtol=1e-4))

    def test_masked_gradients_and_tail_logits_equivalence(self):
        import torch
        from types import SimpleNamespace
        class Local(torch.nn.Module):
            def __init__(self):super().__init__();self.emb=torch.nn.Embedding(32,8);self.head=torch.nn.Linear(8,32)
            def forward(self,input_ids,attention_mask,use_cache=False,logits_to_keep=0):
                hidden=self.emb(input_ids);return SimpleNamespace(logits=self.head(hidden[:,-logits_to_keep:] if logits_to_keep else hidden))
        t.seed_all(7,2);a=Local();b=copy.deepcopy(a);c=copy.deepcopy(a);rows=rows_for();group=t.collate(rows,17,'cpu');den=group[-1]
        la,na,_,_=t.causal_loss(a,group,False);(la/den).backward()
        lb,nb,_,_=t.causal_loss(b,group,True);(lb/den).backward();self.assertEqual(na,nb);self.assertTrue(torch.allclose(la,lb,atol=1e-6))
        for r in rows:
            lc,_,_,_=t.causal_loss(c,t.collate([r],17,'cpu'),True);(lc/den).backward()
        for p,q,z in zip(a.parameters(),b.parameters(),c.parameters()):self.assertTrue(torch.allclose(p.grad,q.grad,atol=1e-6));self.assertTrue(torch.allclose(p.grad,z.grad,atol=1e-6))
        self.assertEqual(den,5);self.assertEqual(int(group[2].sum()),9);self.assertEqual(group[0].numel(),10)
        # A per-microbatch mean would overweight the two-token sample; prove the
        # loss actually used by the trainer is the global shifted token mean.
        self.assertTrue(math.isfinite(la.item()/den))

if __name__=='__main__':
    optional='--torch' in sys.argv
    suite=unittest.TestSuite();suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(TestCore))
    if optional:suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(TestTorch))
    result=unittest.TextTestRunner(verbosity=2).run(suite);sys.exit(0 if result.wasSuccessful() else 1)
