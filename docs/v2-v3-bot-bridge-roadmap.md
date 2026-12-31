# QueueKindly V2 & V3 Bot-Bridge Roadmap (Design Only — Post-V1)

> **Status:** Planning/alignment only. **Do not build, deploy, provision credentials, or enable bot bridges until V1 (household queued voice memos / queued Alexa Announce, STT/TTS, APL/Silk, Echo Flex indicators) is complete and verified.**

## Versioned Scope

| Version | Scope | Primary Deployment Goal |
| --- | --- | --- |
| **V1 (current)** | Household QueueKindly: queued voice memos + STT/TTS text notes, single- and multi-recipient (`All household contacts`) queued announce, APL 1.6 + Silk/web UI, Echo Flex indicator outbox. | Cloudflare Workers + SQLite Durable Objects + R2 (`$0/mo` free tier) + self-hosted `node:sqlite` parity. |
| **V2 (next, after V1)** | Bidirectional QueueKindly ↔ **single assistant bot** (e.g., an operator's Grok Bot) so the bot can read opted-in queued messages/transcripts and enqueue replies/voice memos on demand. | Run all or most of the bridge **directly on Cloudflare Workers + DO + R2** so it remains Highly Available even if any self-hosted machine is offline. |
| **V3 (later)** | Bidirectional QueueKindly ↔ **all of a user's bots** (multiple cloud assistants/agents via a multi-bot bus / MCP hub). | Align with OAuth 2.1 + Streamable HTTP MCP, per-bot principal isolation, untrusted-content fencing, and CAS artifacts; keep Cloudflare HA where practical. |

## V1 Architectural Seam Preserved Today

QueueKindly V1 already keeps the internal boundary clean so V2/V3 do not require rewriting storage, confirmation safety, or auth:

- Portable transactional `SqlStore` (`node:sqlite` and Cloudflare DO SQLite) + `AudioStore` (`fs` and R2).
- Scoped `principals` and explicit `contacts` relationships (a bot in V2/V3 can be modeled as an explicit, revocable, rate-limited principal — never granted implicit access to unrelated household mailboxes).
- Separate playback/read (`offered_at`) vs explicit acknowledgement (`acknowledged_at`), plus durable indicator outbox retries (DO Alarms).

## Security & Privacy Design Rules for V2 and V3

1. **Explicit per-user & per-conversation opt-in:** Private household messages are never exposed to any bot unless the recipient explicitly opts that bot in as an authorized contact/principal.
2. **Scoped auth & revocation:** Dedicated per-bot OAuth 2.1 / bearer tokens (stored only as hashes), revocable without rotating household credentials.
3. **Cloudflare-native HA for V2:** Prefer stateless webhook push (HMAC-signed, Durable Object Alarm retries) and/or durable pull cursor APIs inside the Cloudflare Worker so the V2 single-bot bridge stays online without depending on a single home or VPS host.
4. **Untrusted-content fencing (V3):** All bot-originated messages and cross-bot relays are treated as untrusted data (no implicit tool/command execution; `Deliver` confirmation safety and urgent opt-in rate limits still apply).
5. **Public vs private separation:** Keep generic, secret-free protocol adapters in `frdminc/queuekindly`; keep instance-specific bot identities, tokens, and routing rules strictly outside the public repository.

## Open Alignment Questions (Before Starting V2)

1. Minimal shared interface seam (Streamable HTTP MCP vs slim REST/webhook adapter) on the Cloudflare Worker.
2. Recommended auth/callback pattern between Cloudflare Workers/DO and the single V2 bot when self-hosted nodes are offline.
3. Exact message-fencing envelope and household opt-in boundaries shared with the future V3 multi-bot bus/MCP hub.
