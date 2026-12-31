import test from 'node:test';
import assert from 'node:assert/strict';
import { openSqliteStore } from '../src/core/store-sqlite.mjs';
import { createDomain, formatReadBack } from '../src/core/domain.mjs';
import { handleAskEnvelope } from '../src/core/ask-handler.mjs';

function setupHousehold(nowRef = { t: 1_700_000_000_000 }) {
  const store = openSqliteStore(':memory:');
  const domain = createDomain(store, { now: () => nowRef.t });
  const alice = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  domain.addContact(bob.id, alice.id, 'Alice', { setDefault: true });

  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const codeA = domain.createOAuthCode({ principalId: alice.id, ...client });
  const tokA = domain.exchangeOAuthCode({ code: codeA, ...client }).access_token;
  const codeB = domain.createOAuthCode({ principalId: bob.id, ...client });
  const tokB = domain.exchangeOAuthCode({ code: codeB, ...client }).access_token;

  let seq = 0;
  function env(kind, { token, alexaUserId = 'amzn1.ask.account.A', deviceId = 'amzn1.ask.device.SHARED', sessionId = 'sess-1', show = false, slots = {}, args = null, components = null, requestId = null }) {
    const rid = requestId ?? `req-${++seq}`;
    const request =
      kind === 'LaunchRequest' || kind === 'SessionEndedRequest'
        ? { type: kind, requestId: rid }
        : args !== null
          ? { type: 'Alexa.Presentation.APL.UserEvent', requestId: rid, arguments: args, components: components ?? {} }
          : { type: 'IntentRequest', requestId: rid, intent: { name: kind, slots } };
    return {
      version: '1.0',
      session: { sessionId, user: { userId: alexaUserId, ...(token ? { accessToken: token } : {}) } },
      context: {
        System: {
          user: { userId: alexaUserId, ...(token ? { accessToken: token } : {}) },
          device: {
            deviceId,
            supportedInterfaces: show ? { 'Alexa.Presentation.APL': {} } : {},
          },
        },
      },
      request,
    };
  }

  return { store, domain, alice, bob, tokA, tokB, env, nowRef };
}

const ssml = (res) => res?.response?.outputSpeech?.ssml ?? '';

test('formatReadBack avoids double punctuation and ASK escapes quotes/XML', () => {
  assert.equal(formatReadBack('Bob', 'See you at six.'), 'To Bob: See you at six. Deliver or cancel.');
  assert.equal(formatReadBack('Bob', 'Dinner ready?'), 'To Bob: Dinner ready? Deliver or cancel.');
  assert.equal(formatReadBack('Bob', 'Arrived safely'), 'To Bob: Arrived safely. Deliver or cancel.');
});

test('Bug #1 fix: FallbackIntent and unrecognized intents disarm voice Deliver confirmation', () => {
  const h = setupHousehold();
  const dict = handleAskEnvelope(
    h.domain,
    h.env('DictateIntent', { token: h.tokA, slots: { note: { value: 'Tea & "biscuits".' } } }),
  );
  assert.match(ssml(dict), /Tea &amp; &quot;biscuits&quot;\. Deliver or cancel\./);
  assert.doesNotMatch(ssml(dict), /\.\./);

  // Household noise triggers FallbackIntent -> confirmation MUST be disarmed.
  handleAskEnvelope(h.domain, h.env('AMAZON.FallbackIntent', { token: h.tokA }));
  const deliver = handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA }));
  assert.match(ssml(deliver), /Review draft/);
  assert.equal(h.domain.getInbox(h.bob.id).length, 0);

  // Draft survives and can be re-reviewed and delivered cleanly.
  const review = handleAskEnvelope(h.domain, h.env('ReviewDraftIntent', { token: h.tokA }));
  assert.match(ssml(review), /Deliver or cancel/);
  const sent = handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA }));
  assert.match(ssml(sent), /Sent\./);
  assert.equal(h.domain.getInbox(h.bob.id).length, 1);
  h.store.close();
});

test('Bug #2 & #4 fix: ALL Echo Show APL UserEvent actions are 100% silent, use ScrollView + datasources, and accept {value}', () => {
  const h = setupHousehold();
  const compose = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['compose'] }),
  );
  assert.equal(compose.response.outputSpeech, undefined);
  assert.equal(compose.response.shouldEndSession, undefined);
  const serialized = JSON.stringify(compose);
  assert.match(serialized, /"type":"ScrollView"/);
  assert.match(serialized, /"type":"EditText"/);
  assert.doesNotMatch(serialized, new RegExp(h.alice.id));

  // Accept { value: '...' } component object shape from real Echo Show EditText.
  const review = handleAskEnvelope(
    h.domain,
    h.env(null, {
      token: h.tokA,
      show: true,
      args: ['review'],
      components: { draftText: { value: 'Pick up milk ${evil}' } },
    }),
  );
  assert.equal(review.response.outputSpeech, undefined);
  assert.equal(review.response.shouldEndSession, undefined);
  const draft = h.domain.getDraft(h.alice.id);
  // Dynamic text lives in datasources.viewData, never interpolated into APL document template.
  assert.equal(review.response.directives[0].datasources.viewData.draftText, 'Pick up milk ${evil}');
  assert.doesNotMatch(JSON.stringify(review.response.directives[0].document), /Pick up milk/);

  const deliver = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['deliver', draft.id, draft.revision, draft.nonce] }),
  );
  assert.equal(deliver.response.outputSpeech, undefined);
  assert.equal(deliver.response.shouldEndSession, undefined);
  assert.equal(deliver.response.directives[0].datasources.viewData.statusBanner, 'Sent.');

  // Silent read + ack on Bob's Show.
  const read = handleAskEnvelope(h.domain, h.env(null, { token: h.tokB, show: true, args: ['read'] }));
  assert.equal(read.response.outputSpeech, undefined);
  assert.equal(read.response.shouldEndSession, undefined);
  const msg = h.domain.getInbox(h.bob.id)[0];
  assert.equal(msg.kind, 'text');
  assert.equal(msg.audioKey, null);
  assert.equal(msg.offeredAt, null);

  const ack = handleAskEnvelope(h.domain, h.env(null, { token: h.tokB, show: true, args: ['ack', msg.id] }));
  assert.equal(ack.response.outputSpeech, undefined);
  assert.equal(ack.response.shouldEndSession, undefined);
  assert.equal(ack.response.directives[0].datasources.viewData.statusBanner, 'Marked heard.');
  assert.equal(h.domain.getInbox(h.bob.id).length, 0);
  h.store.close();
});

test('Bug #3 fix: advancing past end of queue clears cursor so MarkHeard cannot blindly ack last note', () => {
  const h = setupHousehold();
  h.domain.saveDraft(h.alice.id, { text: 'First note', mode: 'web' });
  const d = h.domain.getDraft(h.alice.id);
  h.domain.deliverDraft(h.alice.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce });

  assert.match(ssml(handleAskEnvelope(h.domain, h.env('ListenIntent', { token: h.tokB }))), /First note/);
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('NextMessageIntent', { token: h.tokB }))), /End\. 1 waiting/);
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('MarkHeardIntent', { token: h.tokB }))), /No current message/);
  assert.equal(h.domain.getInbox(h.bob.id).length, 1);
  h.store.close();
});

test('Amazon Household switching on shared deviceId isolates accounts strictly by OAuth accessToken', () => {
  const h = setupHousehold();

  // Unlinked request returns LinkAccount card.
  const unlinked = handleAskEnvelope(h.domain, h.env('LaunchRequest', { token: null }));
  assert.equal(unlinked.response.card?.type, 'LinkAccount');
  assert.equal(unlinked.response.shouldEndSession, true);

  // Account A sends a note to Bob on shared deviceId.
  handleAskEnvelope(h.domain, h.env('DictateIntent', { token: h.tokA, alexaUserId: 'amzn1.ask.account.A', slots: { note: { value: 'For Bob only' } } }));
  handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA, alexaUserId: 'amzn1.ask.account.A' }));

  // WhoAmI reports distinct identities after "Alexa, switch accounts" on the EXACT same deviceId.
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('WhoAmIIntent', { token: h.tokA, alexaUserId: 'amzn1.ask.account.A' }))), /Signed in as Alice/);
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('WhoAmIIntent', { token: h.tokB, alexaUserId: 'amzn1.ask.account.B' }))), /Signed in as Bob/);

  // Account A sees 0 waiting; Account B sees 1 waiting.
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('LaunchRequest', { token: h.tokA, alexaUserId: 'amzn1.ask.account.A' }))), /0 waiting/);
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('LaunchRequest', { token: h.tokB, alexaUserId: 'amzn1.ask.account.B' }))), /1 waiting/);

  // Cross-account voice Deliver fails: Bob cannot deliver Alice's draft.
  handleAskEnvelope(h.domain, h.env('DictateIntent', { token: h.tokA, alexaUserId: 'amzn1.ask.account.A', slots: { note: { value: 'Alice draft' } } }));
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokB, alexaUserId: 'amzn1.ask.account.B' }))), /No draft/);
  h.store.close();
});

test('requireTouchConfirm, Focus Mode suppression/restore, Urgent opt-in + rate limit, and safe retention pruning', () => {
  const h = setupHousehold();
  h.domain.setSettings(h.alice.id, { requireTouchConfirm: true });

  handleAskEnvelope(h.domain, h.env('DictateIntent', { token: h.tokA, slots: { note: { value: 'Touch only' } } }));
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA }))), /screen or web/);
  assert.equal(h.domain.getInbox(h.bob.id).length, 0);

  // Echo Show touch Deliver on that voice-dictated draft succeeds silently with exact (id, revision, nonce).
  const td = h.domain.getDraft(h.alice.id);
  const touchSend = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['deliver', td.id, td.revision, td.nonce] }),
  );
  assert.equal(touchSend.response.outputSpeech, undefined);
  assert.equal(touchSend.response.shouldEndSession, undefined);
  assert.equal(touchSend.response.directives[0].datasources.viewData.statusBanner, 'Sent.');
  assert.equal(h.domain.getInbox(h.bob.id).length, 1);

  // Conversely, a touch-reviewed draft can NEVER be committed by voice Deliver even when requireTouchConfirm=false.
  h.domain.setSettings(h.alice.id, { requireTouchConfirm: false });
  handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['review'], components: { draftText: 'Draft via screen' } }),
  );
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA }))), /Review draft/);
  h.domain.discardDraft(h.alice.id);

  // AMAZON.NavigateHomeIntent disarms an active voice Deliver confirmation.
  handleAskEnvelope(h.domain, h.env('DictateIntent', { token: h.tokA, slots: { note: { value: 'Check nav home' } } }));
  handleAskEnvelope(h.domain, h.env('AMAZON.NavigateHomeIntent', { token: h.tokA, show: true }));
  assert.match(ssml(handleAskEnvelope(h.domain, h.env('DeliverIntent', { token: h.tokA }))), /Review draft/);
  h.domain.discardDraft(h.alice.id);

  // Ack the touch-only test note so bob's queue is clean for the urgency assertions below.
  const firstBobNote = h.domain.getInbox(h.bob.id)[0];
  h.domain.acknowledgeMessageById(h.bob.id, firstBobNote.id);
  h.domain.setSettings(h.alice.id, { requireTouchConfirm: true });

  // Urgent blocked until Bob explicitly opts in (max 1/hour).
  assert.throws(() => h.domain.saveDraft(h.alice.id, { text: 'Need help', urgent: true, mode: 'web' }), /not opted in/);
  h.domain.setSettings(h.bob.id, { urgentOptIn: true, urgentMaxPerHour: 1 });

  h.domain.saveDraft(h.alice.id, { text: 'Urgent 1', urgent: true, mode: 'web' });
  let d = h.domain.getDraft(h.alice.id);
  assert.equal(h.domain.deliverDraft(h.alice.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce }).status, 'sent');
  assert.equal(h.domain.getIndicatorState(h.bob.id).desiredState, 'urgent');

  // Second urgent inside 1h is rate-limited.
  h.domain.saveDraft(h.alice.id, { text: 'Urgent 2', urgent: true, mode: 'web' });
  d = h.domain.getDraft(h.alice.id);
  assert.equal(h.domain.deliverDraft(h.alice.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce }).status, 'urgent_rate_limited');

  // Ordinary note keeps queue at urgent.
  h.domain.saveDraft(h.alice.id, { text: 'Ordinary', urgent: false, mode: 'web' });
  d = h.domain.getDraft(h.alice.id);
  h.domain.deliverDraft(h.alice.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce });

  // Focus Mode turns lamp off while keeping messages safe; turning off restores urgent.
  h.domain.setSettings(h.bob.id, { focusMode: true });
  assert.equal(h.domain.getIndicatorState(h.bob.id).desiredState, 'off');
  assert.equal(h.domain.getInbox(h.bob.id).length, 2);
  h.domain.setSettings(h.bob.id, { focusMode: false });
  assert.equal(h.domain.getIndicatorState(h.bob.id).desiredState, 'urgent');

  // Ack urgent note -> downgrades lamp to yellow.
  const urgentMsg = h.domain.getInbox(h.bob.id).find((m) => m.urgent);
  h.domain.acknowledgeMessageById(h.bob.id, urgentMsg.id);
  assert.equal(h.domain.getIndicatorState(h.bob.id).desiredState, 'yellow');

  // Advance clock 100 days and prune: both old acknowledged messages pruned, UNREAD message preserved!
  h.nowRef.t += 100 * 86_400_000;
  const pruned = h.domain.pruneExpired();
  assert.equal(pruned.ackMessages, 2);
  assert.equal(h.domain.getInbox(h.bob.id).length, 1);
  h.store.close();
});

test('Echo Show APL parity: home Review draft without body leak, silent review_draft UserEvent, URGENT labels, and Play memo prompt', () => {
  const h = setupHousehold();
  h.domain.setSettings(h.bob.id, { urgentOptIn: true, urgentMaxPerHour: 2 });

  // No draft -> home omits Review draft button.
  const homeEmpty = handleAskEnvelope(h.domain, h.env('LaunchRequest', { token: h.tokA, show: true }));
  assert.doesNotMatch(JSON.stringify(homeEmpty.response.directives[0].document), /Review draft/);

  // Create paused urgent text draft -> home exposes Review draft WITHOUT leaking body.
  h.domain.saveDraft(h.alice.id, { text: 'Secret draft body', urgent: true, mode: 'voice', sessionId: 'sess-1' });
  h.domain.invalidateConfirmation(h.alice.id);
  const homeWithDraft = handleAskEnvelope(h.domain, h.env('LaunchRequest', { token: h.tokA, show: true }));
  assert.match(JSON.stringify(homeWithDraft.response.directives[0].document), /Review draft/);
  assert.doesNotMatch(JSON.stringify(homeWithDraft.response.directives[0]), /Secret draft body/);

  // Silent review_draft UserEvent re-arms confirmation for touch Deliver and shows (URGENT).
  const revText = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['review_draft'] }),
  );
  assert.equal(revText.response.outputSpeech, undefined);
  assert.equal(revText.response.shouldEndSession, undefined);
  assert.match(revText.response.directives[0].datasources.viewData.recipientHeading, /\(URGENT\)/);
  assert.equal(revText.response.directives[0].datasources.viewData.draftText, 'Secret draft body');
  assert.ok(h.domain.getDraft(h.alice.id).confirmedUntil > h.nowRef.t);

  // Deliver urgent text note -> Bob's APL read shows (URGENT).
  const td = h.domain.getDraft(h.alice.id);
  handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['deliver', td.id, td.revision, td.nonce] }),
  );
  const readText = handleAskEnvelope(h.domain, h.env(null, { token: h.tokB, show: true, args: ['read'] }));
  assert.match(readText.response.directives[0].datasources.viewData.senderHeading, /\(URGENT\)/);
  h.domain.acknowledgeMessageById(h.bob.id, h.domain.getInbox(h.bob.id)[0].id);

  // Paused voice-memo draft -> silent review_draft re-arms confirmation with (URGENT).
  const memoKey = `audio/${h.alice.id}/parity-memo.mp3`;
  h.domain.saveDraft(h.alice.id, {
    kind: 'voice_memo',
    audioKey: memoKey,
    audioMime: 'audio/mpeg',
    audioDurationMs: 4000,
    urgent: true,
    mode: 'web',
  });
  h.domain.invalidateConfirmation(h.alice.id);
  const revMemo = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['review_draft'] }),
  );
  assert.equal(revMemo.response.outputSpeech, undefined);
  assert.equal(revMemo.response.shouldEndSession, undefined);
  assert.match(revMemo.response.directives[0].datasources.viewData.recipientHeading, /Voice memo to Bob.*\(URGENT\)/);
  assert.ok(h.domain.getDraft(h.alice.id).confirmedUntil > h.nowRef.t);

  // Deliver voice memo -> Bob's Show WITH AudioPlayer shows 'tap Play memo to listen.' prompt.
  const md = h.domain.getDraft(h.alice.id);
  handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['deliver', md.id, md.revision, md.nonce] }),
  );
  const readEnv = h.env(null, { token: h.tokB, show: true, args: ['read'] });
  readEnv.context.System.device.supportedInterfaces.AudioPlayer = {};
  const readMemoPlayable = handleAskEnvelope(h.domain, readEnv, {
    buildAudioUrl: () => 'https://example.invalid/media/audio/test',
  });
  assert.equal(
    readMemoPlayable.response.directives[0].datasources.viewData.messageText,
    'Voice memo — tap Play memo to listen.',
  );
  assert.match(readMemoPlayable.response.directives[0].datasources.viewData.senderHeading, /\(URGENT\)/);

  // Without AudioPlayer, prompt falls back to web inbox / Listen to letters.
  const readMemoFallback = handleAskEnvelope(h.domain, h.env(null, { token: h.tokB, show: true, args: ['read'] }));
  assert.equal(
    readMemoFallback.response.directives[0].datasources.viewData.messageText,
    'Voice memo — open web inbox or say Listen to letters to play.',
  );

  // Empty draft review_draft responds silently with 'No draft.'.
  h.domain.discardDraft(h.alice.id);
  const noDraft = handleAskEnvelope(
    h.domain,
    h.env(null, { token: h.tokA, show: true, args: ['review_draft'] }),
  );
  assert.equal(noDraft.response.outputSpeech, undefined);
  assert.equal(noDraft.response.shouldEndSession, undefined);
  assert.equal(noDraft.response.directives[0].datasources.viewData.statusBanner, 'No draft.');
  h.store.close();
});
