# ASK Developer Console GUI Import Steps

## Canonical Interaction Model Files

- **Phase 1 baseline (current ASK build #3, `AudioPlayer` OFF):** [`ask/interaction-model.json`](../ask/interaction-model.json) — 16 intents, 1 slot (`"queue kindly"`, `WhoAmIIntent`, `UrgentComposeIntent`, `DictateUrgentIntent`, `AMAZON.NavigateHomeIntent`, and terse `AMAZON.SearchQuery` carrier phrases).
- **Phase 2 voice-memo playback (`AudioPlayer` ON, use only when approved):** [`ask/interaction-model-audioplayer.json`](../ask/interaction-model-audioplayer.json) — 18 intents, 1 slot (exact same model plus `AMAZON.PauseIntent` and `AMAZON.ResumeIntent`).
- **Do NOT import:** root `interaction-model.json` (legacy v0.1 offline prototype fixture kept only for `prototype.test.mjs`).

## Current Verified State (Build #5, `AudioPlayer` Dev Manifest Saved — NLU Only)

- Existing Development skill `"Queue Kindly"` (`English (US)`, `Custom`, `Provision your own`).
- **Build #5 passed** (`2026-12-31`, 1:59 PM) with the optional **18-intent** `ask/interaction-model-audioplayer.json` (`AudioPlayer` development interface manifest saved; APL enabled/saved for **Hub Round** and **Landscape Small/Medium/Large**), adding `"play my messages"` and `"play messages"` to `ListenIntent` (omitting bare `"play"` to avoid colliding with `AMAZON.ResumeIntent` or `AgainIntent`; both canonical models stay strictly synchronized across all 16 shared intents).
- **Build #5 Utterance Profiler check (NLU only — NOT a live playback/recording/replay test):**
  - `"play my messages"` → `ListenIntent`
  - `"play messages"` → `ListenIntent`
  - `"listen to messages"` → `ListenIntent`
  - `"again"` → `AgainIntent`
  - `"play again"` → `AgainIntent` *(optional synthetic NLU check; not replay, endpoint, playback, capture, or private-stream compliance evidence)*
  - `"pause"` → `AMAZON.PauseIntent`
  - `"resume"` → `AMAZON.ResumeIntent`
  - `"deliver"` → `DeliverIntent`
  - *(Prior Build #4 baseline had mapped `"play my messages"` to `AMAZON.FallbackIntent`, which triggered this fix.)*
- **Privacy & Compliance saved** (including **Export Compliance** checked following operator legal confirmation; `Purchases: No`, `Shopping Actions: No`, `Personal Information: Yes`, `Children <13: No`, `Advertising: No`).
- **Distribution → Skill Preview saved** with Build #3 text-only development copy, corrected examples, category **`Social - Friends & Family`**, and generic `108x108` / `512x512` placeholder icons. *(Revise copy for voice memos before release; text-only copy is not evidence of Echo capture or deferred automatic playback.)*
- **`Certification > Validation` still reports 1 remaining fix:** a **live `en-US` Privacy Policy URL** (`/privacy` is implemented locally and reconciled to runtime data flows, awaiting approved HTTPS staging domain).
- **Untested / off:** endpoint, Account Linking, Beta, certification submission, publication, live voice-memo playback, Echo/Silk capture, automatic playback, and private-stream compliance remain **untested** and **off**.

### Remaining Unverified Voice & Acoustic Checks
- Background-noise / ambiguous utterances and real-device acoustics remain unverified until hardware trials.

## Step-by-Step Next GUI Checklist (When Operator Approves Each Gate)

Do **not** create another skill.

### A. Optional Voice-Memo Playback Upgrade (When Staging & `AudioPlayer` Are Approved)
1. Open **Build → Interfaces** and toggle **AudioPlayer** **ON**. Click **Save Interfaces**.
2. Open **Build → Interaction Model → JSON Editor**, replace with [`ask/interaction-model-audioplayer.json`](../ask/interaction-model-audioplayer.json) (verify 18 intents including `AMAZON.PauseIntent` and `AMAZON.ResumeIntent`, `"invocationName": "queue kindly"`), click **Save Model**, then **Build Model**.

### B. Endpoint & Account Linking (Requires Approved HTTPS:443 Staging URL & Secrets)
3. Open **Build → Endpoint**: select **HTTPS**, enter `https://<approved-domain>/alexa`, select wildcard/CA-trusted cert option, and save.
4. Open **Build → Account Linking**:
   - Auth Code Grant
   - Authorization URI: `https://<approved-domain>/oauth/authorize`
   - Access Token URI: `https://<approved-domain>/oauth/token`
   - Client ID & Client Secret matching `OAUTH_CLIENTS_JSON`
   - Copy Amazon's exact redirect URIs into `OAUTH_CLIENTS_JSON` before testing.

### C. Beta Testing Path (No Certification Required)
5. Open **Distribution → Skill Preview**: fill required fields (summary, description, example phrases, `108x108` and `512x512` icons, **Privacy Policy URL** `https://<approved-domain>/privacy`, **Terms of Use URL** `https://<approved-domain>/terms`). Both pages are served directly by QueueKindly.
6. Run **Certification → Validation** and resolve any blocking validation items.
7. Enable **Distribution → Availability → Beta Test** (90-day cycle max, up to 500 testers). **Note:** Amazon no longer emails testers automatically — manually share the Beta invite link with each invited adult household account.

### D. Formal Publication (Separate Hold — Do NOT Start Without Explicit Approval)
8. **Certification → Submission** after Validation (choose *certify and publish now* or *certify now and publish later*; a later publish date triggers another review).

## Notes on Real-Device Testing

- Development stage testing reaches only Echo devices registered to and switched to the developer Amazon account.
- Testing *both* adult Amazon Household accounts (with *"Alexa, switch accounts"*) requires Beta Testing invites for both accounts once approved (90-day maximum cycle, full OAuth Account Linking supported).
- Beta/Validation passage does **not** prove raw Echo mic capture, Silk `getUserMedia`, or automatic deferred playback support.
- If any background speech falsely triggers voice `Deliver`, enable `requireTouchConfirm` for that account so Echo Show requires a physical tap on `Deliver`.
