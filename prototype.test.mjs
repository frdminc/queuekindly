import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const here=dirname(fileURLToPath(import.meta.url));
const cwd=here;
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'queuekindly-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const state=join(dir,'state.json');
  let serial=0;
  const get=()=>JSON.parse(readFileSync(state,'utf8'));
  const input=(name,{uid='synthetic-recipient',session='synthetic-session',show=false,note,rid,arguments:args,components}={})=>{
    const requestId=rid??'synthetic-'+(++serial);
    const request=name==='LaunchRequest'||name==='SessionEndedRequest'?{type:name,requestId}:args?{type:'Alexa.Presentation.APL.UserEvent',requestId,arguments:args,components}:{type:'IntentRequest',requestId,intent:{name,slots:note===undefined?{}:{note:{value:note}}}};
    return {version:'1.0',context:{System:{user:{userId:uid},device:{supportedInterfaces:show?{'Alexa.Presentation.APL':{}}:{}}}},session:{sessionId:session,user:{userId:uid}},request};
  };
  const invoke=e=>JSON.parse(execFileSync(process.execPath,['prototype.mjs',state],{cwd,input:JSON.stringify(e),encoding:'utf8'}));
  const call=(name,opts)=>invoke(input(name,opts));
  const seed=()=>execFileSync(process.execPath,['prototype.mjs',state,'--seed'],{cwd});
  return {get,input,invoke,call,seed};
}
const speech=r=>r.response.outputSpeech?.ssml??'';
test('FIFO offers, next, repeat, explicit acknowledgement and no replay deletion',t=>{
  const f=fixture(t);f.seed();
  assert.match(speech(f.call('ListenIntent')),/dinner at six/);
  assert.equal(f.get().messages.filter(x=>!x.acknowledgedAt).length,2);
  f.call('AMAZON.StopIntent');assert.match(speech(f.call('ListenIntent',{session:'synthetic-reopen'})),/dinner at six/);
  assert.match(speech(f.call('AgainIntent')),/dinner at six/);
  assert.match(speech(f.call('NextMessageIntent')),/please call/);
  f.call('MarkHeardIntent');assert.equal(f.get().indicators['synthetic-recipient'],'yellow');
  assert.match(speech(f.call('ListenIntent')),/dinner at six/);
  f.call('MarkHeardIntent');assert.equal(f.get().indicators['synthetic-recipient'],'off');
  assert.equal(f.get().messages.length,2);
  assert.deepEqual(f.get().triggerJournal.map(x=>x.state),['urgent','yellow','off']);
});
test('voice draft read-back exact, confirm once; identical and different retries harmless',t=>{
  const f=fixture(t);f.call('ComposeIntent');
  assert.match(speech(f.call('DictateIntent',{note:'Synthetic <test> & music.'})),/&lt;test&gt; &amp; music/);
  assert.equal(f.get().messages.length,0);
  const send=f.input('DeliverIntent',{rid:'synthetic-send'});
  assert.match(speech(f.invoke(send)),/Sent/);
  assert.match(speech(f.invoke(send)),/Sent/);
  assert.match(speech(f.call('DeliverIntent')),/No draft/);
  assert.equal(f.get().messages.length,1);
  assert.equal(f.get().messages[0].text,'Synthetic <test> & music.');
  assert.equal(f.get().messages[0].to,'synthetic-sender');
  assert.equal(f.get().triggerJournal.length,1);
});
test('unrecognized background, Stop, session change, and Cancel cannot send',t=>{
  const f=fixture(t);f.call('DictateIntent',{note:'Synthetic test'});
  f.call('AMAZON.FallbackIntent');f.call('AMAZON.StopIntent');
  assert.match(speech(f.call('DeliverIntent')),/Review draft/);
  assert.match(speech(f.call('DeliverIntent',{session:'different'})),/Review draft/);
  assert.equal(f.get().messages.length,0);
  f.call('ReviewDraftIntent',{session:'new'});
  f.call('AMAZON.CancelIntent',{session:'new'});
  assert.match(speech(f.call('DeliverIntent',{session:'new'})),/No draft/);
  assert.equal(f.get().messages.length,0);
});
test('touch Review collects EditText component and is silent; stale tap, voice and cross-user fail',t=>{
  const f=fixture(t);const mk=(args,components)=>({show:true,arguments:args,components});
  const compose=f.call(null,mk(['compose','synthetic-recipient']));
  assert.match(JSON.stringify(compose),/"type":"EditText"/);
  assert.match(JSON.stringify(compose),/"components":\["draftText"\]/);
  const review=f.call(null,mk(['review','synthetic-recipient'],{draftText:'Synthetic typed note'}));
  assert.equal(review.response.outputSpeech,undefined);
  assert.equal(review.response.shouldEndSession,undefined);
  const old={...f.get().drafts['synthetic-recipient']};
  assert.match(speech(f.call('DeliverIntent')),/Review draft/);
  f.call(null,mk(['review','synthetic-recipient'],{draftText:'Synthetic corrected note'}));
  assert.match(speech(f.call(null,mk(['deliver','synthetic-recipient',old.id,old.revision,old.nonce]))),/Review draft/);
  assert.equal(f.get().messages.length,0);
  const d=f.get().drafts['synthetic-recipient'];
  f.call(null,{...mk(['deliver','synthetic-recipient',d.id,d.revision,d.nonce]),uid:'synthetic-sender'});
  assert.equal(f.get().messages.length,0);
  assert.match(speech(f.call(null,mk(['deliver','synthetic-recipient',d.id,d.revision,d.nonce]))),/Sent/);
  assert.equal(f.get().messages[0].text,'Synthetic corrected note');
});
test('touch reading does not speak or acknowledge; stale message acknowledgement rejected',t=>{
  const f=fixture(t);f.seed();
  const call=args=>f.call(null,{show:true,arguments:args});
  const r=call(['read','synthetic-recipient']);
  assert.equal(r.response.outputSpeech,undefined);
  assert.equal(f.get().messages[0].offeredAt,null);
  call(['next','synthetic-recipient','synthetic-note-1']);
  call(['ack','synthetic-recipient','synthetic-note-1']);
  assert.equal(f.get().messages[1].acknowledgedAt,null);
  call(['ack','synthetic-recipient','synthetic-note-2']);
  assert.equal(f.get().indicators['synthetic-recipient'],'yellow');
});
test('real IDs rejected before creating state and invalid text cannot be delivered',t=>{
  const f=fixture(t);
  assert.throws(()=>f.call('LaunchRequest',{uid:'real-user'}));
  f.call('DictateIntent',{note:'x'.repeat(501)});
  assert.equal(f.get().messages.length,0);
  assert.match(speech(f.call('DeliverIntent')),/No draft/);
});
test('expired confirmation cannot commit and re-review creates a new window',async t=>{
  // Explicit simulated clock only for this boundary; every preceding test uses CLI.
  const {run}=await import('./prototype.mjs');
  const dir=mkdtempSync(join(tmpdir(),'queuekindly-clock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.json');
  const f=fixture(t);
  run(file,f.input('DictateIntent',{note:'Synthetic test'}),1000);
  assert.match(speech(run(file,f.input('DeliverIntent'),32000)),/Review draft/);
  assert.equal(JSON.parse(readFileSync(file)).messages.length,0);
  run(file,f.input('ReviewDraftIntent'),32001);
  assert.match(speech(run(file,f.input('DeliverIntent'),32002)),/Sent/);
});
