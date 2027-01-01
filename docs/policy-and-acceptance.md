# Policy Gate, Voice-Memo Feasibility, Acceptance Gates & Roadmap

## Core Product Requirement & V1 Delivery Choice (Option A Confirmed)

- **Prior baseline requirement** (2026-12-31 handoff & v0.1 `README.md` at `0c2839c`): normal arrival is **silent** (no spoken content or automatic readout; steady lamp and/or count cue only); the recipient pulls messages on demand and explicitly marks each heard; urgent notifications require explicit opt-in.
- **Corrected requirement** (operator, 2026-12-31): *"Users should be able to exchange voice memos, although they can also use TTS and STT. The main function is to act like a queued Alexa announce."*
- **V1 delivery choice confirmed (`2026-12-31` — Option A):**
  - **Selected for V1 — Option A — Silent arrival + recipient-pulled voice-memo and text playback on demand** (preserves the non-interrupting arrival invariant, fits stock Alexa devices, and requires explicit `Mark heard` acknowledgement).
  - **Out of V1 scope — Option B — Deferred/scheduled or Focus-Mode-release automatic spoken playback** (still faces unverified Alexa platform and policy constraints for private memos; optional scheduled queue drain is planned for **V1.5** after V1 staging and Gates 2–4 real-device testing, with the stock-Echo playback adapter explicitly left open — see [§6 below](#6-v15-scheduled-queue-drain-planned--after-v1-staging--gates-24)).
- Phase 1 implements the **silent-arrival, recipient-pulled STT/TTS + APL text baseline** plus local voice-memo / `AudioPlayer` core (not yet verified live on hardware). Do not claim Option B automatic playback is supported.

## Naming Direction, Current ASK Skill State & Beta/Certification Rules

- Current chosen direction: **Queue Kindly** (spoken invocation candidate: `"queue kindly"`), kept configurable via `SKILL_DISPLAY_NAME` and `ask/interaction-model.json`.
- Amazon US Alexa Skills search returned no results for `"Queue Kindly"`, which does **not** prove invocation availability, trademark clearance, or real-device recognition.
- Existing Development skill `"Queue Kindly"` (`English (US)`, `Custom`, `Provision your own`) has APL enabled/saved for Hub Round and Landscape Small/Medium/Large, the optional **`AudioPlayer` development interface manifest saved**, and the **18-intent `ask/interaction-model-audioplayer.json` built as Build #5** (`2026-12-31`, 1:59 PM; adds `"play my messages"` and `"play messages"` to `ListenIntent`, omitting bare `"play"`). **Build #5 Utterance Profiler (NLU only):** `"play my messages"`, `"play messages"`, and `"listen to messages"` → `ListenIntent`; `"again"` → `AgainIntent`; `"pause"` → `AMAZON.PauseIntent`; `"resume"` → `AMAZON.ResumeIntent`; `"deliver"` → `DeliverIntent`. *(Local canonical model patch remains uncommitted/unpushed.)* **Voice-memo playback, Echo/Silk capture, automatic playback, and private-stream compliance remain untested, and no endpoint is configured.**
- **ASK Validation, P&C & Skill Preview state (2026-12-31):**
  - **Privacy & Compliance saved:** following operator legal confirmation, **Export Compliance** is checked and saved, alongside `Purchases: No`, `Shopping Actions: No`, `Personal Information: Yes`, `Children <13: No`, and `Advertising: No`.
  - **Distribution → Skill Preview saved:** complete Build #3 text-only development copy, corrected verbatim example phrases, category **`Social - Friends & Family`**, and generic `108x108` / `512x512` placeholder icons. **Note:** the saved text-only copy must be revised for voice memos before release and is **not** evidence of Echo raw mic capture or deferred automatic playback.
  - **`Certification > Validation` now reports 1 remaining fix:** a **live `en-US` Privacy Policy URL** (already implemented at `/privacy` and reconciled to code data flows; pending approved staging HTTPS domain and operator/contact configuration).
  - No endpoint, Account Linking, simulator/device playback/recording test, private-stream compliance check, Beta, Certification submission, publication, or Support inquiry has been performed.
- **Beta Testing vs Formal Certification (Amazon docs verified 2026-12-31):**
  - **No certification is required to start a Beta**, although the build and required Distribution fields must be complete and **Certification → Validation** must pass.
  - **Amazon no longer emails testers automatically**; the operator shares the Beta invite link manually with each invited Amazon account.
  - Beta testing is time-limited (90-day cycle) and **not** a permanent distribution route.
  - **Formal release review** is **Certification → Submission** after validation, offering either *certify and publish now* or *certify now and publish later* (a later publish date triggers another review).
  - **Honesty invariant:** Passing Validation or starting a Beta is **not** proof of raw Echo microphone capture, Echo Show Silk `getUserMedia` support, or automatic deferred playback support.

## Voice Memo ("Queued Alexa Announce") Platform Feasibility & Open Questions

### Verified Constraints vs Unverified Areas

1. **Raw Echo microphone capture via ASK custom skills (UNVERIFIED — no official capture API documented):** Amazon's [Request and Response JSON Reference](https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-and-response-json-reference.html) documents intent/text JSON request types (e.g., `AMAZON.SearchQuery`) and does not document a public raw-audio recording API for custom skills. Older community answers report raw mic audio is unavailable, **but current authoritative Amazon confirmation is unverified**. We treat off-Echo companion recording (phone/tablet/Chromebook/desktop) as the conservative fallback while asking Amazon directly in the unsent support draft below. Native Alexa Announcements and native Alexa Messaging expose no documented public third-party queueing API.
2. **Echo Show Silk browser microphone capture (device-specific and UNVERIFIED):** `getUserMedia` / `MediaRecorder` availability in Silk varies across Fire OS versions and Echo Show generations (with historical restrictions reported in community forums). Treat Silk mic capture as **device-specific and unverified** until tested on the exact physical Echo Show model.
3. **SSML `<audio>` is prohibited for private user voice memos:** Amazon's [SSML Reference](https://developer.amazon.com/en-US/docs/alexa/custom-skills/speech-synthesis-markup-language-ssml-reference.html) explicitly states that MP3 files used in `<audio>` tags *"must not contain any customer-specific or other sensitive information."* QueueKindly must **not** use SSML `<audio>` to play private voice memos.
4. **Alexa Reminders are unsuitable for queued voice memos:** Amazon's [Alexa Reminders Guidelines for Usage](https://developer.amazon.com/en-US/docs/alexa/smapi/alexa-reminders-guidelines-for-usage.html) treat reminders as prearranged spoken messages at a specific time requiring informed consent each time a reminder is created, and state reminder text should not include personally identifiable or sensitive information on shared devices or unsolicited content unrelated to the consented reminder. QueueKindly will **not** use Reminders to announce queued voice memos.
5. **Proactive Events (`AMAZON.MessageAlert.Activated`) are a metadata-only alert candidate (NOT auto-announce or memo playback):** Amazon's [About Proactive Events](https://developer.amazon.com/en-US/docs/alexa/smapi/proactive-events.html) and [Schemas for Proactive Events](https://developer.amazon.com/en-US/docs/alexa/smapi/schemas-for-proactive-events.html) define `AMAZON.MessageAlert.Activated` with count/status/creator metadata only (never memo content), require explicit opt-in notifications, and enforce a per-customer 24-hour rate limit. This is only a candidate secondary alert cue — **not** proof of automatic announce or voice-memo playback — and a notification read event must never clear QueueKindly state.
6. **`AudioPlayer` (`AudioPlayer.Play`) is the candidate Echo playback path (unverified for private memos pending Amazon response & device test):**
   - Official [AudioPlayer Interface Reference](https://developer.amazon.com/en-US/docs/alexa/custom-skills/audioplayer-interface-reference.html) supports `AAC/MP4` (`.m4a`), `MP3`, and `HLS` (16–384 kbps) over CA-trusted HTTPS:443 with no custom request headers (requiring short-lived, signed HTTPS URLs, e.g. HMAC-signed R2/Worker proxy URLs with `Cache-Control: no-store`).
   - Do **not** assume `AudioPlayer` is exempt from privacy/UGC policy requirements until Amazon answers the inquiry below.
   - Trade-offs: starting playback ends the active voice session (`shouldEndSession: true`); requires `AMAZON.PauseIntent` & `AMAZON.ResumeIntent` plus `PlaybackStarted`/`PlaybackFinished`/`PlaybackStopped`/`PlaybackFailed` handlers; `PlaybackFinished` must **never** auto-acknowledge a memo (explicit `Mark heard` remains mandatory).
7. **Custom Triggers for Alexa Routines (developer preview; availability UNVERIFIED; NOT proof of dynamic private-memo playback):** Amazon's [Introduction to Custom Trigger for Routines](https://developer.amazon.com/en-US/docs/alexa/routines/introduction-to-custom-trigger-for-routines.html) describes custom triggers as a developer preview and invites developers who have already published a skill to contact Amazon. Availability to this unpublished skill is **unverified**. Custom triggers fire **customer-preconfigured routine actions** (making them only a potential future indicator/lamp alternative once published and approved), **not** proof of dynamic private voice-memo playback or policy compliance.

### Open Architectural Questions (Before Phase 2 Voice-Memo Implementation)

1. **Silent recipient-pulled vs deferred auto-announce (Resolved for V1: Option A):** operator confirmed **Option A** on `2026-12-31` — silent arrival (lamp/count cue only) + recipient-pulled voice-memo and text playback on demand. Option B remains out of V1 scope and unverified on Alexa.
2. **Echo-only sender asymmetry (if ASK cannot capture raw Echo mic audio):** If an older household member only speaks to a stock Echo (no phone/tablet handy), is *receive real voice memos on Echo + reply via Alexa STT/TTS (or Echo Show typing)* acceptable, or should we also add a one-tap web/companion recorder or dial-in voicemail bridge?
3. **Audio format / transcoding:** Chrome/Android `MediaRecorder` typically outputs WebM/Opus (not listed in `AudioPlayer` formats), while Safari/iOS outputs AAC/MP4 (`.m4a`, supported by `AudioPlayer`). Phase 2 must choose between client-side MP3/AAC encoding in the browser vs an external transcoding worker (Cloudflare Workers cannot run native `ffmpeg` directly).
4. **Optional STT transcription of voice memos:** Helpful for silent reading on Echo Show / web UI, accessibility, and automated safety screening if required by §11(e). Decide whether transcription is opt-in and where it runs (cost & privacy).
5. **Object-store retention & encryption:** Store voice-memo blobs in Cloudflare R2 (metadata already modeled on `messages` and `drafts` via `kind`, `audio_key`, `audio_mime`, `audio_duration_ms`, `transcript`) with bounded TTL after acknowledgement and verified deletion on export/account removal.

## Actual Mandatory Prerequisites & Concrete Next GUI Steps (Beta Path)

Per operator preference, we advance local implementation, tests, and staging readiness rather than waiting on broad hypothetical policy inquiries. The long Support inquiry draft below is retained only as an **archived unsent reference**.

### Mandatory Prerequisites Before Enabling Beta
1. **Approved staging HTTPS:443 endpoint** with CA-trusted TLS (e.g., Cloudflare Workers + DO + R2 per [cloudflare-staging-checklist.md](cloudflare-staging-checklist.md)).
2. **Fresh QueueKindly-scoped secrets:** `OAUTH_CLIENTS_JSON`, `BACKUP_PASSPHRASE`, `ASK_SKILL_IDS`, and `AUDIO_SIGNING_SECRET` (plus optional `PUBLIC_ORIGIN` and `AUDIO_BUCKET` R2 binding for voice memos).
3. **Optional Echo `AudioPlayer` playback upgrade (when approved):** toggle `AudioPlayer` ON in ASK Build → Interfaces, import [`ask/interaction-model-audioplayer.json`](../ask/interaction-model-audioplayer.json) (18 intents adding `AMAZON.PauseIntent` and `AMAZON.ResumeIntent`), and rebuild.
4. **Account Linking fields:** configure Authorization URI (`/oauth/authorize`), Access Token URI (`/oauth/token`), client ID/secret, and Amazon redirect URIs.
5. **Required Distribution fields:** skill description, example phrases, `108x108` and `512x512` icons, public Privacy Policy URL (`/privacy`), and Terms of Use URL (`/terms`) — `/privacy` and `/terms` are already served by the app router.
6. **Certification → Validation** must pass with zero blocking errors.
7. **Manual Beta link distribution:** once Beta starts, manually share the invite link with each invited household Amazon account (Amazon no longer emails testers automatically).

### Separate Formal Publication Gate (NOT Started)
- **Certification → Submission** after Validation (certify & publish now, or certify now & publish later — a later publish date triggers another review), plus any Amazon §11(e) review feedback that arises during certification.

## Archived Support Inquiry Draft (UNSENT REFERENCE — Not Blocking Local Work or Beta Prep)

Amazon's [Policy Requirements for an Alexa Skill](https://developer.amazon.com/en-US/docs/alexa/custom-skills/policy-requirements-for-an-alexa-skill.html) restrict unmoderated user-generated content (§11(e)). Below is the revised draft inquiry for operator review before sending to Amazon Developer Support:

> **Subject:** Policy §11(e), voice capture, AudioPlayer, and deferred-playback clarification for private, invite-only household skill
>
> Hello Alexa Developer Support,
>
> We are designing **Queue Kindly**, an open-source, asynchronous household messaging skill intended to work like a **queued alternative to live Alexa Announcements** (reducing avoidable interruptions for older adults and people who prefer quiet, controlled review).
>
> Intended functionality:
> - **Private & invite-only:** Mutually consented contacts linked via OAuth 2.0 Account Linking exchange short **voice memos** and **text notes** (via Alexa STT/TTS or Echo Show typing). There is no public directory, public feed, broadcasting, or anonymous messaging.
> - **Queued delivery & explicit acknowledgement:** Our baseline design uses silent arrival with recipient-pulled on-demand playback, and we are separately evaluating whether deferred automatic playback is supported and certifiable before deciding between the two. Arrivals do not use Alexa Reminders (consistent with the Reminders Guidelines for shared devices and informed consent). Recipients explicitly acknowledge each item (`Mark heard`). Any optional secondary alert (such as `AMAZON.MessageAlert.Activated` Proactive Events) would carry opt-in metadata/count only, never memo content.
> - **No SSML `<audio>` for private memos:** Because the SSML Reference states `<audio>` MP3 files must not contain customer-specific or sensitive information, we plan **not** to use SSML `<audio>` for user voice memos.
> - **Explicit review & safety controls:** Text notes require verbatim read-back and explicit confirmation (`Deliver` or screen tap). Users can block voice `Deliver` (touch/web only), suppress indicator lights in Focus Mode, disable urgent alerts completely (opt-in with hourly per-sender rate limits), block contacts, and revoke account linking or delete data. The skill states clearly that it is not a medical or emergency service.
>
> Questions before we finalize implementation and certification design:
> 1. **Direct voice-memo capture on Echo:** Does Alexa Skills Kit currently provide any supported, certifiable mechanism for a custom skill to capture or record user voice-memo audio directly from an Echo device microphone, or is off-Echo authenticated companion recording (web/mobile client) required?
> 2. **Policy §11(e) (UGC):** Under Alexa Skill Policy §11(e) regarding unmoderated user-generated content, is a closed, invite-only, mutually consented household skill supporting **both private voice memos and text notes** eligible for certification and publication? If so, what moderation, automated filtering (text/audio), reporting, or blocking controls are required?
> 3. **On-demand `AudioPlayer` for private voice memos:** For recipient-pulled on-demand playback, is streaming private user-recorded voice memos via the **`AudioPlayer` interface** over **short-lived, HMAC-signed HTTPS:443 URLs** (`Cache-Control: no-store`, CA-trusted TLS, no public listing) permitted under Amazon's AudioPlayer and privacy policies?
> 4. **Deferred automatic playback (unselected candidate — evidence check before deciding):** We are weighing silent arrival with recipient-pulled playback against deferred automatic playback (for example, automatically playing queued private messages at a scheduled release time or when a user exits Focus Mode). Without assuming it is selected, does ASK currently provide any supported, certifiable mechanism for deferred automatic playback of queued private voice memos or text notes on Echo devices?
> 5. **Certification / Account Linking:** Are there additional certification or Account Linking test requirements for a private invite-only household messaging skill?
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

### 2. Local Voice-Memo & `AudioPlayer` Core (Implemented Locally — Echo Capture & Auto-Announce Remain Unproven)
- [x] Portable `AudioStore` contract (`memory`, local atomic `fs`, Cloudflare `r2`) with magic-byte sniffing (`MP3`, `M4A/MP4`, `WebM`, `Ogg`, `WAV`), `2 MiB` cap, and principal-scoped `audioKey` ownership enforcement.
- [x] Short-lived HMAC-signed HTTPS:443 URLs (`/media/audio/:id`, `Range` `206`/`416`, `Cache-Control: no-store`, `nosniff`) plus session-authenticated `/api/drafts/audio` and `/api/messages/:id/audio` (never auto-acknowledge).
- [x] ASK `AudioPlayer.Play` directive (never SSML `<audio>`), `AMAZON.PauseIntent`/`AMAZON.ResumeIntent` (`ask/interaction-model-audioplayer.json`, 18 intents), `AudioPlayer.*` no-auto-ack handlers, `PlaybackController.*` directive-only handlers, and cross-account token replay protection.
- [x] Public `/privacy` and `/terms` pages (Distribution/Validation prerequisites) and web UI voice-memo upload + feature-detected `MediaRecorder` compose.
- [x] Orphan draft blob cleanup on overwrite/cancel and `pruneExpired()` deletion of acknowledged audio blobs (unread memos and shared household-announce blobs preserved while any copy remains referenced).
- [x] Multi-recipient household queued announce (`recipientId: 'all'` / `draft_recipients` sharing one `audioKey` across independent recipient rows), optional `X-QK-Transcript` header/export, Echo Show APL `Play memo` touch action (silent launch of `AudioPlayer.Play`, never auto-acks), and voice `MarkHeardIntent` remaining-count readback.
- [ ] Confirm silent recipient-pulled vs deferred auto-announce delivery choice.
- [ ] Choose browser audio format / transcoding strategy (`WebM/Opus` -> `MP3`/`AAC/M4A` for Chrome/Android Echo playback).
- [ ] Optional opt-in transcription for accessibility / silent Echo Show reading.
- [ ] Hardware-test Echo Show Silk browser `getUserMedia` / `MediaRecorder` availability on the exact target device.
- [ ] Verify Echo `AudioPlayer.Play` streaming over real CA-trusted HTTPS:443 staging once approved.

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

### 6. V1.5 Scheduled Queue Drain (Planned — After V1 Staging & Gates 2–4)

- **Timing:** Planned for **V1.5**, right after V1 synthetic Cloudflare staging and Gates 2–4 (Echo acoustic trial, Echo Flex lamp, and Echo Show APL/Silk) acceptance pass, keeping V1 staging unblocked.
- **User-configurable drain schedule (opt-in, off by default):**
  - Per-user **permanent** recurring drain times evaluated in the user's configured IANA timezone.
  - Per-user **temporary** one-time or expiring overrides (for example, drain once at a chosen time today, or skip the next scheduled drain) without modifying permanent defaults.
- **User-configurable repeat policy (temporary or permanent):**
  - When a drain window fires and unacknowledged messages exist, attempts repeat every **15 minutes** until acknowledged, defaulting to **4 repeats** (`15 min × 4`).
  - Both the **repeat interval** and the **repeat count** are user-settable on a **temporary** (next window / expiring override) or **permanent** basis.
- **Safety & durability invariants:**
  - Explicit `Mark heard` acknowledgement immediately stops further repeats in that drain window.
  - Reaching the repeat limit stops further attempts cleanly without ever auto-acknowledging, silencing permanently, or deleting unseen items.
  - Durable `SqlStore` schedule and attempt state driven by Cloudflare Durable Object Alarms (with Node timer parity), idempotent per-window attempt keys, and explicit Focus Mode precedence rules (defined at V1.5 implementation time).
- **Stock-Echo multi-device playback adapter (OPEN):**
  - Explicitly left **open** until after Gates 2–4 real-device Echo/Show testing and/or Amazon Developer Support clarification.
  - Verified stock-Alexa constraints remain unchanged: no documented public ASK API pushes unsolicited private audio or TTS across all Echo devices on a schedule; SSML `<audio>` forbids customer-specific/sensitive information; Reminders forbid sensitive or unsolicited content on shared devices; Proactive Events (`AMAZON.MessageAlert.Activated`) carry metadata/count only.
  - Candidate adapters to evaluate at V1.5 kickoff: (1) privacy-first hybrid — auto-play audio/TTS in open Web/Silk clients plus a content-free Echo cue (lamp/Proactive alert or static routine); (2) strict zero-third-party-content — Web/Silk auto-play plus lamp/Proactive cue only; or (3) opt-in third-party Alexa Routine/Announcement bridge (weighing privacy, cost, and reliability trade-offs).

### 7. End-of-Queue Website (After Full Production)

- Build the public website at **`queuekindly.freedomincluded.org`** (using the repository name with dashes removed; deferred until after full production rollout).
- Include:
  - Plain-language overview, privacy/non-emergency posture, and open-source links (`AGPL-3.0-or-later`).
  - **Plain-language (ELI5-style) instructions** for non-technical users and older adults: short active-voice sentences (20 words or fewer), one idea per sentence, consistent terms, literal wording, condition-first steps, one everyday analogy plus where it breaks, causal steps, and a short term map — clear without condescension.
  - Verified links to peer-reviewed studies demonstrating how brief interruptions impose substantial recovery costs and derail people with ADHD (task switching, working memory disruption, and attention residue).
  - **Project donate link** (target URL confirmed by the operator before publication) and **optional AI-token donation evaluation** (such as [Buy Me a Tokens](https://buymeatokens.com/)), subject to explicit operator review of terms, privacy, fees, and security before any signup or linking.
