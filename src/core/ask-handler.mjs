// @ts-check
// Production ASK voice + silent Echo Show APL 1.6 handler.
// Fixes all prototype review findings:
// - FallbackIntent and unrecognized intents disarm voice Deliver confirmation
// - Touch APL UserEvent actions are 100% silent (no outputSpeech, shouldEndSession omitted)
// - End-of-queue clears cursor so Mark Heard cannot blindly acknowledge
// - APL uses ScrollView + wrapped row buttons + datasources (no interpolation injection)
// - Household-safe: authenticates strictly via per-account OAuth accessToken, never deviceId
import { isEchoPlayableAudioMime } from './audio-store.mjs';
import { escapeXml, formatReadBack, validateMessageText } from './domain.mjs';

export const DEFAULT_DISPLAY_NAME = 'Queue Kindly';
const AUDIO_TOKEN_PREFIX = 'qk-msg:';

/**
 * Check whether the device advertises APL support.
 * @param {any} envelope
 */
function supportsAPL(envelope) {
  return Boolean(envelope?.context?.System?.device?.supportedInterfaces?.['Alexa.Presentation.APL']);
}

/**
 * Check whether the device advertises AudioPlayer support.
 * @param {any} envelope
 */
function supportsAudioPlayer(envelope) {
  return Boolean(envelope?.context?.System?.device?.supportedInterfaces?.AudioPlayer);
}

/** @param {number | null | undefined} ms */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || Number(ms) <= 0) return '';
  const totalSec = Math.round(Number(ms) / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/** @param {unknown} token */
function extractAudioMessageId(token) {
  if (typeof token !== 'string' || !token.startsWith(AUDIO_TOKEN_PREFIX)) return null;
  const id = token.slice(AUDIO_TOKEN_PREFIX.length);
  return id.length > 0 ? id : null;
}

/**
 * Build an ASK AudioPlayer.Play directive (never uses SSML <audio>).
 * @param {any} msg
 * @param {string} url
 * @param {string} displayName
 * @param {number} [offsetMs=0]
 */
function buildAudioPlayDirective(msg, url, displayName, offsetMs = 0) {
  return {
    type: 'AudioPlayer.Play',
    playBehavior: 'REPLACE_ALL',
    audioItem: {
      stream: {
        url,
        token: `${AUDIO_TOKEN_PREFIX}${msg.id}`,
        offsetInMilliseconds: Math.max(0, Math.floor(Number(offsetMs) || 0)),
      },
      metadata: {
        title: `Voice memo from ${msg.fromLabel}`,
        subtitle: displayName,
      },
    },
  };
}

/**
 * Extract OAuth bearer token (prefer person-level token when voice profile provides one,
 * otherwise account-level token from the active Amazon Household adult account).
 * @param {any} envelope
 */
export function extractOAuthInfo(envelope) {
  const personToken = envelope?.context?.System?.person?.accessToken;
  if (typeof personToken === 'string' && personToken.length > 0) {
    return { token: personToken, isAccountLevel: false };
  }
  const userToken = envelope?.context?.System?.user?.accessToken ?? envelope?.session?.user?.accessToken;
  if (typeof userToken === 'string' && userToken.length > 0) {
    return { token: userToken, isAccountLevel: true };
  }
  return { token: null, isAccountLevel: false };
}

/**
 * Defensively extract EditText value from APL UserEvent components map
 * (supports both string and { value: string } shapes).
 * @param {any} components
 * @param {string} id
 */
function readComponentText(components, id) {
  if (!components || typeof components !== 'object') return null;
  const raw = components[id];
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.value === 'string') return raw.value;
  return null;
}

/**
 * Build a terse ASK JSON response.
 * @param {string} speech
 * @param {{ listen?: boolean, visual?: any, card?: any, endSession?: boolean }} [opts]
 */
function buildResponse(speech, opts = {}) {
  /** @type {any} */
  const body = {};
  if (speech) {
    body.outputSpeech = { type: 'SSML', ssml: `<speak>${escapeXml(speech)}</speak>` };
  }
  if (opts.card) body.card = opts.card;
  if (opts.listen) {
    body.shouldEndSession = false;
  } else if (opts.endSession === true || !opts.visual) {
    body.shouldEndSession = true;
  }
  if (opts.visual) {
    body.directives = [opts.visual];
  }
  return { version: '1.0', response: body };
}

/**
 * Build a high-contrast, keyboard-safe APL 1.6 document.
 * All dynamic strings live exclusively in datasources.viewData (zero ${...} injection).
 * SendEvent arguments never carry userId or principalId.
 *
 * @param {ReturnType<import('./domain.mjs').createDomain>} domain
 * @param {any} principal
 * @param {string} view
 * @param {{ displayName: string, statusBanner?: string, message?: any, draft?: any, canPlayMemo?: boolean }} opts
 */
function buildAplDirective(domain, principal, view, opts) {
  const pending = domain.getInbox(principal.id);
  const draft = opts.draft ?? domain.getDraft(principal.id);
  const defaultContact = principal.defaultRecipientId
    ? domain.listContacts(principal.id).find((c) => c.id === principal.defaultRecipientId)
    : null;
  const recipientLabel = draft?.recipientLabel ?? defaultContact?.label ?? 'No contact';

  const makeButton = (/** @type {string} */ title, /** @type {any[]} */ args, /** @type {string[]} */ components = []) => ({
    type: 'TouchWrapper',
    accessibilityLabel: title,
    onPress: [
      {
        type: 'SendEvent',
        arguments: args,
        ...(components.length > 0 ? { components } : {}),
      },
    ],
    item: {
      type: 'Frame',
      backgroundColor: '#1E4E79',
      borderRadius: '10dp',
      paddingLeft: '18dp',
      paddingRight: '18dp',
      paddingTop: '12dp',
      paddingBottom: '12dp',
      item: {
        type: 'Text',
        text: title,
        fontSize: '26dp',
        color: '#FFFFFF',
        textAlign: 'center',
      },
    },
  });

  const dynText = (/** @type {string} */ expr, size = '28dp', color = '#FFFFFF') => ({
    type: 'Text',
    text: expr,
    fontSize: size,
    color,
    textAlign: 'center',
  });

  /** @type {any[]} */
  const items = [
    dynText('${viewData.displayName}', '34dp', '#FFFFFF'),
    dynText('${viewData.accountBanner}', '20dp', '#CBD5E1'),
  ];

  if (opts.statusBanner) {
    items.push({
      type: 'Frame',
      backgroundColor: '#334155',
      borderRadius: '8dp',
      padding: '10dp',
      item: dynText('${viewData.statusBanner}', '24dp', '#F8FAFC'),
    });
  }

  let effectiveView = view;
  if (view === 'review' && !draft) effectiveView = 'home';
  if (view === 'read' && !opts.message) effectiveView = 'home';

  if (effectiveView === 'compose') {
    items.push(dynText('${viewData.recipientHeading}', '26dp', '#E2E8F0'));
    items.push({
      type: 'EditText',
      id: 'draftText',
      text: '${viewData.draftText}',
      hint: 'Type a short note',
      maxLength: 500,
      submitKeyType: 'done',
      width: '100%',
      fontSize: '28dp',
    });
    items.push({
      type: 'Container',
      direction: 'row',
      wrap: 'wrap',
      spacing: '12dp',
      justifyContent: 'center',
      items: [
        makeButton('Review', ['review'], ['draftText']),
        makeButton('Cancel', ['cancel']),
        makeButton('Back', ['home']),
      ],
    });
  } else if (effectiveView === 'review' && draft) {
    items.push(dynText('${viewData.recipientHeading}', '26dp', '#E2E8F0'));
    items.push(dynText('${viewData.draftText}', '30dp', '#FFFFFF'));
    const reviewButtons =
      draft.kind === 'voice_memo'
        ? [
            makeButton('Deliver', ['deliver', draft.id, draft.revision, draft.nonce]),
            makeButton('Cancel', ['cancel']),
          ]
        : [
            makeButton('Deliver', ['deliver', draft.id, draft.revision, draft.nonce]),
            makeButton('Edit', ['compose']),
            makeButton('Cancel', ['cancel']),
          ];
    items.push({
      type: 'Container',
      direction: 'row',
      wrap: 'wrap',
      spacing: '12dp',
      justifyContent: 'center',
      items: reviewButtons,
    });
  } else if (effectiveView === 'read' && opts.message) {
    items.push(dynText('${viewData.senderHeading}', '26dp', '#E2E8F0'));
    items.push(dynText('${viewData.messageText}', '30dp', '#FFFFFF'));
    const readButtons = opts.canPlayMemo
      ? [
          makeButton('Play memo', ['play', opts.message.id]),
          makeButton('Mark heard', ['ack', opts.message.id]),
          makeButton('Next message', ['next', opts.message.id]),
          makeButton('Back', ['home']),
        ]
      : [
          makeButton('Mark heard', ['ack', opts.message.id]),
          makeButton('Next message', ['next', opts.message.id]),
          makeButton('Back', ['home']),
        ];
    items.push({
      type: 'Container',
      direction: 'row',
      wrap: 'wrap',
      spacing: '12dp',
      justifyContent: 'center',
      items: readButtons,
    });
  } else {
    // Idle/home view NEVER exposes private note bodies.
    items.push(dynText('${viewData.waitingText}', '44dp', '#FFFFFF'));
    items.push({
      type: 'Container',
      direction: 'row',
      wrap: 'wrap',
      spacing: '12dp',
      justifyContent: 'center',
      items: [
        makeButton('Send a note', ['compose']),
        makeButton('Read messages', ['read']),
        ...(draft ? [makeButton('Review draft', ['review_draft'])] : []),
      ],
    });
  }

  const includeRecipient = effectiveView === 'compose' || effectiveView === 'review';
  const includeDraft =
    effectiveView === 'review' || (effectiveView === 'compose' && draft?.kind !== 'voice_memo');
  const includeRead = effectiveView === 'read' && Boolean(opts.message);

  return {
    type: 'Alexa.Presentation.APL.RenderDocument',
    token: `queuekindly-${effectiveView}`,
    document: {
      type: 'APL',
      version: '1.6',
      theme: 'dark',
      mainTemplate: {
        parameters: ['viewData'],
        items: [
          {
            type: 'Container',
            height: '100vh',
            width: '100vw',
            padding: '20dp',
            backgroundColor: '#0F172A',
            items: [
              {
                type: 'ScrollView',
                height: '100%',
                width: '100%',
                item: {
                  type: 'Container',
                  spacing: '12dp',
                  alignItems: 'center',
                  items,
                },
              },
            ],
          },
        ],
      },
    },
    datasources: {
      viewData: {
        displayName: opts.displayName,
        accountBanner: `Signed in as ${principal.displayName}`,
        statusBanner: opts.statusBanner ?? '',
        waitingText: `${pending.length} waiting`,
        recipientHeading: includeRecipient
          ? effectiveView === 'review'
            ? (draft?.kind === 'voice_memo'
                ? `Voice memo to ${recipientLabel}${formatDuration(draft.audioDurationMs) ? ` (${formatDuration(draft.audioDurationMs)})` : ''}`
                : `Note to ${recipientLabel}`) + (draft?.urgent ? ' (URGENT)' : '')
            : `Note to ${recipientLabel}`
          : '',
        senderHeading: includeRead
          ? (opts.message.kind === 'voice_memo'
              ? `From ${opts.message.fromLabel} (Voice memo${formatDuration(opts.message.audioDurationMs) ? `, ${formatDuration(opts.message.audioDurationMs)}` : ''})`
              : `From ${opts.message.fromLabel}`) + (opts.message.urgent ? ' (URGENT)' : '')
          : '',
        draftText: includeDraft
          ? draft?.kind === 'voice_memo'
            ? draft.text || 'Voice memo ready to deliver.'
            : draft?.text ?? ''
          : '',
        messageText: includeRead
          ? opts.message?.kind === 'voice_memo'
            ? opts.message.transcript ||
              opts.message.text ||
              (opts.canPlayMemo
                ? 'Voice memo — tap Play memo to listen.'
                : 'Voice memo — open web inbox or say Listen to letters to play.')
            : opts.message?.text ?? ''
          : '',
      },
    },
  };
}

/**
 * Format exact voice read-back for text or voice-memo drafts (including urgency & duration).
 * @param {any} draft
 */
function formatDraftReadBack(draft) {
  const prefix = draft.urgent ? 'Urgent. ' : '';
  if (draft.kind === 'voice_memo') {
    const dur = formatDuration(draft.audioDurationMs);
    const durPart = dur ? ` (${dur})` : '';
    const caption = typeof draft.text === 'string' ? draft.text.trim() : '';
    if (caption) {
      const suffix = /[.!?]$/.test(caption) ? '' : '.';
      return `${prefix}Voice memo to ${draft.recipientLabel}${durPart}: ${caption}${suffix} Deliver or cancel.`;
    }
    return `${prefix}Voice memo to ${draft.recipientLabel}${durPart}. Deliver or cancel.`;
  }
  return `${prefix}${formatReadBack(draft.recipientLabel, draft.text)}`;
}

/**
 * Resolve default recipient label for terse voice read-back.
 * @param {ReturnType<import('./domain.mjs').createDomain>} domain
 * @param {any} principal
 */
function defaultRecipientInfo(domain, principal) {
  if (!principal.defaultRecipientId) return null;
  return domain.listContacts(principal.id).find((c) => c.id === principal.defaultRecipientId) ?? null;
}

/**
 * Handle a verified ASK request envelope.
 * @param {ReturnType<import('./domain.mjs').createDomain>} domain
 * @param {any} envelope
 * @param {{ displayName?: string, buildAudioUrl?: (msg: any) => string | null }} [opts]
 */
export function handleAskEnvelope(domain, envelope, opts = {}) {
  const displayName = opts.displayName || DEFAULT_DISPLAY_NAME;
  const req = envelope?.request ?? {};
  const reqType = typeof req.type === 'string' ? req.type : '';
  const sessionId = envelope?.session?.sessionId ?? null;
  const alexaUserId = envelope?.context?.System?.user?.userId ?? envelope?.session?.user?.userId ?? null;
  const { token, isAccountLevel } = extractOAuthInfo(envelope);

  // AudioPlayer lifecycle notifications NEVER auto-acknowledge or alter queue cursor.
  if (reqType.startsWith('AudioPlayer.') || reqType === 'System.ExceptionEncountered') {
    return { version: '1.0', response: {} };
  }

  if (reqType === 'SessionEndedRequest' && !token) {
    return { version: '1.0', response: {} };
  }

  const principal = domain.authenticateOAuthToken(token);
  if (!principal) {
    return buildResponse('Link your account in the Alexa app.', {
      card: { type: 'LinkAccount' },
      endSession: true,
    });
  }

  if (isAccountLevel && alexaUserId) {
    domain.bindAlexaUser(alexaUserId, principal.id);
  }

  const requestId = typeof req.requestId === 'string' ? req.requestId : null;
  if (requestId) {
    const cached = domain.getReceipt(principal.id, requestId);
    if (cached) return cached;
  }

  const show = supportsAPL(envelope);
  const canAudio = supportsAudioPlayer(envelope);
  const buildAudioUrl = typeof opts.buildAudioUrl === 'function' ? opts.buildAudioUrl : null;
  const apl = (/** @type {string} */ view, extra = {}) => {
    if (!show) return null;
    const canPlayMemo =
      extra.canPlayMemo ??
      Boolean(
        extra.message &&
          extra.message.toId === principal.id &&
          extra.message.kind === 'voice_memo' &&
          canAudio &&
          isEchoPlayableAudioMime(extra.message.audioMime) &&
          buildAudioUrl,
      );
    return buildAplDirective(domain, principal, view, { displayName, ...extra, canPlayMemo });
  };

  /**
   * Resume/play a voice memo belonging strictly to principal as recipient.
   * @param {string | null} msgId
   * @param {number} offsetMs
   */
  function resolvePlayableRecipientMemo(msgId, offsetMs) {
    if (!canAudio || !buildAudioUrl || !msgId) return null;
    const msg = domain.getMessageForPrincipal(principal.id, msgId);
    if (!msg || msg.toId !== principal.id || msg.kind !== 'voice_memo') return null;
    if (!isEchoPlayableAudioMime(msg.audioMime)) return null;
    const url = buildAudioUrl(msg);
    if (!url) return null;
    if (msg.acknowledgedAt === null) {
      domain.setCursorAndOffer(principal.id, msg.id);
    } else {
      domain.clearCursor(principal.id);
    }
    return buildAudioPlayDirective(msg, url, displayName, offsetMs);
  }

  /** @type {any} */
  let reply;

  if (reqType.startsWith('PlaybackController.')) {
    // PlaybackController responses must contain directives only (no outputSpeech, card, or shouldEndSession).
    if (reqType === 'PlaybackController.PauseCommandIssued') {
      reply = { version: '1.0', response: { directives: [{ type: 'AudioPlayer.Stop' }] } };
    } else if (reqType === 'PlaybackController.PlayCommandIssued') {
      const ctxMsgId = extractAudioMessageId(envelope?.context?.AudioPlayer?.token) ?? domain.getCursor(principal.id);
      const offsetMs = Math.max(0, Math.floor(Number(envelope?.context?.AudioPlayer?.offsetInMilliseconds ?? 0)));
      const directive = resolvePlayableRecipientMemo(ctxMsgId, offsetMs);
      reply = directive
        ? { version: '1.0', response: { directives: [directive] } }
        : { version: '1.0', response: {} };
    } else if (reqType === 'PlaybackController.NextCommandIssued' || reqType === 'PlaybackController.PreviousCommandIssued') {
      // Check playability BEFORE moving the cursor so Mark heard never acks unplayed content.
      const pending = domain.getInbox(principal.id);
      const cur = domain.getCursor(principal.id);
      const curIdx = pending.findIndex((m) => m.id === cur);
      const candidateIdx =
        reqType === 'PlaybackController.NextCommandIssued'
          ? (curIdx < 0 ? 0 : curIdx + 1)
          : (curIdx < 0 ? 0 : curIdx);
      const candidate = pending[candidateIdx];
      const directive = candidate ? resolvePlayableRecipientMemo(candidate.id, 0) : null;
      reply = directive
        ? { version: '1.0', response: { directives: [directive] } }
        : { version: '1.0', response: {} };
    } else {
      reply = { version: '1.0', response: {} };
    }
  } else if (req.type === 'SessionEndedRequest') {
    domain.invalidateConfirmation(principal.id, sessionId);
    reply = { version: '1.0', response: {} };
  } else if (req.type === 'LaunchRequest') {
    const count = domain.getInbox(principal.id).length;
    reply = buildResponse(`${count} waiting.`, {
      listen: true,
      visual: apl('home'),
    });
  } else if (req.type === 'Alexa.Presentation.APL.UserEvent') {
    // ALL touch UserEvent responses are 100% silent (no outputSpeech, shouldEndSession omitted).
    if (!show || !Array.isArray(req.arguments) || typeof req.arguments[0] !== 'string') {
      reply = buildResponse('', { visual: apl('home', { statusBanner: 'Not available.' }) });
    } else {
      const [action, ...args] = req.arguments;
      switch (action) {
        case 'home':
          reply = buildResponse('', { visual: apl('home') });
          break;
        case 'compose':
          reply = buildResponse('', { visual: apl('compose') });
          break;
        case 'review_draft': {
          const renewed = domain.reviewExistingDraft(principal.id, { mode: 'touch', sessionId });
          reply = renewed
            ? buildResponse('', { visual: apl('review', { draft: renewed, statusBanner: 'Review before delivering.' }) })
            : buildResponse('', { visual: apl('home', { statusBanner: 'No draft.' }) });
          break;
        }
        case 'review': {
          const text = validateMessageText(readComponentText(req.components, 'draftText'));
          if (!text) {
            reply = buildResponse('', {
              visual: apl('compose', { statusBanner: 'Type a short note (1-500 characters).' }),
            });
            break;
          }
          try {
            const draft = domain.saveDraft(principal.id, {
              text,
              mode: 'touch',
              sessionId,
            });
            reply = buildResponse('', {
              visual: apl('review', { draft, statusBanner: 'Review before delivering.' }),
            });
          } catch (err) {
            reply = buildResponse('', {
              visual: apl('compose', { statusBanner: err instanceof Error ? err.message : 'Cannot draft note.' }),
            });
          }
          break;
        }
        case 'deliver': {
          const result = domain.deliverDraft(principal.id, {
            mode: 'touch',
            sessionId,
            draftId: args[0],
            revision: Number(args[1]),
            nonce: args[2],
          });
          const statusBanner =
            result.status === 'sent'
              ? 'Sent.'
              : result.status === 'no_draft'
                ? 'No draft.'
                : result.status === 'urgent_rate_limited'
                  ? 'Urgent limit reached.'
                  : 'Review draft again.';
          const nextView = result.status === 'sent' || result.status === 'no_draft' ? 'home' : 'compose';
          reply = buildResponse('', { visual: apl(nextView, { statusBanner }) });
          break;
        }
        case 'cancel':
          domain.discardDraft(principal.id);
          reply = buildResponse('', { visual: apl('home', { statusBanner: 'Cancelled.' }) });
          break;
        case 'read': {
          const res = domain.showCurrent(principal.id, { action: 'read', silent: true });
          reply =
            res.status === 'ok'
              ? buildResponse('', { visual: apl('read', { message: res.message }) })
              : buildResponse('', { visual: apl('home', { statusBanner: 'No messages.' }) });
          break;
        }
        case 'next': {
          const res = domain.showCurrent(principal.id, {
            action: 'next',
            expectedMessageId: typeof args[0] === 'string' ? args[0] : null,
            silent: true,
          });
          if (res.status === 'ok') {
            reply = buildResponse('', { visual: apl('read', { message: res.message }) });
          } else if (res.status === 'stale') {
            reply = buildResponse('', { visual: apl('home', { statusBanner: 'Reopen inbox.' }) });
          } else {
            reply = buildResponse('', {
              visual: apl('home', {
                statusBanner: res.pendingCount > 0 ? `End. ${res.pendingCount} waiting.` : 'No messages.',
              }),
            });
          }
          break;
        }
        case 'play': {
          const msgId = typeof args[0] === 'string' ? args[0] : null;
          const msg = msgId ? domain.getMessageForPrincipal(principal.id, msgId) : null;
          const url =
            msg &&
            msg.toId === principal.id &&
            msg.kind === 'voice_memo' &&
            canAudio &&
            isEchoPlayableAudioMime(msg.audioMime) &&
            buildAudioUrl
              ? buildAudioUrl(msg)
              : null;
          if (msg && url) {
            if (msg.acknowledgedAt === null) {
              domain.setCursorAndOffer(principal.id, msg.id);
            } else {
              domain.clearCursor(principal.id);
            }
            // Silent touch launch of AudioPlayer.Play (no outputSpeech, ends voice session).
            reply = {
              version: '1.0',
              response: {
                directives: [buildAudioPlayDirective(msg, url, displayName, 0)],
                shouldEndSession: true,
              },
            };
          } else {
            reply = buildResponse('', { visual: apl('home', { statusBanner: 'Not available.' }) });
          }
          break;
        }
        case 'ack': {
          const res = domain.acknowledgeMessage(
            principal.id,
            typeof args[0] === 'string' ? args[0] : null,
          );
          const statusBanner =
            res.status === 'acknowledged'
              ? 'Marked heard.'
              : res.status === 'stale'
                ? 'Reopen inbox.'
                : 'No current message.';
          reply = buildResponse('', { visual: apl('home', { statusBanner }) });
          break;
        }
        default:
          reply = buildResponse('', { visual: apl('home', { statusBanner: 'Not available.' }) });
      }
    }
  } else if (req.type !== 'IntentRequest') {
    domain.invalidateConfirmation(principal.id);
    reply = buildResponse('Not available.', { endSession: true });
  } else {
    const intentName = req.intent?.name;
    const slots = req.intent?.slots ?? {};

    switch (intentName) {
      case 'WhoAmIIntent': {
        const rec = defaultRecipientInfo(domain, principal);
        const recText = rec ? ` Default recipient: ${rec.label}.` : '';
        reply = buildResponse(`Signed in as ${principal.displayName}.${recText}`, {
          listen: false,
          visual: apl('home'),
          endSession: !show,
        });
        break;
      }
      case 'ComposeIntent':
      case 'UrgentComposeIntent': {
        const existing = domain.getDraft(principal.id);
        if (existing) {
          const renewed = domain.reviewExistingDraft(principal.id, { mode: 'voice', sessionId });
          reply = buildResponse(formatDraftReadBack(renewed), {
            listen: true,
            visual: apl('review', { draft: renewed }),
          });
        } else {
          reply = buildResponse('Note says…', {
            listen: true,
            visual: apl('compose'),
          });
        }
        break;
      }
      case 'DictateIntent':
      case 'DictateUrgentIntent': {
        const body = validateMessageText(slots?.note?.value);
        if (!body) {
          domain.invalidateConfirmation(principal.id);
          reply = buildResponse('Try again.', {
            listen: true,
            visual: apl('compose'),
          });
          break;
        }
        try {
          const draft = domain.saveDraft(principal.id, {
            text: body,
            urgent: intentName === 'DictateUrgentIntent',
            mode: 'voice',
            sessionId,
          });
          const prefix = draft.urgent ? 'Urgent. ' : '';
          reply = buildResponse(`${prefix}${formatReadBack(draft.recipientLabel, draft.text)}`, {
            listen: true,
            visual: apl('review', { draft }),
          });
        } catch (err) {
          domain.invalidateConfirmation(principal.id);
          const msg = err instanceof Error ? err.message : 'Cannot draft note.';
          reply = buildResponse(msg, {
            listen: false,
            visual: apl('home', { statusBanner: msg }),
            endSession: !show,
          });
        }
        break;
      }
      case 'ReviewDraftIntent': {
        const renewed = domain.reviewExistingDraft(principal.id, { mode: 'voice', sessionId });
        if (!renewed) {
          reply = buildResponse('No draft.', { visual: apl('home') });
        } else {
          reply = buildResponse(formatDraftReadBack(renewed), {
            listen: true,
            visual: apl('review', { draft: renewed }),
          });
        }
        break;
      }
      case 'DeliverIntent': {
        const res = domain.deliverDraft(principal.id, { mode: 'voice', sessionId });
        if (res.status === 'sent') {
          reply = buildResponse('Sent.', { visual: apl('home', { statusBanner: 'Sent.' }) });
        } else if (res.status === 'no_draft') {
          reply = buildResponse('No draft.', { visual: apl('home') });
        } else if (res.status === 'touch_required') {
          reply = buildResponse('Use screen or web to deliver.', {
            visual: apl('review', { statusBanner: 'Tap Deliver to send.' }),
          });
        } else if (res.status === 'urgent_rate_limited') {
          reply = buildResponse('Urgent limit reached.', {
            visual: apl('home', { statusBanner: 'Urgent limit reached.' }),
          });
        } else {
          reply = buildResponse('Review draft.', {
            visual: apl('compose', { statusBanner: 'Review draft.' }),
          });
        }
        break;
      }
      case 'ListenIntent':
      case 'AgainIntent':
      case 'NextMessageIntent': {
        const action =
          intentName === 'AgainIntent'
            ? 'again'
            : intentName === 'NextMessageIntent'
              ? 'next'
              : 'read';
        const res = domain.showCurrent(principal.id, { action, silent: false });
        if (res.status === 'ok') {
          const countPrefix = action === 'read' ? `${res.pendingCount} waiting. ` : '';
          const urgentPrefix = res.message.urgent ? 'Urgent. ' : '';
          if (res.message.kind === 'voice_memo') {
            const audioUrl =
              canAudio && buildAudioUrl && isEchoPlayableAudioMime(res.message.audioMime)
                ? buildAudioUrl(res.message)
                : null;
            if (audioUrl) {
              // AudioPlayer.Play requires shouldEndSession: true and never uses SSML <audio>.
              reply = buildResponse(`${countPrefix}${urgentPrefix}Voice memo from ${res.message.fromLabel}.`, {
                endSession: true,
                visual: buildAudioPlayDirective(res.message, audioUrl, displayName, 0),
              });
            } else {
              const extra = res.message.transcript || res.message.text;
              const extraText = extra ? ` ${extra}.` : '';
              reply = buildResponse(
                `${countPrefix}${urgentPrefix}Voice memo from ${res.message.fromLabel}.${extraText} Open web inbox to hear audio.`,
                {
                  listen: true,
                  visual: apl('read', { message: res.message }),
                },
              );
            }
          } else {
            reply = buildResponse(`${countPrefix}${urgentPrefix}From ${res.message.fromLabel}: ${res.message.text}`, {
              listen: true,
              visual: apl('read', { message: res.message }),
            });
          }
        } else {
          reply = buildResponse(
            res.pendingCount > 0 ? `End. ${res.pendingCount} waiting.` : 'No messages.',
            { visual: apl('home') },
          );
        }
        break;
      }
      case 'AMAZON.PauseIntent':
        domain.invalidateConfirmation(principal.id);
        if (canAudio) {
          reply = {
            version: '1.0',
            response: {
              directives: [{ type: 'AudioPlayer.Stop' }],
              shouldEndSession: true,
            },
          };
        } else {
          reply = buildResponse('Paused.', { endSession: true });
        }
        break;
      case 'AMAZON.ResumeIntent': {
        const ctxMsgId =
          extractAudioMessageId(envelope?.context?.AudioPlayer?.token) ?? domain.getCursor(principal.id);
        const offsetMs = Math.max(0, Math.floor(Number(envelope?.context?.AudioPlayer?.offsetInMilliseconds ?? 0)));
        const directive = resolvePlayableRecipientMemo(ctxMsgId, offsetMs);
        if (directive) {
          reply = {
            version: '1.0',
            response: {
              directives: [directive],
              shouldEndSession: true,
            },
          };
        } else {
          reply = buildResponse('No voice memo to resume.', { endSession: true });
        }
        break;
      }
      case 'MarkHeardIntent': {
        const res = domain.acknowledgeMessage(principal.id);
        if (res.status === 'acknowledged') {
          const remaining = domain.getInbox(principal.id).length;
          reply = buildResponse(remaining > 0 ? `Marked heard. ${remaining} waiting.` : 'Marked heard.', {
            listen: !show,
            visual: apl('home', { statusBanner: 'Marked heard.' }),
          });
        } else {
          reply = buildResponse('No current message.', { visual: apl('home') });
        }
        break;
      }
      case 'AMAZON.CancelIntent':
        domain.discardDraft(principal.id);
        reply = buildResponse('Cancelled.', { endSession: true });
        break;
      case 'AMAZON.StopIntent':
        domain.invalidateConfirmation(principal.id);
        reply = buildResponse('Stopped.', { endSession: true });
        break;
      case 'AMAZON.NavigateHomeIntent':
        domain.invalidateConfirmation(principal.id);
        reply = buildResponse(show ? '' : 'Home.', {
          visual: apl('home'),
          endSession: !show,
        });
        break;
      case 'AMAZON.HelpIntent':
        reply = buildResponse('Send a note, listen to letters, or review draft.', {
          listen: true,
          visual: apl('home'),
        });
        break;
      case 'AMAZON.FallbackIntent':
      default:
        // Critical voice-safety invariant: unrecognized speech immediately disarms Deliver.
        domain.invalidateConfirmation(principal.id);
        reply = buildResponse('Try again.', {
          listen: true,
          visual: apl('home'),
        });
        break;
    }
  }

  if (requestId) {
    domain.saveReceipt(principal.id, requestId, reply);
  }
  return reply;
}
