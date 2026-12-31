# QueueKindly

**If it can wait, queue it.** QueueKindly is an open-source (`AGPL-3.0-or-later`), considerate asynchronous communication service — aimed at working like a **queued alternative to live Alexa Announcements** where invited household members can exchange **voice memos** (local queue/upload/streaming/`AudioPlayer` core implemented; Echo raw mic capture, Silk `getUserMedia`, and deferred automatic playback remain unverified/unproven) as well as **STT and TTS text notes** — to reduce avoidable interruptions and protect concentration, including for people with ADHD, without requiring diagnosis disclosure. **QueueKindly is not a medical device or emergency service.** See [docs/policy-and-acceptance.md](docs/policy-and-acceptance.md) for Beta/Validation prerequisites, verified constraints, unverified areas, and the unresolved silent-pull vs deferred-announce product choice.

## Status (v0.2.0 — HA & Voice-Memo Core)

This repository contains two runnable surfaces:

1. **Production-oriented dual-target server core (`src/`)** — zero runtime npm dependencies, Node.js >= 22.13 (`node:sqlite`) and Cloudflare Workers + SQLite-backed Durable Objects (`nodejs_compat`):
   - `src/core/schema.mjs`, `src/core/store-sqlite.mjs`, `src/core/store-do.mjs`: portable transactional SQLite schema and dual adapters (local WAL SQLite + single-writer Cloudflare Durable Object SQLite with zero split-brain).
   - `src/core/audio-store.mjs`: portable voice-memo blob store (`memory`, atomic local `fs`, Cloudflare `r2`) with strict magic-byte sniffing (`MP3`, `M4A/MP4`, `WebM`, `Ogg`, `WAV`, `2 MiB` cap) and principal-scoped object keys.
   - `src/core/domain.mjs`: invite-only principals, mutually approved contacts, OAuth 2.0 Authorization Code + PKCE Account Linking, web sessions with CSRF, 30-second scoped draft confirmation (text + voice memos), FIFO inbox with separate playback and explicit acknowledgement, Focus Mode indicator suppression, opted-in rate-limited urgency, bounded idempotency receipts, retention pruning (returning acknowledged `prunedAudioKeys`), and user JSON export.
   - `src/core/ask-verify.mjs`: official ASK HTTPS verifier (`SignatureCertChainUrl` validation, full X.509 certificate chain verification, `echo-api.amazon.com` SAN, `Signature-256` RSA-SHA256 over raw body bytes, `±150s` timestamp tolerance, explicit `applicationId` allowlist).
   - `src/core/ask-handler.mjs`: terse ASK voice handler (default configurable display name `"Queue Kindly"`, `FallbackIntent`/`Stop`/`SessionEndedRequest` confirmation disarm, `WhoAmIIntent`, end-of-queue cursor clear, optional touch-only confirmation), silent keyboard-safe Echo Show APL 1.6 touch screens using `datasources.viewData`, plus `AudioPlayer.Play`, `AMAZON.PauseIntent`/`AMAZON.ResumeIntent`, `AudioPlayer.*` no-auto-ack handlers, and `PlaybackController.*` directive-only handlers (paired with `ask/interaction-model-audioplayer.json` when enabled).
   - `src/core/indicator.mjs`: lease-based outbox worker with bounded exponential backoff for `mock`, `voicemonkey`, and `webhook` adapters (sends state + target only, never message text or tokens).
   - `src/core/web-ui.mjs` & `src/core/router.mjs`: same-origin, responsive, high-contrast touch web UI (Echo Show Silk, phone, Chromebook, desktop) with send-first layout, feature-detected voice-memo recording + audio file upload, short-lived HMAC-signed `/media/audio/:id` and session-authenticated audio streaming (`Range` `206`/`416`), strict CSP (`media-src 'self' blob:`), `/healthz`, `/readyz`, `/privacy`, `/terms`, OAuth consent, and AGPL §13 Corresponding Source footer link.
   - `src/server/node-server.mjs` & `src/server/cli.mjs`: self-hosted loopback Node.js server and ops/backup CLI (`init-db`, `create-user`, `link-contact`, `create-invite`, `backup`, `restore`, `export-encrypted`, `import-encrypted`, `prune`).
   - `src/cloudflare/worker.mjs` & `src/cloudflare/wrangler.toml.example`: Cloudflare Worker + `QueueKindlyVault` Durable Object with alarm-driven outbox retries, R2 `AUDIO_BUCKET` voice-memo support, and daily encrypted AES-256-GCM R2 snapshot exports + acknowledged audio pruning.
2. **Original offline synthetic prototype harness (`prototype.mjs`, `demo.mjs`)** — preserved unchanged for offline synthetic ASK-shaped JSON demonstrations and regression checks. Never expose `prototype.mjs` to the Internet.

No Alexa skill has been verified on physical hardware, certified, or deployed live yet. See [docs/architecture-ha.md](docs/architecture-ha.md), [docs/policy-and-acceptance.md](docs/policy-and-acceptance.md), [docs/ask-gui-import.md](docs/ask-gui-import.md), and [docs/cloudflare-staging-checklist.md](docs/cloudflare-staging-checklist.md).

## Run Tests & Demo

Requires Node.js >= 22.13 (tested with Node 22 and Node 24; zero `npm install` needed):

```sh
npm test            # runs prototype.test.mjs and all test/*.test.mjs
npm run test:server # runs v0.2 server, ASK verifier, OAuth, Silk UI, backup, and DO tests
npm run demo        # runs the original offline synthetic CLI demo
```

## Self-Hosted Quick Start (Local)

```sh
QK_PASSWORD='change-me-strong' node src/server/cli.mjs create-user ./data/qk.sqlite alice "Alice"
QK_PASSWORD='change-me-strong' node src/server/cli.mjs create-user ./data/qk.sqlite bob "Bob"
node src/server/cli.mjs link-contact ./data/qk.sqlite alice bob "Bob"
node src/server/cli.mjs link-contact ./data/qk.sqlite bob alice "Alice"

COOKIE_SECURE=false HOST=127.0.0.1 PORT=8787 DB_PATH=./data/qk.sqlite \
  ASK_SKILL_IDS='amzn1.ask.skill.example' \
  npm start
```

For production, place behind a publicly trusted HTTPS reverse proxy (`COOKIE_SECURE=true`) or deploy via Cloudflare Workers + Durable Objects using [src/cloudflare/wrangler.toml.example](src/cloudflare/wrangler.toml.example) after approval.

## License

GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`). See [LICENSE](LICENSE).
