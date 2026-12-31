# Cloudflare Workers + Durable Objects Staging Checklist

This runbook documents the exact staging preparation for QueueKindly's primary High Availability deployment target (`src/cloudflare/worker.mjs`). **Do not provision live resources, bind credentials, route DNS, or accept new terms until the operator explicitly approves each step.**

## Pre-Deploy Decision & Action Matrix

Use this matrix before provisioning anything. Zero items below have been executed yet.

| Category | Exact Item | Current State / Action Needed |
| --- | --- | --- |
| **Operator choices** | Dedicated staging HTTPS subdomain | Pick hostname (e.g., dedicated subdomain with CA-trusted Cloudflare TLS or temporary `*.workers.dev`; do not reuse legacy proxies/self-signed certs). |
| **Operator choices** | Permanent R2 bucket names & retention | Choose final bucket names (**permanent — cannot be renamed**), confirm **Standard** storage class + **Automatic** location, and pick backup lifecycle retention days (e.g., `30 days`). |
| **Operator choices** | `OPERATOR_NAME` & `PRIVACY_CONTACT` | Supply public operator/org label and privacy contact email/URL rendered on `/privacy` and `/terms`. |
| **Operator choices** | Cut 1 interface scope | Start staging with Build #3 (`AudioPlayer` OFF, 16 intents) or immediately toggle `AudioPlayer` ON + import `ask/interaction-model-audioplayer.json` (18 intents). |
| **Operator choices** | Gate 3 Echo Flex lamp adapter | Voice Monkey free tier vs Home Assistant webhook (optional; not needed to clear the `/privacy` Validation fix). |
| **Terms & legal** | Cloudflare R2 terms / PAYG billing awareness | Confirm whether R2 is already enabled; acknowledge Standard free-tier caps, billing-unit rounding, and PAYG overage rates (do not select Infrequent Access). |
| **Terms & legal** | Optional Voice Monkey terms | Accept only if using Voice Monkey for Gate 3 lamp triggers. |
| **Terms & legal** | ASK Export Compliance | Already checked and saved after operator legal confirmation. |
| **Costs** | Workers + DO + R2 Standard + Voice Monkey + ASK Beta | `$0/mo` within free tiers (see table below); PAYG overages and billing-unit rounding apply if caps are exceeded; optional Workers Paid is `$5/mo`. |
| **Software** | `wrangler` CLI | **Missing** on the build host; install a pinned `wrangler` version (or approve running on a designated deploy host) and copy `wrangler.toml.example` -> gitignored `wrangler.toml`. |
| **Credentials** | `CLOUDFLARE_API_TOKEN` scope | Verify least-privilege scopes (`Workers Scripts Edit`, `Workers R2 Storage Edit`, `DNS Edit`) without printing values — or mint a narrow QueueKindly-only deploy token. |
| **Credentials** | Fresh QueueKindly secrets (`wrangler secret put`) | Generate/bind `ASK_SKILL_IDS`, `OAUTH_CLIENTS_JSON`, `BACKUP_PASSPHRASE`, `AUDIO_SIGNING_SECRET`, plus non-secret `PUBLIC_ORIGIN`, `OPERATOR_NAME`, `PRIVACY_CONTACT` (optional `VOICEMONKEY_TOKEN` / `INDICATOR_WEBHOOK_TOKEN`; temporary `>=32`-char `ADMIN_TOKEN` only during DO provisioning/restore, deleted right afterward). |

## Privacy Policy Unknowns Flagged Before Live `/privacy` Publication

- Exact public `OPERATOR_NAME` and `PRIVACY_CONTACT` values to publish.
- Exact `BACKUP_BUCKET` rotation/expiration window (e.g., 30 days) so `/privacy` states a concrete deletion horizon for encrypted backups.
- Whether encrypted R2 snapshots will also be mirrored off-Cloudflare to operator-managed encrypted backups (disclose if enabled).
- Any future external STT transcription provider (must update `/privacy` before enabling).

## Costs & Free-Tier Limits

| Resource | Tier | Cost | Included Limits | Notes |
| --- | --- | --- | --- | --- |
| Cloudflare Workers + SQLite Durable Objects | Workers Free | **$0/mo** | 100,000 requests/day; 100,000 DO requests/day; 13,000 GB-s/day; 5 GB total storage | Typical family traffic (~50–200 req/day) uses <1% of daily caps. |
| Cloudflare R2 — **Standard** storage class (encrypted daily snapshot backups + voice memos) | R2 Standard Free allowance | **$0/mo within allowance** | `10 GB-month` storage; `1M` Class A ops/mo; `10M` Class B ops/mo; `$0` egress (**Infrequent Access is excluded from the free tier**) | Overages (usage rounds up to billing units; egress remains free): Standard storage `$0.0185/GB-month` for new PAYG accounts from Jan 1, 2027 (existing pre-Jan-1 PAYG retains `$0.015/GB-month` until Mar 15, 2027); Class A `$4.50/million`; Class B `$0.36/million`. Prior `$0` dashboard usage is not a guarantee of future cost. Note: WebM/Opus recordings from Chrome/Android require an MP3/AAC encoding or external transcoding decision before `AudioPlayer` streaming (Workers cannot run native `ffmpeg`). |
| Cloudflare Workers Paid (optional future upgrade) | Paid | $5/mo | Monthly pooled limits + higher Time Travel / caps | Not needed for pilot; upgrade only if daily limits are hit. |
| Voice Monkey routine triggers (optional lamp adapter) | Free | $0/mo | 3 triggers, 200 requests/month | Desired-state transitions only (`off`/`yellow`/`urgent`), never polling. |

## Credentials, Terms & Access Changes Needed Before Deploy

1. **Tooling:** Install `wrangler` CLI on the deploy machine (not yet installed in the build environment).
2. **Existing Cloudflare credentials:** Verify (without printing values) that the scoped `CLOUDFLARE_API_TOKEN` has least-privilege permissions for **Workers Scripts Edit**, **Workers R2 Storage Edit** (if using R2), and **DNS Edit** for the approved staging subdomain — otherwise approve creating a dedicated narrow QueueKindly deploy token.
3. **New terms check:** Confirm whether **R2** is already enabled on the Cloudflare account. Enabling R2 for the first time can require accepting Cloudflare's R2 terms and adding a payment method (hold until explicitly approved).
4. **New QueueKindly-scoped secrets (generate fresh; store via `wrangler secret put` — never commit):**
   - `OAUTH_CLIENTS_JSON`: JSON array containing Alexa Account Linking `clientId`, high-entropy `clientSecret`, and exact Amazon `redirectUris`.
   - `BACKUP_PASSPHRASE`: >= 12-character random passphrase for AES-256-GCM snapshot encryption (`queuekindly-backup-v1`). Keep an independent offline recovery copy.
   - `AUDIO_SIGNING_SECRET`: >= 16-character random HMAC secret for short-lived `AudioPlayer` `/media/audio/:id` URLs (required for Echo voice-memo streaming).
   - `ASK_SKILL_IDS`: exact `amzn1.ask.skill.<id>` from the created `"Queue Kindly"` skill.
   - `PUBLIC_ORIGIN`: canonical `https://<approved-domain>` origin (ensures signed `AudioPlayer` URLs always use HTTPS:443).
   - `VOICEMONKEY_TOKEN` / `INDICATOR_WEBHOOK_TOKEN`: optional, only when Gate 3 Echo Flex lamp testing starts.
5. **Optional R2 bucket binding for voice memos:** `AUDIO_BUCKET` (in addition to `BACKUP_BUCKET` for encrypted daily snapshots; pruned automatically on scheduled backup cron for acknowledged memos older than retention while preserving unread memos).
6. **Hostname & TLS:** Choose and approve a dedicated HTTPS subdomain (CA-trusted TLS is automatic on Cloudflare Workers custom domains). Do not reuse legacy proxy credentials or self-signed certificates.
7. **Off-Cloudflare backup copies (optional):** Daily encrypted snapshots written to R2 can be mirrored as passive cold files onto already-backed-up Linux hosts (so no extra VPS is required for HA, and zero split-brain exists).

## `*.workers.dev` vs Dedicated Custom Domain (Staging vs Production)

- **Development / staging (`https://<worker>.<account>.workers.dev`):**
  - Requires **zero custom DNS changes** and serves HTTPS:443 with a Cloudflare-managed wildcard CA certificate (`*.workers.dev`).
  - In ASK **Build → Endpoint**, choose **"My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority"** (not the exact-host option).
  - Can serve `/privacy` and `/terms` to clear the ASK Validation `en-US` Privacy Policy URL check during development/Beta preparation.
  - **Caveat to live-test:** Cloudflare `workers.dev` enables default platform checks (such as Browser Integrity Check) that cannot always be disabled; test live `POST /alexa` and Echo Show Silk loads before relying on it for Beta.
- **Production / public Store release:** migrate to a **dedicated custom domain** (exact hostname route + automatic certificate) so you avoid `workers.dev` default checks and do not publish an account-level `workers.dev` subdomain in the Alexa Skills Store.

## Recommended Dedicated R2 Bucket Settings

Create dedicated private buckets isolated from any existing unrelated bucket. In the Cloudflare R2 **Create bucket** form:

- **Bucket name is permanent** — buckets cannot be renamed after creation, so confirm final names before clicking Create.
- **Location:** choose **Automatic** (optional regional hint, e.g., Eastern North America, only if preferred).
- **Storage class:** choose **Standard** (do **not** choose Infrequent Access, which is excluded from the R2 free tier).
- **Public access:** buckets default to **non-public** — keep Public Access **OFF**.
- **Backup bucket** (e.g., `<app>-backups`): add a Lifecycle Rule expiring objects under `backups/` after the chosen retention window (e.g., `30 days`).
- **Voice-memo audio bucket** (e.g., `<app>-audio`): keep **no short unconditional lifecycle expiration** (the durable `audio_cleanup_queue` drains acknowledged, discarded, replaced, and deleted-user blobs automatically once unreferenced).

## Synthetic-Only Staging Smoke Test (After Approval & Deploy)

1. **Create & bind required R2 buckets and backup cron BEFORE deploying:** create the dedicated private **Standard** R2 backup bucket (and audio bucket for step 8). Copy `src/cloudflare/wrangler.toml.example` to gitignored `wrangler.toml`, fill non-secret bindings, **uncomment and configure `[[r2_buckets]]` (`BACKUP_BUCKET`, plus `AUDIO_BUCKET` if testing voice memos) AND `[triggers] crons = ["17 4 * * *"]`** (otherwise `scheduled()` no-ops and step 9 cannot pass), bind secrets via `wrangler secret put` (`BACKUP_PASSPHRASE`, `AUDIO_SIGNING_SECRET`, `OAUTH_CLIENTS_JSON`, `ASK_SKILL_IDS`), and deploy synthetic-only staging.
2. Verify `GET /healthz` returns `200 { ok: true }` (no DB dependency).
3. Verify `GET /readyz` returns `200 { ok: true, schemaVersion: 1, store: "cloudflare-do" }`.
4. Verify unsigned `POST /alexa` returns `400` (`missing_cert_url`).
5. Verify `GET /__internal/backup`, `POST /__internal/backup`, and `POST /__admin/op` (with `ADMIN_TOKEN` unset) all return `404` externally.
6. Verify Echo Show Silk / mobile browser loads `/login`, `/privacy`, `/terms`, and `/` over trusted HTTPS with strict CSP headers (`media-src 'self' blob:`), send-first layout, and AGPL-3.0-or-later §13 Corresponding Source footer link.
7. **Step 6a — Secure DO account provisioning (required before OAuth step 8):** a fresh Durable Object initializes an empty SQLite schema with **zero principals**, and `src/server/cli.mjs` writes only to a local SQLite file — **not** the remote DO. Provision the two synthetic test accounts (`account-a`, `account-b`) over HTTPS using the temporary admin endpoint:
   - Generate a random `>=32`-character secret and set it temporarily: `wrangler secret put ADMIN_TOKEN`.
   - Call `POST https://<staging-host>/__admin/op` with `Authorization: Bearer <ADMIN_TOKEN>` and JSON actions `{"action":"create_user","handle":"account-a","displayName":"Account A","password":"..."}`, same for `account-b`, then mutual `{"action":"link_contact","ownerHandle":"account-a","contactHandle":"account-b","label":"Account B","setDefault":true}` (and reverse). Alternatively, restore a locally prepared encrypted bundle with `{"action":"import_encrypted","envelope":{...},"replace":true}`.
   - For Gate 3 lamp setup, `/__admin/op` also supports `{"action":"upsert_indicator_target","handle":"account-b","adapter":"voicemonkey","targetName":"mailbox-lamp","config":{"triggers":{"off":"...","yellow":"...","urgent":"..."}}}` and redacted `{"action":"list_indicator_targets","handle":"account-b"}` (keep Voice Monkey and webhook tokens in Worker secrets via `wrangler secret put VOICEMONKEY_TOKEN` / `INDICATOR_WEBHOOK_TOKEN`, never stored in SQLite).
   - Immediately remove the secret with `wrangler secret delete ADMIN_TOKEN` and confirm `POST https://<staging-host>/__admin/op` returns `404` again.
8. Run synthetic OAuth 2.0 Account Linking flow for `account-a` and `account-b` and confirm strict isolation on a shared `deviceId`.
9. Run synthetic voice-memo upload (`MP3`/`M4A`), `Deliver`, `/media/audio/:id` signed Range `206` playback, tamper/expiry `403`, and verify `AudioPlayer.PlaybackFinished` does not auto-acknowledge.
10. Trigger scheduled backup cron once, download the encrypted R2 object, and verify `QK_BACKUP_PASSPHRASE=... node src/server/cli.mjs import-encrypted <file> <temp.sqlite> <temp-audio-dir>` restores both SQLite rows and referenced voice-memo audio bytes cleanly.
