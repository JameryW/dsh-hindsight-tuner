"""Offline identity checks; opt-in real Torch adapter tests via --torch."""
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'eval'))
from trajectory_lora import source_identity,attach_adapters,adapter_names,subset_digest,save_adapter,load_adapter_model,load_base,TARGETS
from trajectory_train import parameter_digest,seed_all

class TestCore(unittest.TestCase):
    def test_base_file_identity(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d);(p/'config.json').write_text('{}');self.assertRaises(ValueError,source_identity,p)
            (p/'model.safetensors').write_bytes(b'first');a=source_identity(p);self.assertEqual(len(a['weights_sha256']['model.safetensors']),64)
            (p/'model.safetensors').write_bytes(b'second');self.assertNotEqual(a,source_identity(p))
    def test_config_identity(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d);(p/'model.safetensors').write_bytes(b'test');(p/'config.json').write_text('{}');a=source_identity(p);(p/'config.json').write_text('{"a":1}');self.assertNotEqual(a,source_identity(p))

@unittest.skipUnless('--torch' in sys.argv,'explicit --torch required')
class TestTorch(unittest.TestCase):
    def test_zero_start_freeze_update_and_safe_reload(self):
        import torch
        from transformers import Qwen2Config,Qwen2ForCausalLM
        seed_all(17,2);base=Qwen2ForCausalLM(Qwen2Config(vocab_size=64,hidden_size=16,intermediate_size=32,num_hidden_layers=2,num_attention_heads=2,num_key_value_heads=1,max_position_embeddings=64,tie_word_embeddings=True)).eval()
        ids=torch.tensor([[1,2,3,4]])
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);base.save_pretrained(str(root/'base'),safe_serialization=True)
            with torch.no_grad():before=base(ids).logits
            seed_all(42,2);model=attach_adapters(base,2,4.).eval();names=adapter_names(model)
            self.assertEqual(len(names),8);self.assertEqual(names,{k for k,p in model.named_parameters() if p.requires_grad})
            with torch.no_grad():self.assertTrue(torch.equal(before,model(ids).logits))
            frozen=subset_digest(model,False);initial=parameter_digest(model);ad0=subset_digest(model,True)
            opt=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=.01);loss=model(ids,labels=ids).loss;loss.backward();opt.step()
            self.assertEqual(frozen,subset_digest(model,False));self.assertNotEqual(ad0,subset_digest(model,True));self.assertNotEqual(initial,parameter_digest(model))
            save_adapter(model,root/'adapter');identity={'kind':'local-lora-qwen2','base_files':source_identity(root/'base'),'dtype':'float32','rank':2,'alpha':4.,'targets':list(TARGETS),'frozen_state_sha256':frozen}
            reloaded=load_adapter_model(root/'base',root/'adapter',identity,42).eval();self.assertEqual(parameter_digest(model),parameter_digest(reloaded))
            with torch.no_grad():self.assertTrue(torch.equal(model(ids).logits,reloaded(ids).logits))
            identity['base_files']['config_sha256']='0'*64;self.assertRaisesRegex(ValueError,'base model identity',load_adapter_model,root/'base',root/'adapter',identity,42)
    def test_bfloat16_base_float32_adapters(self):
        import torch
        from transformers import Qwen2Config,Qwen2ForCausalLM
        seed_all(13,2);m=Qwen2ForCausalLM(Qwen2Config(vocab_size=64,hidden_size=16,intermediate_size=32,num_hidden_layers=1,num_attention_heads=2,num_key_value_heads=1)).to(torch.bfloat16).eval();ids=torch.tensor([[1,2,3,4]])
        with torch.no_grad():before=m(ids).logits
        attach_adapters(m,2,4.)
        with torch.no_grad():self.assertTrue(torch.equal(before,m(ids).logits))
        self.assertTrue(all(p.dtype==(torch.float32 if p.requires_grad else torch.bfloat16) for p in m.parameters()))
        m(ids,labels=ids).loss.backward();self.assertTrue(all(p.grad is not None and bool(torch.isfinite(p.grad).all()) for p in m.parameters() if p.requires_grad))
    def test_wrong_rank_rejected(self):
        from transformers import Qwen2Config,Qwen2ForCausalLM
        m=Qwen2ForCausalLM(Qwen2Config(vocab_size=64,hidden_size=16,intermediate_size=32,num_hidden_layers=1,num_attention_heads=2,num_key_value_heads=1));self.assertRaises(ValueError,attach_adapters,m,0,4.)

if __name__=='__main__':
    if '--torch' in sys.argv:sys.argv.remove('--torch')
    unittest.main(verbosity=2)
