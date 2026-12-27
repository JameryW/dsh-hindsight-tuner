"""Offline parser and action safety tests: no network or model weights."""
import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'eval'))
from trajectory_policy import decode_action,render_prefix

class PolicyTests(unittest.TestCase):
    def test_read_and_write(self):
        for value,name in [('{"name":"read_file","arguments":{"path":"registry.json"}}','read_file'),('{"name":"write_file","arguments":{"path":"result.json","content":"{}"}}','write_file')]:
            r=decode_action('<tool_call>\n'+value+'\n</tool_call>',True,'id');self.assertEqual(r['tool_calls'][0]['function']['name'],name);self.assertEqual(r['tool_calls'][0]['id'],'id')
    def test_no_repair_or_unsafe_execution(self):
        for text in ['<tool_call>{"name":"run_command","arguments":{"command":"ls"}}</tool_call>','<tool_call>{"name":"read_file","arguments":{"path":"../secret"}}</tool_call>','<tool_call>{"name":"write_file","arguments":{"path":"registry.json","content":"x"}}</tool_call>','<tool_call>{"name":"read_file","arguments":{"path":"registry.json","extra":1}}</tool_call>','<tool_call>{"name":"read_file","name":"write_file","arguments":{}}</tool_call>','<tool_call>{}</tool_call><tool_call>{}</tool_call>','text <tool_call>{}</tool_call>','<|im_start|>system','<tool_call>']:
            with self.subTest(text=text):self.assertEqual(decode_action(text,True,'id')['content'],'[invalid generation]')
    def test_dot_alias_only(self):
        for name,path in [('read_file','registry.json'),('write_file','result.json')]:
            import json
            args={'path':'./'+path}
            if name=='write_file':args['content']='{}'
            text='<tool_call>'+json.dumps({'name':name,'arguments':args})+'</tool_call>'
            r=decode_action(text,True,'id');self.assertEqual(json.loads(r['tool_calls'][0]['function']['arguments'])['path'],path)
        for path in ['././registry.json','foo/../registry.json','../registry.json','/registry.json','registry.json/']:
            import json
            text='<tool_call>'+json.dumps({'name':'read_file','arguments':{'path':path}})+'</tool_call>'
            self.assertEqual(decode_action(text,True,'id')['tool_calls'],[])
    def test_eos_required(self):
        self.assertEqual(decode_action('done',False,'id')['content'],'[invalid generation]');self.assertEqual(decode_action('done',True,'id')['content'],'done')
    def test_normalized_prefix(self):
        class Tokenizer:
            all_special_tokens=[]
            def apply_chat_template(self,msgs,**kwargs):
                assert kwargs['add_generation_prompt'] and not kwargs['tokenize'];assert msgs[-1]=={'role':'tool','content':'observed'};return 'rendered'
            def encode(self,s,**kwargs):assert s=='rendered' and not kwargs['add_special_tokens'];return [1,2]
        req={'model':'local','temperature':0,'tools':[{'type':'function','function':{'name':'read_file','parameters':{'type':'object'}}}],'messages':[{'role':'system','content':'sys'},{'role':'user','content':'prompt'},{'role':'assistant','content':None,'tool_calls':[{'id':'a','type':'function','function':{'name':'read_file','arguments':'{}'}}]},{'role':'tool','tool_call_id':'a','content':'observed'}]}
        self.assertEqual(render_prefix(Tokenizer(),req),[1,2]);req['messages'][-1]['tool_call_id']='wrong';self.assertRaises(ValueError,render_prefix,Tokenizer(),req)
if __name__=='__main__':unittest.main()
