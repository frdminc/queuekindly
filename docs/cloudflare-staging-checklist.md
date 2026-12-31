# Cloudflare Workers + Durable Objects Staging Checklist

This runbook documents the exact staging preparation for QueueKindly's primary High Availability deployment target (`src/cloudflare/worker.mjs`). **Do not provision live resources, bind credentials, route DNS, or accept new terms until the operator explicitly approves each step.**

## Pre-Deploy Decision & Action Matrix

Use this matrix before provisioning anything. Zero items below have been executed yet.

| Category | Exact Item | Current State / Action Needed |
| --- | --- | --- |
| **Operator choices** | Dedicated staging HTTPS subdomain | Pick hostname (e.g., dedicated subdomain with CA-trusted Cloudflare TLS; do not reuse legacy proxies/self-signed certs). |
| **Operator choices** | `OPERATOR_NAME` & `PRIVACY_CONTACT` | Supply public operator/org label and privacy contact email/URL rendered on `/privacy` and `/terms`. |
| **Operator choices** | R2 encrypted backup lifecycle retention | Pick retention days (e.g., 30 days) for `BACKUP_BUCKET` lifecycle rule so deleted records expire from backups predictably. |
| **Operator choices** | Cut 1 interface scope | Start staging with Build #3 (`AudioPlayer` OFF, 16 intents) or immediately toggle `AudioPlayer` ON + import `ask/interaction-model-audioplayer.json` (18 intents). |
| **Operator choices** | Gate 3 Echo Flex lamp adapter | Voice Monkey free tier vs Home Assistant webhook (optional; not needed to clear the `/privacy` Validation fix). |
| **Terms & legal** | Cloudflare R2 activation terms / payment method | Check whether R2 is already enabled; first-time enablement may require accepting R2 terms and adding a payment method on file. |
| **Terms & legal** | Optional Voice Monkey terms | Accept only if using Voice Monkey for Gate 3 lamp triggers. |
| **Terms & legal** | ASK Export Compliance | Already checked and saved after operator legal confirmation. |
| **Costs** | Workers + DO + R2 + Voice Monkey + ASK Beta | `$0/mo` within free tiers (see table below); optional Workers Paid is `$5/mo` only if daily caps are hit. |
| **Software** | `wrangler` CLI | **Missing** on the build host; install a pinned `wrangler` version (or approve running on a designated deploy host) and copy `wrangler.toml.example` -> gitignored `wrangler.toml`. |
| **Credentials** | `CLOUDFLARE_API_TOKEN` scope | Verify least-privilege scopes (`Workers Scripts Edit`, `Workers R2 Storage Edit`, `DNS Edit`) without printing values — or mint a narrow QueueKindly-only deploy token. |
| **Credentials** | Fresh QueueKindly secrets (`wrangler secret put`) | Generate/bind `ASK_SKILL_IDS`, `OAUTH_CLIENTS_JSON`, `BACKUP_PASSPHRASE`, `AUDIO_SIGNING_SECRET`, plus non-secret `PUBLIC_ORIGIN`, `OPERATOR_NAME`, `PRIVACY_CONTACT` (optional `VOICEMONKEY_TOKEN` / `INDICATOR_WEBHOOK_TOKEN`). |

## Privacy Policy Unknowns Flagged Before Live `/privacy` Publication

- Exact public `OPERATOR_NAME` and `PRIVACY_CONTACT` values to publish.
- Exact `BACKUP_BUCKET` rotation/expiration window (e.g., 30 days) so `/privacy` states a concrete deletion horizon for encrypted backups.
- Whether encrypted R2 snapshots will also be mirrored off-Cloudflare to operator-managed encrypted backups (disclose if enabled).
- Any future external STT transcription provider (must update `/privacy` before enabling).

## Costs & Free-Tier Limits

| Resource | Tier | Cost | Included Limits | Notes |
| --- | --- | --- | --- | --- |
| Cloudflare Workers + SQLite Durable Objects | Workers Free | **$0/mo** | 100,000 requests/day; 100,000 DO requests/day; 13,000 GB-s/day; 5 GB total storage | Typical family traffic (~50–200 req/day) uses <1% of daily caps. |
| Cloudflare R2 (encrypted daily snapshot backups + future Phase 2 voice memos) | R2 Free allowance | **$0/mo** | 10 GB storage/mo; 1M Class A ops/mo; 10M Class B ops/mo; $0 egress | Cloudflare may require a payment method on file to activate R2 even within free tier — confirm before enabling. Note: Phase 2 voice memos recorded as WebM/Opus on Chrome/Android require an MP3/AAC encoding or external transcoding decision before `AudioPlayer` streaming (Workers cannot run native `ffmpeg`). |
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

Create dedicated private buckets isolated from any existing unrelated bucket:

- **Backup bucket** (e.g., `<app>-backups`): Public Access **OFF**; Lifecycle Rule expiring objects under `backups/` after the chosen retention window (e.g., `30 days`).
- **Voice-memo audio bucket** (e.g., `<app>-audio`): Public Access **OFF**; **no short unconditional lifecycle expiration** (application pruning deletes only acknowledged blobs older than retention while preserving unread memos and shared household-announce blobs).

## Synthetic-Only Staging Smoke Test (After Approval & Deploy)

1. Copy `src/cloudflare/wrangler.toml.example` to gitignored `wrangler.toml`, fill non-secret bindings, put secrets via `wrangler secret put`, and deploy synthetic-only staging.
2. Verify `GET /healthz` returns `200 { ok: true }` (no DB dependency).
3. Verify `GET /readyz` returns `200 { ok: true, schemaVersion: 1, store: "cloudflare-do" }`.
4. Verify unsigned `POST /alexa` returns `400` (`missing_cert_url`).
5. Verify `GET /__internal/backup` and `POST /__internal/backup` return `404` externally.
6. Verify Echo Show Silk / mobile browser loads `/login`, `/privacy`, `/terms`, and `/` over trusted HTTPS with strict CSP headers (`media-src 'self' blob:`), send-first layout, and AGPL-3.0-or-later §13 Corresponding Source footer link.
7. Run synthetic OAuth 2.0 Account Linking flow for two separate test accounts (`account-a`, `account-b`) and confirm strict isolation on a shared `deviceId`.
8. Run synthetic voice-memo upload (`MP3`/`M4A`), `Deliver`, `/media/audio/:id` signed Range `206` playback, tamper/expiry `403`, and verify `AudioPlayer.PlaybackFinished` does not auto-acknowledge.
9. Trigger scheduled backup cron once, download the encrypted R2 object, and verify `QK_BACKUP_PASSPHRASE=... node src/server/cli.mjs import-encrypted <file> <temp.sqlite> <temp-audio-dir>` restores both SQLite rows and referenced voice-memo audio bytes cleanly.
