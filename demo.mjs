import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const dir=mkdtempSync(join(tmpdir(),'queuekindly-demo-'));
const file=join(dir,'state.json');
let i=0;
const call=(name,note)=>{
  const e={version:'1.0',context:{System:{user:{userId:'synthetic-recipient'},device:{supportedInterfaces:{}}}},session:{sessionId:'synthetic-demo',user:{userId:'synthetic-recipient'}},request:{type:'IntentRequest',requestId:'synthetic-demo-'+(++i),intent:{name,slots:note?{note:{value:note}}:{}}}};
  const reply=JSON.parse(execFileSync(process.execPath,['prototype.mjs',file],{input:JSON.stringify(e),encoding:'utf8'}));
  console.log(name+': '+(reply.response.outputSpeech?.ssml??'(silent)'));
};
try {
  execFileSync(process.execPath,['prototype.mjs',file,'--seed']);
  call('ComposeIntent'); call('DictateIntent','Synthetic test: arrived safely.'); call('DeliverIntent');
  call('ListenIntent'); call('MarkHeardIntent'); call('ListenIntent'); call('MarkHeardIntent'); call('ListenIntent');
  const s=JSON.parse(readFileSync(file,'utf8'));console.log('Mock lamp transitions:',s.triggerJournal.map(t=>[t.recipient,t.state]));
} finally {rmSync(dir,{recursive:true,force:true});}
