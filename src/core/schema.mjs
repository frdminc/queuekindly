// @ts-check
// Portable SQLite schema shared by node:sqlite and Cloudflare Durable Objects SQLite.

export const SCHEMA_VERSION = 1;

/** Ordered for FK-safe snapshot export and import. */
export const TABLE_ORDER = Object.freeze([
  'principals',
  'contacts',
  'invites',
  'alexa_links',
  'oauth_codes',
  'oauth_tokens',
  'web_sessions',
  'messages',
  'drafts',
  'draft_recipients',
  'cursors',
  'receipts',
  'indicator_targets',
  'indicator_state',
  'indicator_target_state',
  'indicator_outbox',
  'indicator_outbox_deliveries',
  'urgent_events',
  'audio_cleanup_queue',
  'schema_meta',
]);

export const SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS principals (
    id TEXT PRIMARY KEY,
    handle TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    default_recipient_id TEXT REFERENCES principals(id),
    focus_mode INTEGER NOT NULL DEFAULT 0,
    urgent_opt_in INTEGER NOT NULL DEFAULT 0,
    urgent_max_per_hour INTEGER NOT NULL DEFAULT 2,
    require_touch_confirm INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS contacts (
    owner_id TEXT NOT NULL REFERENCES principals(id),
    contact_id TEXT NOT NULL REFERENCES principals(id),
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, contact_id)
  )`,
  `CREATE TABLE IF NOT EXISTS invites (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT NOT NULL REFERENCES principals(id),
    note TEXT,
    max_uses INTEGER NOT NULL DEFAULT 1,
    uses INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alexa_links (
    alexa_user_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    linked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scope TEXT NOT NULL,
    code_challenge TEXT,
    code_challenge_method TEXT,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    csrf_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL REFERENCES principals(id),
    to_id TEXT NOT NULL REFERENCES principals(id),
    text TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    audio_key TEXT,
    audio_mime TEXT,
    audio_duration_ms INTEGER,
    transcript TEXT,
    urgent INTEGER NOT NULL DEFAULT 0,
    queued_at INTEGER NOT NULL,
    offered_at INTEGER,
    acknowledged_at INTEGER,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS drafts (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    text TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    audio_key TEXT,
    audio_mime TEXT,
    audio_duration_ms INTEGER,
    transcript TEXT,
    urgent INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL,
    session_id TEXT,
    nonce TEXT NOT NULL,
    confirmed_until INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS draft_recipients (
    principal_id TEXT NOT NULL REFERENCES principals(id),
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    PRIMARY KEY (principal_id, recipient_id)
  )`,
  `CREATE TABLE IF NOT EXISTS cursors (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    message_id TEXT REFERENCES messages(id),
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS receipts (
    receipt_key TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS indicator_targets (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    adapter TEXT NOT NULL,
    target_name TEXT NOT NULL,
    config_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS indicator_state (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    desired_state TEXT NOT NULL,
    delivered_state TEXT NOT NULL DEFAULT 'unknown',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS indicator_target_state (
    target_id TEXT PRIMARY KEY REFERENCES indicator_targets(id),
    delivered_state TEXT NOT NULL DEFAULT 'unknown',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS indicator_outbox (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    desired_state TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 8,
    next_attempt_at INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS indicator_outbox_deliveries (
    outbox_id TEXT NOT NULL REFERENCES indicator_outbox(id),
    target_id TEXT NOT NULL REFERENCES indicator_targets(id),
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    last_error TEXT,
    PRIMARY KEY (outbox_id, target_id)
  )`,
  `CREATE TABLE IF NOT EXISTS urgent_events (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audio_cleanup_queue (
    audio_key TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    queued_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(to_id, acknowledged_at, queued_at)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_id, queued_at)`,
  `CREATE INDEX IF NOT EXISTS idx_receipts_expires ON receipts(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_due ON indicator_outbox(status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_urgent_rate ON urgent_events(sender_id, recipient_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_principal ON oauth_tokens(principal_id, kind, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_indicator_targets_principal ON indicator_targets(principal_id, enabled)`,
]);

/**
 * Apply the portable schema idempotently and record schema_version.
 * @param {{ exec(sql: string): void, get(sql: string, params?: any[]): any, run(sql: string, params?: any[]): { changes: number } }} store
 */
export function applySchema(store) {
  for (const stmt of SCHEMA_STATEMENTS) {
    store.exec(stmt);
  }
  const existing = store.get(`SELECT value FROM schema_meta WHERE key = 'schema_version'`);
  if (!existing) {
    store.run(
      `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)`,
      [String(SCHEMA_VERSION)],
    );
  } else if (Number(existing.value) !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schema version: ${existing.value} (expected ${SCHEMA_VERSION})`);
  }
}
