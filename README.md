# QueueKindly (synthetic local prototype, v0.1)

If it can wait, queue it. QueueKindly is a proposed considerate asynchronous communication tool, designed to reduce avoidable interruptions and protect concentration, including for people with ADHD. It is not a medical or emergency service.

A small TypeScript-compatible Node.js prototype of a custom Alexa skill: all
messages and identities are synthetic, no account access, deployment, firmware
modification, skill publication, external service, or real device operation.
No runtime dependencies or network requests. Use Node 20+ (tested with Node 24).

## Run it

```sh
npm test
npm run demo
```

The command-line entry point accepts an ASK-shaped JSON event from stdin and
returns an ASK-shaped JSON response. The state file is persisted atomically in
a local directory. A manual synthetic example (use a new file):

```sh
node prototype.mjs state.json --seed
node prototype.mjs state.json <<'JSON'
{"version":"1.0","context":{"System":{"user":{"userId":"synthetic-recipient"},"device":{"supportedInterfaces":{}}}},"session":{"sessionId":"synthetic-session","user":{"userId":"synthetic-recipient"}},"request":{"type":"IntentRequest","requestId":"synthetic-example-1","intent":{"name":"ListenIntent","slots":{}}}}
JSON
```

The state includes synthetic notes, current playback position, pending drafts,
request receipts and a mock lamp-transition journal. Never submit actual notes
or identifiers. The prototype rejects nonfixture identifiers. It is a local,
single-process demonstration, not a public endpoint or production database.
The file replacement is atomic, but concurrent processes, fsync/crash durability,
receipt retention, encryption, backups, device/account authentication, monitoring,
and actual Alexa signature verification require a production implementation.

## Short voice design

- "Alexa, open queue kindly" (invocation must be validated); "send a note".
- Skill prompt "Note says…" (ASK SearchQuery requires carrier words; say
  "note says [short message]"). It reads back the exact draft and recipient.
- "Deliver" commits after review in the same session and within a 30-second
  server-side window; "Cancel" discards. A timeout or Stop leaves the draft
  unsent. "Review draft" reconstructs a fresh read-back and confirmation.
- "Listen to letters" plays one message, giving the waiting count; "Again"
  replays, "Next message" advances without acknowledging, "Mark heard"
  acknowledges explicitly, "Stop" interrupts. Unacknowledged messages remain.
- A touch-only review cannot be committed by a voice Deliver; speaking
  messages is separate from the queue acknowledgement.
- Real speech recognizer confidence/raw audio are not exposed via this
  prototype. Correct command routing on real devices is an acceptance gate;
  a background voice falsely recognized as Deliver can still send during
  an active voice confirmation window. No acoustic guarantees are claimed.

Two optional Alexa routines would shorten the entry phrases if they can invoke
the desired skill action on the actual devices. The interaction model file is
an unsubmitted draft; the built-in intents, SearchQuery carrier phrase,
invocation name and aliases need validation in the Alexa developer console.

## Touch path on Show devices

A full-screen APL 1.6 draft is emitted only when the request advertises
Alexa.Presentation.APL. It offers Send a note, Read messages, EditText, Review,
Deliver, Cancel, Next message and Mark heard. Review collects the current
EditText value with SendEvent's components property; typing or pressing
the return key never sends the note. The separate Deliver event must match
draft ID, revision and nonce and be fresh. Touch review and reading do not open
a follow-up microphone (shouldEndSession omitted); touch read is silent.
The reviewed draft persists across timeout or restart. Unreviewed typing and
unsaved edits are not promised to survive screen closure.

[APL EditText](https://developer.amazon.com/en-US/docs/alexa/alexa-presentation-language/apl-edittext.html)
supports single-line entry on compatible displays. It is not available inside
widgets. A widget can instead launch the full skill via a SendEvent in STANDARD
mode. A future widget should show only unread count/urgency, not private note
bodies. The device may keep a visual-only session for up to 30 seconds, while
the microphone window during normal voice interaction is only a few seconds.
See [widgets](https://developer.amazon.com/en-US/docs/alexa/alexa-presentation-language/about-widgets-and-apl.html),
[SendEvent](https://developer.amazon.com/en-US/docs/alexa/alexa-presentation-language/apl-send-event-command.html)
and [session behavior](https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-and-response-json-reference.html).
No physical Show screen, APL validator or widget package has been tested.

## Indicator adapter

Per-recipient desired state is computed from all unacknowledged messages:
off (empty), yellow (ordinary), urgent (magenta in the future routine).
The state file records one mock trigger on transitions only. Playback alone
does not change the lamp. An acknowledgement of the final urgent message
downgrades to yellow when ordinary notes remain. Clearing the final waiting
message sets off. No actual lamp control or network delivery occurs.

Echo Flex ThirdReality USB night lights are stock
accessories accept on/off, brightness and color via Alexa routines. Disable the
ambient light sensor if the user wants a daytime indicator per the
[manufacturer instructions](https://www.thirdreality.com/pages/night-light).
An eventual adapter can use [Voice Monkey routine triggers](https://voicemonkey.io/docs/api/trigger).
Free tier currently lists 3 triggers and 200 requests/month, sufficient for
off/yellow/urgent on a pilot if transitions are limited. Never use frequent
poll-triggering. Real delivery needs durable outbox reconciliation,
idempotency, observed lamp state if available, bounded retries and graceful
failure when routines are unavailable. Voice Monkey would receive state/target
only, not message contents; no API token in source or URL logs. Home Assistant
is an alternative. Blinking is optional and unverified; steady cues are enough.

## Existing youtube-tv-proxy research

The public [repo README](https://github.com/frdminc/youtube-tv-proxy/blob/master/README.md)
documents physical playback on a stock Echo Show 8 (3rd gen)
using Silk in November 2026. This demonstrates an additional stock-device
UI path when an APL feature is unavailable: a simple browser page with
large buttons, same-origin assets and no voice dependence. It does not
prove arbitrary Echo/Show compatibility or home-screen persistence.

Reuse lessons, not the proxy: separate Caddy/HTTPS front end and local application
service, health check separate from application readiness, a real-device smoke
test, same-origin assets and standard fonts, pinned secret-free builds,
runtime configuration and log minimization. Avoid a YouTube relay, MIME/UA
rewrites, inherited cookie handling, self-signed certificate exceptions, shared
year-long gate cookies or changes to the live YouTube service. A QueueKindly
would be a clean standalone origin with a publicly trusted certificate if
approved for deployment. Browser fallback, email and contact generalization
are later work, not implemented.

## Planned focus protection

Ordinary messages must remain silent by default. Recipient-controlled focus mode may suppress visual changes, flashes, reminders, and nonurgent alerts while preserving the queue. An urgent override must be explicitly opted into, rate-limited, and separately tested; never use this service for emergency response. The prototype only models three desired lamp states and does not implement focus mode or live urgency delivery.

## Next gates before investing in deployment

Amazon's [skill policy §11(e)](https://developer.amazon.com/en-US/docs/alexa/custom-skills/policy-requirements-for-an-alexa-skill.html)
limits unmoderated user-generated content; whether private invite-only family
mail is permissible is not established. Clarify with the developer support
team before permanent distribution. Development beta is time-limited and
does not promise private permanent distribution. This source-only prototype is not authorized for live skill publication or deployment.
Production needs verified ASK request signature and application ID, per-user
account linking/consent and an authenticated backend with data access controls,
redacted logs and bounded retention. Do not adapt the synthetic identity
allowlist into real authorization.

1. Verify exact Flex and Show generations, whether widgets are available, and
   visually inspect routine color, brightness, daytime behavior and persistence
   on the already-owned lamps. No hardware mods.
2. With a synthetic beta fixture, verify invocation and command model; compare
   quiet, TV/conversation and simulated overlapping household speech from
   realistic distances. Count correct, missed/wrong commands and accidental
   sends separately. Aim for 95% first-attempt command success under moderate
   noise and zero unintended sends in tests. Zero observed is not zero risk.
   Background-only audio after read-back and before Deliver is a distinct
   negative trial. Prefer touch confirmation if any false-send occurs.
3. On Show, tap to launch from widget/shortcut, type/edit a short fictitious
   note, Review, Deliver, then silently read a reply by touch. Test session
   timeout then reopen, stale Deliver, interruption and recovery. The screen
   must not silently acknowledge a message when it disappears.
4. Verify first arrival lights yellow, urgent upgrades to magenta,
   explicit acknowledgement of urgent downgrades, last acknowledgement turns
   it off, and interruptions/retries preserve queue/state. Test network
   outage, retry, deduplication and routine delivery separately.
5. Only after gates pass expand into actual durable multiuser storage,
   account linking, scoped API/web app and email, push notification
   permission, widget count updates, and invite-only access. No simulator
   result alone is evidence for real-device speech or successful certification.

## Test evidence

Tests invoke the actual local CLI in disposable directories, including state
reopen across Node processes. They cover read queue without acknowledgement,
next/repeat/resume, final acknowledgement, indicator transitions, exact
read-back/SSML escaping, duplicate request retry, negative/Stop/Cancel/session
mismatch, silent touch path/stale/foreign draft confirmation rejection, stale
message acknowledgement, real identity and oversized draft rejection.
The expiry boundary is tested directly against the shared handler with a
controlled clock. No external service or hardware was called.
