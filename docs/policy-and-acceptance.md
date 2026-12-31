# Policy Gate, Voice-Memo Feasibility, Acceptance Gates & Roadmap

## Core Product Requirement

QueueKindly acts as a **queued, recipient-pulled alternative to live Alexa Announcements**: invited, mutually consented household members should be able to exchange **voice memos** (audio recorded on a capable client and played back on demand), while also supporting **STT and TTS text notes** for Echo voice dictation, Echo Show typing, and silent reading. Arrivals stay silent by default (lamp/count cue only); nothing auto-plays or auto-acknowledges.

## Naming Direction

- Current chosen direction: **Queue Kindly** (spoken invocation candidate: `"queue kindly"`), kept configurable via `SKILL_DISPLAY_NAME` and `ask/interaction-model.json`.
- Amazon US Alexa Skills search returned no results for `"Queue Kindly"`, which does **not** prove invocation availability, trademark clearance, or real-device recognition.
- No skill submission, publication, Beta invite, endpoint wiring, or paid service configuration is authorized until explicit approval.

## Voice Memo ("Queued Alexa Announce") Platform Feasibility & Open Questions

### Verified Amazon / Platform Constraints

1. **ASK custom skills cannot capture raw microphone audio:** Stock Echo devices perform cloud speech-to-text before invoking third-party skills and deliver only parsed intents/text (`AMAZON.SearchQuery`), never PCM/MP3/WAV buffers. Native Alexa Announcements and native Alexa Messaging expose no public third-party queueing API. **Consequence:** sending directly from a stock Echo via Alexa voice is **STT→text→TTS only**; recording true voice memos requires a recording-capable surface (phone/tablet/Chromebook/desktop web `MediaRecorder`, optional companion app, or inbound audio attachment).
2. **Echo Show Silk browser microphone capture is restricted/unverified:** On Fire OS Echo Show devices, `getUserMedia` / `MediaRecorder` in Silk has historically been blocked or non-functional. Treat Silk as **playback + typing/reading only** until tested on the exact physical Echo Show model.
3. **SSML `<audio>` is prohibited for private user voice memos:** Amazon's [SSML Reference](https://developer.amazon.com/en-US/docs/alexa/custom-skills/speech-synthesis-markup-language-ssml-reference.html) explicitly states that MP3 files used in `<audio>` tags *"must not contain any customer-specific or other sensitive information."* QueueKindly must **not** use SSML `<audio>` to play private voice memos.
4. **Alexa Reminders are unsuitable for queued voice memos:** Amazon's [Alexa Reminders Guidelines for Usage](https://developer.amazon.com/en-US/docs/alexa/smapi/alexa-reminders-guidelines-for-usage.html) treat reminders as prearranged spoken messages at a specific time requiring informed consent each time a reminder is created, and state reminder text should not include personally identifiable or sensitive information on shared devices or unsolicited content unrelated to the consented reminder. In addition, unprompted timed readouts conflict with QueueKindly's silent-arrival design. QueueKindly will **not** use Reminders to announce queued voice memos.
5. **`AudioPlayer` (`AudioPlayer.Play`) is the candidate Echo playback path (unverified for private memos pending Amazon response & device test):**
   - Official [AudioPlayer Interface Reference](https://developer.amazon.com/en-US/docs/alexa/custom-skills/audioplayer-interface-reference.html) supports `AAC/MP4` (`.m4a`), `MP3`, and `HLS` (16–384 kbps) over CA-trusted HTTPS:443 with no custom request headers (requiring short-lived, signed HTTPS URLs, e.g. HMAC-signed R2/Worker proxy URLs with `Cache-Control: no-store`).
   - Unlike the SSML Reference, AudioPlayer is designed for long-form/streamed audio; **do not assume** it is exempt from privacy/UGC policy requirements until Amazon answers the inquiry below.
   - Trade-offs: starting playback ends the active voice session (`shouldEndSession: true`); requires `AMAZON.PauseIntent` & `AMAZON.ResumeIntent` plus `PlaybackStarted`/`PlaybackFinished`/`PlaybackStopped`/`PlaybackFailed` handlers; `PlaybackFinished` must **never** auto-acknowledge a memo (explicit `Mark heard` remains mandatory).

### Open Architectural Questions (Before Phase 2 Voice-Memo Implementation)

1. **Echo-only sender asymmetry:** If an older household member only speaks to a stock Echo (no phone/tablet handy), is *receive real voice memos on Echo + reply via Alexa STT/TTS (or Echo Show typing)* acceptable, or should we also add a one-tap web/companion recorder or dial-in voicemail bridge?
2. **Audio format / transcoding:** Chrome/Android `MediaRecorder` typically outputs WebM/Opus (not listed in `AudioPlayer` formats), while Safari/iOS outputs AAC/MP4 (`.m4a`, supported by `AudioPlayer`). Phase 2 must choose between client-side MP3/AAC encoding in the browser vs an external transcoding worker (Cloudflare Workers cannot run native `ffmpeg` directly).
3. **Optional STT transcription of voice memos:** Helpful for silent reading on Echo Show / web UI, accessibility, and automated safety screening if required by §11(e). Decide whether transcription is opt-in and where it runs (cost & privacy).
4. **Object-store retention & encryption:** Store voice-memo blobs in Cloudflare R2 (metadata already modeled on `messages` and `drafts` via `kind`, `audio_key`, `audio_mime`, `audio_duration_ms`, `transcript`) with bounded TTL after acknowledgement and verified deletion on export/account removal.

## ASK Policy §11(e) & Voice-Memo Playback — Draft Support Inquiry (NOT SENT)

Amazon's [Policy Requirements for an Alexa Skill](https://developer.amazon.com/en-US/docs/alexa/custom-skills/policy-requirements-for-an-alexa-skill.html) restrict unmoderated user-generated content (§11(e)). Below is the revised draft inquiry for operator review before sending to Amazon Developer Support:

> **Subject:** Policy §11(e) & AudioPlayer clarification for private, invite-only queued voice-memo and text household skill
>
> Hello Alexa Developer Support,
>
> We are designing **Queue Kindly**, an open-source, asynchronous household messaging skill that acts as a **queued, recipient-pulled alternative to live Alexa Announcements** (reducing avoidable interruptions for older adults and people who prefer quiet, on-demand review).
>
> Intended functionality:
> - **Private & invite-only:** Mutually consented contacts linked via OAuth 2.0 Account Linking exchange short **voice memos** (recorded off-Echo on authenticated web/mobile companion clients, since ASK skills do not capture raw Echo mic audio) and **text notes** (via Alexa STT/TTS or Echo Show typing). There is no public directory, public feed, broadcasting, or anonymous messaging.
> - **Silent arrival, on-demand playback & explicit acknowledgement:** Arrivals never auto-play aloud or use Alexa Reminders (consistent with the Reminders Guidelines for shared devices and informed consent). Recipients pull waiting items on demand and explicitly mark each item heard.
> - **No SSML `<audio>` for private memos:** Because the SSML Reference states `<audio>` MP3 files must not contain customer-specific or sensitive information, we plan **not** to use SSML `<audio>` for user voice memos.
> - **Explicit review & safety controls:** Text notes require verbatim read-back and explicit confirmation (`Deliver` or screen tap). Users can block voice `Deliver` (touch/web only), suppress indicator lights in Focus Mode, disable urgent alerts completely (opt-in with hourly per-sender rate limits), block contacts, and revoke account linking or delete data. The skill states clearly that it is not a medical or emergency service.
>
> Questions before we finalize implementation and certification design:
> 1. Under Alexa Skill Policy §11(e) regarding unmoderated user-generated content, is a closed, invite-only, mutually consented household skill supporting **both private voice memos and text notes** eligible for certification and publication? If so, what moderation, automated filtering (text/audio), reporting, or blocking controls are required?
> 2. Is streaming private user-recorded voice memos on demand via the **`AudioPlayer` interface** over **short-lived, HMAC-signed HTTPS:443 URLs** (`Cache-Control: no-store`, CA-trusted TLS, no public listing) permitted under Amazon's AudioPlayer and privacy policies?
> 3. Are there additional certification or Account Linking test requirements for a private invite-only household messaging skill?
>
> Thank you for clarifying before we finalize our implementation and certification plan.

## Acceptance Gates Before Live Family Pilot

### 1. Synthetic Local & HA Core (Phase 1 — STT/TTS + APL Text Baseline)
- [x] Dual-target SQLite / Cloudflare Durable Object `SqlStore` contract with transactional writes and voice-memo metadata columns (`kind`, `audio_key`, `audio_mime`, `audio_duration_ms`, `transcript`).
- [x] Official ASK `Signature-256`, `SignatureCertChainUrl`, full X.509 chain (`top.ca === true`), `±150s` timestamp, and `applicationId` verification.
- [x] Household multi-account isolation verified across shared `deviceId` via separate OAuth tokens.
- [x] Voice safety fixes (`FallbackIntent`, `AMAZON.NavigateHomeIntent`, `Stop`, `SessionEndedRequest` disarm `Deliver`; end-of-queue clears cursor; `requireTouchConfirm` blocks voice `Deliver` while allowing Show touch `Deliver`).
- [x] Silent Echo Show APL 1.6 touch path (`outputSpeech` and `shouldEndSession` omitted; `datasources.viewData`; `ScrollView` keyboard-safe layout).
- [x] Focus Mode suppression/restore and opted-in rate-limited urgency.
- [x] Indicator outbox retry/backoff without message content or credential leakage.
- [x] Durable restart, SQLite backup/restore, and encrypted snapshot export/import verified.
- [ ] Live Cloudflare Workers/DO/R2 staging smoke test (pending operator approval & domain/TLS).

### 2. Phase 2 Voice-Memo Capture & Playback (After §11(e) / AudioPlayer Clarification)
- [ ] Confirm Amazon's response on §11(e) + `AudioPlayer` for private voice memos.
- [ ] Choose browser audio format / transcoding strategy (`WebM/Opus` -> `MP3`/`AAC/M4A`).
- [ ] Implement authenticated companion web recording/upload to R2, signed short-lived `AudioPlayer.Play` URLs, `AMAZON.PauseIntent`/`AMAZON.ResumeIntent`, playback event handlers (never auto-acknowledge), and optional opt-in transcription.
- [ ] Hardware-test Echo Show Silk browser `getUserMedia` / `MediaRecorder` availability (expect restricted until proven).

### 3. Real-Device Acoustic Trial (Gate 2)
- Evaluate candidate phrases (`"queue kindly"` and backups) on physical Echo hardware at realistic distances across quiet room, TV/conversation background, and overlapping household speech.
- Target: **>= 95% first-attempt success** under moderate noise and **zero unintended sends observed** (severe noise must fail safely without sending). Zero observed is not zero risk.
- Include negative trials: background speech immediately after read-back, wrong words, silence/timeout, `Stop`, interruptions, and `Again`.

### 4. Physical Echo Flex + ThirdReality USB Night Light (Gate 3)
- Confirm exact Echo Flex generation, firmware, and owning Amazon account for each lamp.
- Disable ambient light sensor per manufacturer instructions for daytime visibility.
- Verify: quiet ordinary arrival (`yellow`), urgent upgrade (`magenta`), urgent ack downgrade to `yellow` when ordinary notes remain, final ack (`off`), Focus Mode suppression, power/network outage recovery, and rate-limited retries inside Voice Monkey's 200 req/month free tier.

### 5. Echo Show APL & Silk Browser Fallback (Gate 4)
- Confirm exact Echo Show model/generation and widget availability.
- Test on device: `EditText` with soft keyboard visibility, `Review` -> `Deliver`, silent touch read, session timeout recovery, stale `Deliver` rejection, zero private content on idle/home view, and Silk browser fallback across Echo Show, phone, Chromebook, and desktop.

### 6. End-of-Queue Website (After Full Production)
- Build public website at `queuekindly.freedomincluded.org` (deferred until after full production rollout).
- Include plain-language overview, privacy/non-emergency posture, open-source links (`AGPL-3.0-or-later`), and verified links to peer-reviewed studies demonstrating how brief interruptions impose substantial recovery costs and derail people with ADHD (task switching, working memory disruption, and attention residue).
