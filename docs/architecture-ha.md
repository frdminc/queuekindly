# QueueKindly Architecture & High Availability

If it can wait, queue it. QueueKindly aims to work like a **queued alternative to live Alexa Announcements**: invited household members should be able to exchange **voice memos** (Phase 2, pending Amazon policy/capture/`AudioPlayer` clarification) as well as **STT/TTS text notes** (Phase 1 baseline). Note: whether *"queued Alexa announce"* means silent recipient-pulled playback (the prior baseline requirement) or deferred/Focus-Mode-release automatic spoken playback is an open product decision tracked in [policy-and-acceptance.md](policy-and-acceptance.md).

## Implemented Core vs Unproven Platform Areas

- **Implemented locally (Node.js + Cloudflare Workers/DO/R2 ready):**
  - Transactional text/STT/TTS messaging (`kind = 'text'`) and **voice-memo** queue support (`kind = 'voice_memo'`), APL 1.6 silent Echo Show screens, Household OAuth + PKCE, official ASK `Signature-256` verification, Focus Mode, opted-in rate-limited urgency, indicator outbox, Silk/web UI with `/privacy` & `/terms`, and feature-detected `MediaRecorder` / audio file upload.
  - Portable `AudioStore` (`memory`, atomic local `fs`, Cloudflare `r2`) with magic-byte sniffing (`MP3`, `M4A/MP4`, `WebM`, `Ogg`, `WAV`, `2 MiB` cap), principal-scoped `audioKey` ownership enforcement, orphan draft cleanup, and retention pruning of acknowledged blobs (unread memos preserved).
  - Short-lived HMAC-signed HTTPS:443 streaming (`/media/audio/:id`, single-range `206`/`416`, `Cache-Control: no-store`, `nosniff`), session-authenticated web audio routes (`/api/drafts/audio`, `/api/messages/:id/audio`), ASK `AudioPlayer.Play` (never SSML `<audio>`), `AMAZON.PauseIntent`/`AMAZON.ResumeIntent` (`ask/interaction-model-audioplayer.json`), `AudioPlayer.*` no-auto-ack handlers, and `PlaybackController.*` directive-only handlers with cross-account token replay blocking.
- **Still unverified / unproven (never assume from Beta/Validation rules):**
  - Direct raw Echo microphone capture via ASK has no documented public API in the Request/Response JSON Reference (unverified); off-Echo web/mobile recording or audio upload is the implemented path.
  - Echo Show Silk `getUserMedia` / `MediaRecorder` is device-specific and unverified (UI degrades gracefully).
  - Deferred/Focus-Mode-release automatic spoken playback (Option B vs Option A silent recipient-pulled) is unverified and unresolved.
  - Chrome/Android `WebM/Opus` -> `MP3`/`AAC` transcoding for Echo `AudioPlayer` remains an open choice (Workers cannot run native `ffmpeg`; web playback works directly).
  - Proactive Events (`AMAZON.MessageAlert.Activated`) is only an opt-in metadata/count alert candidate (24h limit, no memo content). Amazon's [Custom Triggers for Routines](https://developer.amazon.com/en-US/docs/alexa/routines/introduction-to-custom-trigger-for-routines.html) are a developer preview inviting published-skill developers to contact Amazon (availability to this unpublished skill is unverified; customer-preconfigured routine actions only, not dynamic private-memo playback). See [policy-and-acceptance.md](policy-and-acceptance.md).

## Dual-Target Storage & HA Design

QueueKindly keeps its domain logic, ASK voice/APL handler, OAuth 2.0 server, indicator outbox, and Echo Show Silk/web UI inside portable, zero-runtime-dependency ES modules (`src/core/`). Storage sits behind a tiny synchronous transactional `SqlStore` interface (`exec`, `get`, `all`, `run`, `transaction`, `close`) with two implementations:

1. **Primary HA target — Cloudflare Workers + SQLite-backed Durable Objects (`src/cloudflare/worker.mjs`):**
   - Single-writer Durable Object SQLite (`QueueKindlyVault`) eliminates split-brain by construction and removes dependence on any single VPS, reboot window, or background workload.
   - Fits comfortably inside Alexa's 8-second endpoint timeout.
   - Durable Object Alarms drive indicator outbox retries with exponential backoff.
   - Daily cron trigger exports an AES-256-GCM encrypted portable JSON snapshot (`queuekindly-backup-v1`) to R2 so backups can be decrypted and restored onto any self-hosted Node.js instance.
   - Uses `nodejs_compat` for `node:crypto` (`X509Certificate`, `RSA-SHA256`, `scryptSync`, `AES-256-GCM`).
   - Fits the Cloudflare Workers Free tier (100k DO requests/day, 5 GB total storage) for typical household traffic; optional paid tier removes daily caps if scaled later.

2. **Self-hosted & test target — Local Node.js + `node:sqlite` (`src/server/node-server.mjs`):**
   - Uses built-in `node:sqlite` (Node >= 22.13) with `WAL`, `synchronous = FULL`, `foreign_keys = ON`, and atomic `VACUUM INTO` backups.
   - Runs on loopback (`127.0.0.1`) behind a reverse proxy with publicly trusted HTTPS (no self-signed certificates in production).
   - Separate liveness (`GET /healthz`, no DB query) and readiness (`GET /readyz`, transactional schema check).
   - Redacted JSON request logs (`method`, `path`, `status`, `ms` only — never bodies, cookies, query strings, or tokens).
   - CLI (`src/server/cli.mjs`) manages users, contacts, invites, SQLite backups/restores, encrypted snapshot export/import, and retention pruning without accepting secrets on argv.

3. **Alternative fully self-hosted HA option (documented, not primary):**
   - For operators who prefer zero managed cloud runtime for message data: a 3-node `rqlite` (SQLite + Raft) cluster across independent failure domains over a private mesh, 2 stateless Node.js app replicas behind separate tunnels, and a health-checking failover router. Two nodes alone cannot safely auto-failover without a third Raft voter.

## Multi-Account Amazon Household Support

When multiple adult Amazon accounts share Echo devices in an Amazon Household (switching via *"Alexa, switch accounts"*):

- Every ASK request carries `context.System.user.userId` scoped to the **active Amazon account**, and OAuth 2.0 Account Linking binds `accessToken` per account (or per voice profile when `context.System.person.accessToken` is supplied), never per physical Echo device.
- QueueKindly **never** infers identity from `deviceId` or client-supplied `SendEvent` arguments.
- Drafts, confirmation windows, nonces, playback cursors, idempotency receipts, focus mode, and urgency opt-in are all scoped strictly to `principalId`.
- `WhoAmIIntent` and the home screen banner (`Signed in as <displayName>`) make the active mailbox explicit.
- Smart-home accessories (e.g., Echo Flex ThirdReality USB night lights) and Alexa Routines belong to the Amazon account owning each Flex. `indicator_targets` supports multiple per-principal targets so each household member's lamp can be driven via its own routine trigger.

### Development vs Beta vs Live Across Household Accounts

- **Development stage:** Only Echo devices registered to and currently switched to the exact developer Amazon account can invoke an unpublished Development skill.
- **Beta Testing stage:** Inviting both household adult Amazon emails (up to 500 testers, 90-day maximum cycle, 30-day invite acceptance window, full OAuth Account Linking supported) allows *"Alexa, switch accounts"* testing across shared devices without re-registering hardware. Beta is time-limited, not a permanent distribution route.
- **Published (Live) stage:** Permanent access for invited accounts (enforced by QueueKindly's own invite-only accounts and OAuth allowlist). Requires passing Amazon certification and resolving Policy §11(e) first.

## Request Security & Data Minimization

- `POST /alexa` verifies every incoming request via `src/core/ask-verify.mjs`:
  - Strict `SignatureCertChainUrl` validation (`https://s3.amazonaws.com:443/echo.api/...`, no traversal, no userinfo).
  - Full X.509 certificate chain verification (`ca === true` intermediates, validity window on every cert, leaf SAN `echo-api.amazon.com`, anchored to trusted system root CAs).
  - Mandatory `Signature-256` (RSA-SHA256) over the exact raw HTTP body bytes (no SHA-1 downgrade).
  - `request.timestamp` tolerance (`±150s`).
  - Explicit `applicationId` allowlist (fails closed when unconfigured).
- Passwords are stored with per-user salted `scrypt`. OAuth codes, access/refresh tokens, web sessions, and invite codes are stored only as SHA-256 hashes.
- Web mutations require both a valid `HttpOnly; SameSite=Lax` session cookie and a matching `X-CSRF-Token`.
- Indicator adapters receive **only** `{ state: 'off' | 'yellow' | 'urgent', target }` — never message bodies, sender names, or tokens in URLs/logs.
