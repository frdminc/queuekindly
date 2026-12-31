// @ts-check
// Local synthetic-only ASK-shaped prototype. Not a deployed skill endpoint.
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const people = Object.freeze({'synthetic-recipient':'Recipient','synthetic-sender':'Sender'});
const partner = id => id === 'synthetic-recipient' ? 'synthetic-sender' : 'synthetic-recipient';
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const fresh = () => ({version:1,messages:[],drafts:{},cursor:{},indicators:{'synthetic-recipient':'off','synthetic-sender':'off'},triggerJournal:[],receipts:{}});
function readState(file) {
  if (!fs.existsSync(file)) return fresh();
  const state = JSON.parse(fs.readFileSync(file,'utf8'));
  if (state.version !== 1) throw new Error('Unsupported state version');
  return state;
}
function writeState(file,state) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  try { fs.writeFileSync(tmp,JSON.stringify(state,null,2)+'\n',{mode:0o600,flag:'wx'}); fs.renameSync(tmp,file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
const inbox = (s,uid) => s.messages.filter(m=>m.to===uid && m.acknowledgedAt===null);
const indicator = (s,uid) => inbox(s,uid).some(m=>m.urgent) ? 'urgent' : inbox(s,uid).length ? 'yellow' : 'off';
function reconcile(s,now) {
  for(const uid of Object.keys(people)) {
    const desired=indicator(s,uid);
    if(s.indicators[uid]!==desired) {
      s.indicators[uid]=desired;
      s.triggerJournal.push({id:randomUUID(),recipient:uid,state:desired,at:now,delivery:'mock-only'});
    }
  }
}
function textValue(input) {
  if(typeof input!=='string'||!input.trim()||input.length>500||/[\x00-\x1f\x7f]/u.test(input)) return null;
  return input.trim();
}
function response(speech,opts={}) {
  const body={};
  if(speech) body.outputSpeech={type:'SSML',ssml:'<speak>'+esc(speech)+'</speak>'};
  if(opts.listen) body.shouldEndSession=false;
  else if(!opts.visual) body.shouldEndSession=true;
  if(opts.visual) body.directives=[opts.visual];
  return {version:'1.0',response:body};
}
const label=(text,size='30dp')=>({type:'Text',text:esc(text).replaceAll('$','&#36;'),fontSize:size,color:'#FFFFFF',textAlign:'center'});
const button=(title,args,components=[])=>({type:'TouchWrapper',accessibilityLabel:title,onPress:[{type:'SendEvent',arguments:args,components}],item:{type:'Frame',backgroundColor:'#244D70',borderRadius:'10dp',padding:'12dp',item:label(title)}});
function visual(uid,s,view='home',nonce=null) {
  let items=[label('QueueKindly','36dp')];
  let current=s.messages.find(m=>m.id===s.cursor[uid]&&m.to===uid);
  if(view==='compose') {
    const d=s.drafts[uid];
    items.push(label('Note to '+people[partner(uid)]));
    items.push({type:'EditText',id:'draftText',text:'${viewData.draftText}',hint:'Type a short note',maxLength:500,submitKeyType:'done',width:'100%',fontSize:'30dp'});
    // Review reads the component's current text. Return key never commits.
    items.push(button('Review',['review',uid],['draftText']));
    items.push(button('Cancel',['cancel',uid]));
  } else if(view==='review' && s.drafts[uid]) {
    const d=s.drafts[uid];
    items.push(label('To '+people[partner(uid)]),label(d.text));
    items.push(button('Deliver',['deliver',uid,d.id,d.revision,nonce]),button('Edit',['compose',uid]),button('Cancel',['cancel',uid]));
  } else if(view==='read' && current) {
    items.push(label('From '+people[current.from]),label(current.text));
    items.push(button('Mark heard',['ack',uid,current.id]),button('Next message',['next',uid,current.id]),button('Back',['home',uid]));
  } else {
    items.push(label(inbox(s,uid).length+' waiting','44dp'));
    items.push(button('Send a note',['compose',uid]),button('Read messages',['read',uid]));
  }
  return {type:'Alexa.Presentation.APL.RenderDocument',token:'queuekindly-'+view,document:{type:'APL',version:'1.6',theme:'dark',mainTemplate:{parameters:['viewData'],items:[{type:'Container',height:'100vh',width:'100vw',padding:'20dp',spacing:'12dp',items}]}},datasources:{viewData:{draftText:s.drafts[uid]?.text??''}}};
}
function supportsAPL(e){return !!e.context?.System?.device?.supportedInterfaces?.['Alexa.Presentation.APL'];}
function preview(s,uid,e,now,body,mode='voice') {
  const old=s.drafts[uid];
  const nonce=randomUUID();
  s.drafts[uid]={id:old?.id??randomUUID(),revision:(old?.revision??0)+1,text:body,mode,session:e.session?.sessionId??null,nonce,confirmedUntil:now+30_000};
  return response('To '+people[partner(uid)]+': '+body+'. Deliver or cancel.',{listen:true,visual:supportsAPL(e)?visual(uid,s,'review',nonce):null});
}
function reviewExisting(s,uid,e,now) {
  if(!s.drafts[uid]) return response('No draft.',{visual:supportsAPL(e)?visual(uid,s):null});
  return preview(s,uid,e,now,s.drafts[uid].text);
}
function deliver(s,uid,e,now,touch) {
  const d=s.drafts[uid];
  if(!d) return response('No draft.',{visual:supportsAPL(e)?visual(uid,s):null});
  const voiceValid=d.mode==='voice'&&!!e.session?.sessionId&&e.session.sessionId===d.session;
  const touchValid=touch&&touch[0]===d.id&&touch[1]===d.revision&&touch[2]===d.nonce;
  if(now>d.confirmedUntil||!(touch?touchValid:voiceValid)) return response('Review draft.',{visual:supportsAPL(e)?visual(uid,s,'compose'):null});
  s.messages.push({id:randomUUID(),from:uid,to:partner(uid),text:d.text,urgent:false,queuedAt:now,offeredAt:null,acknowledgedAt:null});
  delete s.drafts[uid];
  return response('Sent.',{visual:supportsAPL(e)?visual(uid,s):null});
}
function showCurrent(s,uid,e,now,action='read',expected=null,silent=false) {
  const pending=inbox(s,uid);
  let idx=pending.findIndex(m=>m.id===s.cursor[uid]);
  if(expected!==null && s.cursor[uid]!==expected) return response('Reopen inbox.',{visual:supportsAPL(e)?visual(uid,s):null});
  if(action==='next') idx=idx<0?0:idx+1;
  else if(idx<0) idx=0;
  const m=pending[idx];
  if(!m) {
    return response(pending.length?'End. '+pending.length+' waiting.':'No messages.',{visual:supportsAPL(e)?visual(uid,s):null});
  }
  s.cursor[uid]=m.id;
  // Speaking/visual rendering requested is not proof it was heard.
  if(!silent && m.offeredAt===null) m.offeredAt=now;
  return response(silent?'':(action==='read'?pending.length+' waiting. ':'')+'From '+people[m.from]+': '+m.text,{listen:!silent,visual:supportsAPL(e)?visual(uid,s,'read'):null});
}
function ack(s,uid,e,now,expected=null) {
  if(expected!==null && s.cursor[uid]!==expected) return response('Reopen inbox.',{visual:supportsAPL(e)?visual(uid,s):null});
  const m=s.messages.find(m=>m.id===s.cursor[uid]&&m.to===uid&&m.acknowledgedAt===null);
  if(!m) return response('No current message.',{visual:supportsAPL(e)?visual(uid,s):null});
  m.acknowledgedAt=now; delete s.cursor[uid];
  return response('Marked heard.',{listen:!supportsAPL(e),visual:supportsAPL(e)?visual(uid,s):null});
}
function dispatch(s,uid,e,now) {
  const r=e.request;
  const show=supportsAPL(e);
  const view=page=>show?visual(uid,s,page):null;
  if(r.type==='SessionEndedRequest') { if(s.drafts[uid]?.session===e.session?.sessionId) s.drafts[uid].confirmedUntil=0; return response(''); }
  if(r.type==='LaunchRequest') return response(inbox(s,uid).length+' waiting.',{listen:true,visual:view('home')});
  if(r.type==='Alexa.Presentation.APL.UserEvent') {
    if(!show||!Array.isArray(r.arguments)||r.arguments[1]!==uid) return response('Not available.');
    const [act,,...a]=r.arguments;
    switch(act) {
      case 'home': return response('',{visual:view('home')});
      case 'compose': return response('',{visual:view('compose')});
      case 'review': {
        const body=textValue(r.components?.draftText); 
        if(!body) return response('Type a short note.',{visual:view('compose')});
        const draft=preview(s,uid,e,now,body,'touch');
        // Touch-only path does not enable microphone; review remains on screen.
        delete draft.response.outputSpeech; delete draft.response.shouldEndSession;
        return draft;
      }
      case 'deliver': return deliver(s,uid,e,now,a);
      case 'cancel': delete s.drafts[uid]; return response('Cancelled.',{visual:view('home')});
      case 'read': return showCurrent(s,uid,e,now,'read',null,true);
      case 'next': return showCurrent(s,uid,e,now,'next',a[0],true);
      case 'ack': return ack(s,uid,e,now,a[0]);
      default:return response('Not available.',{visual:view('home')});
    }
  }
  if(r.type!=='IntentRequest') return response('Not available.');
  switch(r.intent?.name) {
    case 'ComposeIntent':
      if(s.drafts[uid]) return reviewExisting(s,uid,e,now);
      return response('Note says…',{listen:true,visual:view('compose')});
    case 'DictateIntent': {
      const body=textValue(r.intent.slots?.note?.value);
      if(!body) return response('Try again.',{listen:true,visual:view('compose')});
      return preview(s,uid,e,now,body);
    }
    case 'DeliverIntent': return deliver(s,uid,e,now,null);
    case 'ListenIntent': return showCurrent(s,uid,e,now);
    case 'AgainIntent': return showCurrent(s,uid,e,now,'again');
    case 'NextMessageIntent': return showCurrent(s,uid,e,now,'next');
    case 'MarkHeardIntent': return ack(s,uid,e,now);
    case 'ReviewDraftIntent': return reviewExisting(s,uid,e,now);
    case 'AMAZON.CancelIntent': delete s.drafts[uid]; return response('Cancelled.');
    case 'AMAZON.StopIntent': if(s.drafts[uid]) s.drafts[uid].confirmedUntil=0; return response('Stopped.');
    case 'AMAZON.HelpIntent': return response('Send a note, listen to letters, or review draft.',{listen:true,visual:view('home')});
    default: return response('Try again.',{listen:true,visual:view('home')});
  }
}
export function run(file,e,now=Date.now()) {
  // Hard reject actual Alexa identifiers. No network or real identities allowed.
  const uid=e.context?.System?.user?.userId;
  if(!Object.hasOwn(people,uid)||!e.request?.requestId||!String(e.request.requestId).startsWith('synthetic-')) throw new Error('Synthetic fixture only');
  if(e.session?.user?.userId && e.session.user.userId!==uid) throw new Error('Fixture identity mismatch');
  const s=readState(file);
  const rid=uid+':'+e.request.requestId;
  if(Object.hasOwn(s.receipts,rid)) return s.receipts[rid];
  const result=dispatch(s,uid,e,now);
  reconcile(s,now);
  s.receipts[rid]=result;
  writeState(file,s);
  return result;
}
export function seed(file) {
  if(fs.existsSync(file)) throw new Error('Refuse to replace existing state');
  const s=fresh(),now=Date.now();
  s.messages.push({id:'synthetic-note-1',from:'synthetic-sender',to:'synthetic-recipient',text:'Synthetic test: dinner at six.',urgent:false,queuedAt:now,offeredAt:null,acknowledgedAt:null},{id:'synthetic-note-2',from:'synthetic-sender',to:'synthetic-recipient',text:'Synthetic test: please call when convenient.',urgent:true,queuedAt:now+1,offeredAt:null,acknowledgedAt:null});
  reconcile(s,now); writeState(file,s);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const [file,action]=process.argv.slice(2);
    if(!file) throw new Error('Usage: node prototype.mjs STATE.json [--seed] < request.json');
    if(action==='--seed') { seed(file); console.log('Synthetic queue initialized.'); }
    else if(!action) console.log(JSON.stringify(run(file,JSON.parse(fs.readFileSync(0,'utf8'))),null,2));
    else throw new Error('Unknown action');
  } catch(e){console.error(e.message);process.exitCode=1;}
}
