# Cloudflare Workers + Durable Objects Staging Checklist

This runbook documents the exact staging preparation for QueueKindly's primary High Availability deployment target (`src/cloudflare/worker.mjs`). **Do not provision live resources, bind credentials, route DNS, or accept new terms until the operator explicitly approves each step.**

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

## Synthetic-Only Staging Smoke Test (After Approval & Deploy)

1. Copy `src/cloudflare/wrangler.toml.example` to gitignored `wrangler.toml`, fill non-secret bindings, put secrets via `wrangler secret put`, and deploy synthetic-only staging.
2. Verify `GET /healthz` returns `200 { ok: true }` (no DB dependency).
3. Verify `GET /readyz` returns `200 { ok: true, schemaVersion: 1, store: "cloudflare-do" }`.
4. Verify unsigned `POST /alexa` returns `400` (`missing_cert_url`).
5. Verify `GET /__internal/backup` and `POST /__internal/backup` return `404` externally.
6. Verify Echo Show Silk / mobile browser loads `/login`, `/privacy`, `/terms`, and `/` over trusted HTTPS with strict CSP headers (`media-src 'self' blob:`), send-first layout, and AGPL-3.0-or-later §13 Corresponding Source footer link.
7. Run synthetic OAuth 2.0 Account Linking flow for two separate test accounts (`account-a`, `account-b`) and confirm strict isolation on a shared `deviceId`.
8. Run synthetic voice-memo upload (`MP3`/`M4A`), `Deliver`, `/media/audio/:id` signed Range `206` playback, tamper/expiry `403`, and verify `AudioPlayer.PlaybackFinished` does not auto-acknowledge.
9. Trigger scheduled backup cron once, download the encrypted R2 object, and verify `QK_BACKUP_PASSPHRASE=... node src/server/cli.mjs import-encrypted <file> <temp.sqlite>` restores cleanly.
