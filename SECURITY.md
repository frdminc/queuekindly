# Security Policy

QueueKindly is an open-source, considerate asynchronous communication service ("If it can wait, queue it"). **QueueKindly is not a medical device or emergency service.**

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via GitHub Security Advisories on `frdminc/queuekindly` (or privately to the repository maintainers) rather than opening a public issue containing exploit details, credentials, or personal data.

Include:
- Affected commit or release version
- Component (`ask-verify`, `ask-handler`, `domain`, `web-ui`, `oauth`, `indicator`, `cloudflare`, or `cli`)
- Minimal synthetic reproduction steps (never real messages or account identifiers)

## Security Invariants

Production deployments must maintain these invariants:

1. **Publicly trusted HTTPS only:** Never deploy the unauthenticated synthetic prototype (`prototype.mjs`) to the Internet. Production endpoints require CA-trusted TLS (no self-signed certs in production).
2. **Official ASK request verification:** Every incoming Alexa HTTPS request must pass `SignatureCertChainUrl` URL validation (`https://s3.amazonaws.com:443/echo.api/...`, no traversal), full X.509 certificate chain validation anchored in system root CAs with leaf SAN `echo-api.amazon.com`, RSA-SHA256 verification over the exact raw body bytes (`Signature-256`, no SHA-1 downgrade), timestamp tolerance (`±150s`), and explicit `applicationId` allowlist matching (fail closed when empty).
3. **Per-account authentication (Amazon Household safe):** Never infer user identity from `deviceId` or client-supplied `SendEvent` arguments. Resolve the authenticated principal strictly from a verified OAuth 2.0 `accessToken` (or web session cookie with CSRF protection).
4. **Explicit confirmation & safe defaults:** Voice `Deliver` requires an unexpired confirmation window scoped to `(principalId, draftId, revision, sessionId, mode)`. `FallbackIntent`, `Stop`, `Cancel`, unrecognized intents, and `SessionEndedRequest` disarm confirmation so background noise cannot accidentally send. Opening or playing a message never acknowledges it.
5. **No secrets or personal data in public repos or logs:** Never commit tokens, passwords, private emails, account IDs, or message content. Runtime request logs record only redacted metadata (`method`, `path`, `status`, `ms`). Indicator adapters receive only target name and desired state (`off`, `yellow`, `urgent`), never message content.
6. **Dependency & supply-chain hygiene:** Core runtime uses zero external npm dependencies (built strictly on Node.js standard library APIs compatible with Cloudflare Workers `nodejs_compat`).
