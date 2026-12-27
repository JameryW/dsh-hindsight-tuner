"""Offline V11 manifest binding tests. Synthetic data-loader results; no model."""
import copy
import hashlib
import json
import pathlib
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'eval'))
from trajectory_factorial import ARMS,make_factorial_plan
from trajectory_factorial_policy import validate_factorial
from trajectory_train import file_hash
fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('trajectory-factorial.py')))['fixture']

class Binding(unittest.TestCase):
    def test_pins_controls_and_adapter_bytes(self):
        rows=fixture(); train=[f't{i}' for i in range(12)]; held=[f'h{i}' for i in range(6)]
        for i,r in enumerate(rows):r.update(taskId=train[i],verifierId='fixture-revenue-v2' if r['source']=='observed' else 'fixture-revenue-matched-replay-v9',input_ids=[i,4],prefix_tokens=1)
        erows=[dict(taskId=h,stateHash=f'h{i}',source='observed',verifierId='fixture-revenue-v2',input_ids=[i+100,4],prefix_tokens=1) for i,h in enumerate(held)]
        meta={'profile':'x','assets_sha256':{'x':'y'},'template_sha256':'t','eos_id':99}
        data={'rows':rows,'data_sha256':'1'*64,'manifest_sha256':'2'*64,'manifest':{'tokenizer':meta,'source':{'purpose':'evaluation-only','campaignComparisonReady':False,'sourceJournalHash':'a'*64,'replayOnlySessionsHash':'b'*64,'sourceCounts':{'observed':3,'replayed':6},'campaignHash':'c'*64}}}
        evaluation={'rows':erows,'data_sha256':'3'*64,'manifest_sha256':'4'*64,'manifest':{'tokenizer':meta,'source':{'purpose':'evaluation-only','campaignComparisonReady':False,'examplesHash':'e'*64,'campaignHash':'c'*64}}}
        proof={'schema':'dsh-hindsight-tuner/factorial-split@1','campaignHash':'c'*64,'holdoutExamplesHash':'e'*64,'campaignFileSha':'d'*64,'trainTaskIds':train,'heldoutTaskIds':held,'holdoutUniqueDecisions':6,'holdoutEpisodes':6}
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            def put(name,obj):
                p=root/name;p.write_text(json.dumps(obj));return file_hash(p)
            ps=put('proof.json',proof)
            settings={'supervised_per_update':4000,'replay_per_mixed_update':1024,'updates':2,'seed':42,'dtype':'bfloat16','rank':4,'alpha':8}
            plans=make_factorial_plan(rows,4000,1024,2)
            ph=put('plan.json',{'schema':'dsh-hindsight-tuner/factorial-plan@1','source_data_sha256':data['data_sha256'],'source_manifest_sha256':data['manifest_sha256'],'holdout_data_sha256':evaluation['data_sha256'],'holdout_manifest_sha256':evaluation['manifest_sha256'],'split_proof_sha256':ps,'campaignHash':proof['campaignHash'],'sourceJournalHash':'a'*64,'settings':settings,'schedules':plans})
            result={'schema':'dsh-hindsight-tuner/factorial-experiment@1','plan_sha256':ph,'source_data_sha256':data['data_sha256'],'holdout_data_sha256':evaluation['data_sha256'],'updates_per_arm':2,'logical_supervised_per_update':4000,'replay_supervised_per_mixed_update':1024,'model':{'initial_state_sha256':'i','frozen_state_sha256':'f','dtype':'bfloat16','rank':4,'alpha':8},'arms':{}}
            for a in ARMS:
                (root/a).mkdir();cp=root/a/'adapter.safetensors';cp.write_bytes(a.encode())
                p=plans[a];step={'logical_supervised_tokens':4000,'logical_sequence_tokens':p['per_update_logical_sequence_tokens'],'physical_sequence_tokens':p['per_update_physical_sequence_tokens'],'unique_forwards':p['per_update_unique_forwards']}
                rec={'initial_state_sha256':'i','final_state_sha256':a,'frozen_state_sha256':'f','adapter_sha256':file_hash(cp),'by_update':[step,step]}
                result['arms'][a]=rec;put(a+'-result.json',rec)
            pin=put('experiment-result.json',result)
            def read(path,purpose):
                self.assertEqual(purpose,'evaluation-only')
                return data if path=='source' else evaluation
            with patch('trajectory_factorial_policy.read_dataset',side_effect=read):
                verify=lambda h:validate_factorial(root,'source','heldout',root/'proof.json',h)
                self.assertEqual(verify(pin)[1],result)
                with self.assertRaisesRegex(ValueError,'result pin'):verify('0'*64)
                bad=copy.deepcopy(result);bad['arms'][ARMS[1]]['final_state_sha256']=bad['arms'][ARMS[0]]['final_state_sha256']
                with self.assertRaisesRegex(ValueError,'distinct checkpoint'):verify(put('experiment-result.json',bad))
                pin=put('experiment-result.json',result)
                (root/ARMS[-1]/'adapter.safetensors').write_bytes(b'tampered')
                with self.assertRaisesRegex(ValueError,'checkpoint record/file mismatch'):verify(pin)
                (root/ARMS[-1]/'adapter.safetensors').write_bytes(ARMS[-1].encode())
                data['data_sha256']='0'*64
                with self.assertRaisesRegex(ValueError,'dataset pin mismatch'):verify(pin)

if __name__=='__main__':unittest.main()
