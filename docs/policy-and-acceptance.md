# Policy Gate, Acceptance Gates & Roadmap

## Naming Direction

- Current chosen direction: **Queue Kindly** (spoken invocation candidate: `"queue kindly"`), kept configurable via `SKILL_DISPLAY_NAME` and `ask/interaction-model.json`.
- Availability in the Alexa Skills Store, trademark clearance, and real-device voice recognition remain unverified.
- No Alexa skill creation, submission, publication, or paid service configuration is authorized until explicit approval.

## ASK Policy §11(e) — Draft Support Inquiry (NOT SENT)

Amazon's [Policy Requirements for an Alexa Skill](https://developer.amazon.com/en-US/docs/alexa/custom-skills/policy-requirements-for-an-alexa-skill.html) restrict unmoderated user-generated content (§11(e)). Below is a concise draft inquiry for operator review before sending to Amazon Developer Support:

> **Subject:** Policy §11(e) clarification for private, invite-only asynchronous family messaging skill
>
> Hello Alexa Developer Support,
>
> We are designing **Queue Kindly**, an open-source, asynchronous household messaging skill intended to reduce avoidable interruptions (especially for older adults and people who prefer quiet, queued notes).
>
> Key design properties:
> - **Private & invite-only:** Users can only exchange short text notes (1–500 characters) with explicitly linked, mutually approved contacts via OAuth 2.0 Account Linking. There is no public directory, public feed, broadcasting, or anonymous messaging.
> - **Explicit review & delivery:** Every note is read back verbatim and requires explicit confirmation (`Deliver` or on-screen tap) before queueing. Messages are never auto-read aloud on arrival; recipients listen or read on demand and explicitly mark each note heard.
> - **No emergency claims:** The skill states clearly that it is not a medical or emergency service.
> - **Safety controls:** Users can block voice `Deliver` (touch/web only), suppress indicator lights in Focus Mode, disable urgent alerts completely (opt-in with hourly per-sender rate limits), and revoke account linking or export/delete data at any time.
>
> Question: Under Alexa Skill Policy §11(e) regarding unmoderated user-generated content, is a closed, invite-only, mutually consented household messaging skill eligible for certification and publication with these safeguards, or are additional moderation/reporting/filtering controls required (e.g., automated profanity/abuse filtering and per-contact block/report flows)?
>
> Thank you for clarifying before we finalize our implementation and certification plan.

## Acceptance Gates Before Live Family Pilot

### 1. Synthetic Local & HA Core (Phase 1)
- [x] Dual-target SQLite / Cloudflare Durable Object `SqlStore` contract with transactional writes.
- [x] Official ASK `Signature-256`, `SignatureCertChainUrl`, full X.509 chain, `±150s` timestamp, and `applicationId` verification.
- [x] Household multi-account isolation verified across shared `deviceId` via separate OAuth tokens.
- [x] Voice safety fixes (`FallbackIntent`, `Stop`, `SessionEndedRequest` disarm `Deliver`; end-of-queue clears cursor; `require_touch_confirm` blocks voice `Deliver`).
- [x] Silent Echo Show APL 1.6 touch path (`outputSpeech` and `shouldEndSession` omitted; `datasources.viewData`; `ScrollView` keyboard-safe layout).
- [x] Focus Mode suppression/restore and opted-in rate-limited urgency.
- [x] Indicator outbox retry/backoff without message content or credential leakage.
- [x] Durable restart, SQLite backup/restore, and encrypted snapshot export/import verified.
- [ ] Live Cloudflare Workers/DO/R2 staging smoke test (pending operator approval & domain/TLS).

### 2. Real-Device Acoustic Trial (Gate 2)
- Evaluate candidate phrases (`"queue kindly"` and backups) on physical Echo hardware at realistic distances across:
  - Quiet room
  - TV / conversation background
  - Overlapping household speech / loud ambient noise
- Track separately: first-attempt success rate, missed commands, misrouted commands, and unintended sends.
- Target: **>= 95% first-attempt success** under moderate noise and **zero unintended sends observed** (severe noise must fail safely without sending). Zero observed is not zero risk.
- Include negative trials: background speech immediately after read-back, wrong words, silence/timeout, `Stop`, interruptions, and `Again`. If any false-send occurs, enable `require_touch_confirm` on voice-shared devices.

### 3. Physical Echo Flex + ThirdReality USB Night Light (Gate 3)
- Confirm exact Echo Flex generation, firmware, and owning Amazon account for each lamp.
- Disable ambient light sensor per manufacturer instructions for daytime visibility.
- Verify: quiet ordinary arrival (`yellow`), urgent upgrade (`magenta`), urgent ack downgrade to `yellow` when ordinary notes remain, final ack (`off`), Focus Mode suppression, power/network outage recovery, and rate-limited retries (staying well within Voice Monkey's 200 requests/month free tier).
- Confirm steady cues only by default; test optional brief pulse only if supported and accessible (no strobe).

### 4. Echo Show APL & Silk Browser Fallback (Gate 4)
- Confirm exact Echo Show model/generation and widget availability.
- Test on device: `EditText` with soft keyboard visibility, `Review` -> `Deliver`, silent touch read, session timeout recovery, stale `Deliver` rejection, and zero private content on idle/home view.
- Verify responsive web UI in Echo Show **Silk** browser, Android phone, Chromebook, and desktop (same-origin assets, standard fonts, large touch targets).

### 5. End-of-Queue Website (After Full Production)
- Build public website at `queuekindly.freedomincluded.org` (deferred until after full production rollout).
- Include plain-language overview, privacy/non-emergency posture, open-source links (`AGPL-3.0-or-later`), and verified links to peer-reviewed studies demonstrating how brief interruptions impose substantial recovery costs and derail people with ADHD (task switching, working memory disruption, and attention residue).
