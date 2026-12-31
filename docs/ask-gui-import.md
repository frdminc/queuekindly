# ASK Developer Console GUI Import Steps

## Canonical Interaction Model File

- **Use:** [`ask/interaction-model.json`](../ask/interaction-model.json) (includes `WhoAmIIntent`, `UrgentComposeIntent`, `DictateUrgentIntent`, `AMAZON.NavigateHomeIntent`, and terse `AMAZON.SearchQuery` carrier phrases for `"queue kindly"`).
- **Do NOT import:** root `interaction-model.json` (legacy v0.1 offline prototype fixture kept only for `prototype.test.mjs`).

## Step-by-Step GUI Import (Existing Development Skill `"Queue Kindly"`)

Do **not** create another skill. Once the initial default model build finishes on the existing `"Queue Kindly"` skill (`English (US)`, `Custom`, `Provision your own`):

1. Open **Build → Interaction Model → JSON Editor**.
2. Select all existing JSON and replace it with the exact contents of `ask/interaction-model.json` (or drag and drop the file onto the JSON Editor).
3. Verify `"invocationName"` reads `"queue kindly"`.
4. Click **Save Model**, then click **Build Model**.
   - Confirm the build completes with zero errors (especially around `AMAZON.SearchQuery` carrier phrases: `"note says {note}"`, `"message is {note}"`, `"urgent note says {note}"`, `"urgent message is {note}"`, and `AMAZON.NavigateHomeIntent` having `"samples": []`).
5. Open **Build → Interfaces**:
   - Toggle **Alexa Presentation Language** **ON**.
   - Enable standard Echo Show hub viewports (Hub Landscape Small/Medium/Large, Hub Round Small optional) so Echo Show testing supports `RenderDocument` and `EditText`.
   - Click **Save Interfaces**, then click **Build Model** again.
6. **Do NOT enable `AudioPlayer` yet** — Phase 1 covers the STT/TTS + APL text baseline; `AudioPlayer` requires adding `AMAZON.PauseIntent` / `AMAZON.ResumeIntent`, playback event handlers, and resolving the Amazon §11(e) + private voice-memo streaming inquiry first (see [policy-and-acceptance.md](policy-and-acceptance.md)).
7. **STOP before these sections** until explicit approval and the staging HTTPS URL are ready:
   - **Endpoint** (wait for approved staging HTTPS endpoint `/alexa` with CA-trusted TLS)
   - **Account Linking** (wait for approved OAuth client credentials & redirect URIs)
   - **Distribution / Availability / Beta Test** (wait for explicit approval before Beta invites)
   - **Certification / Submission** (wait for Policy §11(e) reply and explicit approval)

## Notes on Real-Device Testing

- Development stage testing reaches only Echo devices registered to and switched to the developer Amazon account.
- Testing *both* adult Amazon Household accounts (with *"Alexa, switch accounts"*) requires Beta Testing invites for both emails once approved (90-day maximum cycle, full OAuth Account Linking supported).
- If any background speech falsely triggers voice `Deliver`, enable `requireTouchConfirm` for that account so Echo Show requires a physical tap on `Deliver`.
