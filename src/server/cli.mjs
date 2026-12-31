// @ts-check
// Local operations & backup/restore CLI for QueueKindly.
// Secrets/passphrases are read strictly from environment variables or stdin, never argv.
import fs from 'node:fs';
import { openSqliteStore } from '../core/store-sqlite.mjs';
import { createFsAudioStore } from '../core/audio-store.mjs';
import { createDomain } from '../core/domain.mjs';
import { decryptSnapshot, encryptSnapshot, exportBundle, importBundle } from '../core/crypto-utils.mjs';

function readStdinTrimmed() {
  return fs.readFileSync(0, 'utf8').trim();
}

function redactIndicatorTarget(target) {
  const cfg = target?.config && typeof target.config === 'object' ? { ...target.config } : {};
  if (Object.hasOwn(cfg, 'token')) cfg.token = '[REDACTED]';
  if (Object.hasOwn(cfg, 'authToken')) cfg.authToken = '[REDACTED]';
  return { ...target, config: cfg };
}

function usage() {
  throw new Error(
    [
      'Usage: node src/server/cli.mjs <command> [args]',
      'Commands (pass passwords via QK_PASSWORD or stdin; backup passphrase via QK_BACKUP_PASSPHRASE; indicator token via QK_INDICATOR_TOKEN):',
      '  init-db <dbPath>',
      '  create-user <dbPath> <handle> <displayName>',
      '  link-contact <dbPath> <ownerHandle> <contactHandle> <label>',
      '  create-invite <dbPath> <creatorHandle> [maxUses]',
      '  set-indicator <dbPath> <handle> <adapter> <targetName> [configJson]',
      '  list-indicators <dbPath> <handle>',
      '  backup <dbPath> <destSqlitePath>',
      '  restore <backupSqlitePath> <destDbPath>',
      '  export-encrypted <dbPath> <destEncJson> [audioDir]',
      '  import-encrypted <srcEncJson> <destDbPath> [audioDir]',
      '  prune <dbPath> [audioDir]',
      '  revoke-alexa <dbPath> <handle>',
      '  delete-user <dbPath> <handle> [audioDir]',
    ].join('\n'),
  );
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) usage();

switch (cmd) {
  case 'init-db': {
    const [dbPath] = args;
    if (!dbPath) usage();
    const store = openSqliteStore(dbPath);
    store.close();
    console.log(JSON.stringify({ ok: true, action: 'init-db', dbPath }));
    break;
  }
  case 'create-user': {
    const [dbPath, handle, displayName] = args;
    if (!dbPath || !handle || !displayName) usage();
    const password = process.env.QK_PASSWORD ?? readStdinTrimmed();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const user = domain.createPrincipal({ handle, displayName, password });
      console.log(JSON.stringify({ ok: true, id: user.id, handle: user.handle }));
    } finally {
      store.close();
    }
    break;
  }
  case 'link-contact': {
    const [dbPath, ownerHandle, contactHandle, label] = args;
    if (!dbPath || !ownerHandle || !contactHandle || !label) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const owner = domain.getPrincipalByHandle(ownerHandle);
      const contact = domain.getPrincipalByHandle(contactHandle);
      if (!owner || !contact) throw new Error('Owner or contact handle not found');
      domain.addContact(owner.id, contact.id, label);
      console.log(JSON.stringify({ ok: true, owner: owner.handle, contact: contact.handle, label }));
    } finally {
      store.close();
    }
    break;
  }
  case 'create-invite': {
    const [dbPath, creatorHandle, maxUsesRaw] = args;
    if (!dbPath || !creatorHandle) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const creator = domain.getPrincipalByHandle(creatorHandle);
      if (!creator) throw new Error('Creator handle not found');
      const invite = domain.createInvite(creator.id, { maxUses: Number(maxUsesRaw ?? 1) });
      console.log(JSON.stringify({ ok: true, ...invite }));
    } finally {
      store.close();
    }
    break;
  }
  case 'set-indicator': {
    const [dbPath, handle, adapter, targetName, configJson] = args;
    if (!dbPath || !handle || !adapter || !targetName) usage();
    let config = {};
    if (configJson !== undefined) {
      const parsed = JSON.parse(configJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('configJson must be a JSON object');
      }
      config = parsed;
    }
    if (process.env.QK_INDICATOR_TOKEN) {
      if (adapter === 'voicemonkey') config.token = process.env.QK_INDICATOR_TOKEN;
      if (adapter === 'webhook') config.authToken = process.env.QK_INDICATOR_TOKEN;
    }
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const user = domain.getPrincipalByHandle(handle);
      if (!user) throw new Error('Handle not found');
      const id = domain.upsertIndicatorTarget(user.id, {
        adapter: /** @type {'mock' | 'voicemonkey' | 'webhook'} */ (adapter),
        targetName,
        config,
      });
      console.log(JSON.stringify({ ok: true, id, handle: user.handle, adapter, targetName }));
    } finally {
      store.close();
    }
    break;
  }
  case 'list-indicators': {
    const [dbPath, handle] = args;
    if (!dbPath || !handle) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const user = domain.getPrincipalByHandle(handle);
      if (!user) throw new Error('Handle not found');
      const targets = domain.listIndicatorTargets(user.id).map(redactIndicatorTarget);
      console.log(JSON.stringify({ ok: true, handle: user.handle, targets }));
    } finally {
      store.close();
    }
    break;
  }
  case 'backup': {
    const [dbPath, destPath] = args;
    if (!dbPath || !destPath) usage();
    const store = openSqliteStore(dbPath);
    try {
      store.backupToFile?.(destPath);
      console.log(JSON.stringify({ ok: true, action: 'backup', destPath }));
    } finally {
      store.close();
    }
    break;
  }
  case 'restore': {
    const [srcPath, destPath] = args;
    if (!srcPath || !destPath) usage();
    if (!fs.existsSync(srcPath)) throw new Error(`Backup not found: ${srcPath}`);
    const srcStore = openSqliteStore(srcPath);
    try {
      srcStore.backupToFile?.(destPath);
      console.log(JSON.stringify({ ok: true, action: 'restore', destPath }));
    } finally {
      srcStore.close();
    }
    break;
  }
  case 'export-encrypted': {
    const [dbPath, destEnc, audioDir] = args;
    if (!dbPath || !destEnc) usage();
    const passphrase = process.env.QK_BACKUP_PASSPHRASE ?? readStdinTrimmed();
    const store = openSqliteStore(dbPath);
    try {
      const audioStore = audioDir ? createFsAudioStore(audioDir) : null;
      const snap = await exportBundle(store, audioStore);
      const envelope = encryptSnapshot(snap, passphrase);
      fs.writeFileSync(destEnc, JSON.stringify(envelope) + '\n', { mode: 0o600 });
      console.log(JSON.stringify({ ok: true, action: 'export-encrypted', destEnc, audioCount: Object.keys(snap.audioBlobs).length }));
    } finally {
      store.close();
    }
    break;
  }
  case 'import-encrypted': {
    const [srcEnc, destDb, audioDir] = args;
    if (!srcEnc || !destDb) usage();
    const passphrase = process.env.QK_BACKUP_PASSPHRASE ?? readStdinTrimmed();
    const envelope = JSON.parse(fs.readFileSync(srcEnc, 'utf8'));
    const snap = decryptSnapshot(envelope, passphrase);
    const store = openSqliteStore(destDb);
    try {
      const audioStore = audioDir ? createFsAudioStore(audioDir) : null;
      const result = await importBundle(store, audioStore, snap, { replace: true });
      console.log(JSON.stringify({ ok: true, action: 'import-encrypted', destDb, ...result }));
    } finally {
      store.close();
    }
    break;
  }
  case 'prune': {
    const [dbPath, audioDir] = args;
    if (!dbPath) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const pruned = domain.pruneExpired();
      if (audioDir) {
        const audioStore = createFsAudioStore(audioDir);
        const cleanup = await domain.drainAudioCleanup(audioStore);
        const ok = cleanup.failed.length === 0 && cleanup.remaining === 0;
        console.log(JSON.stringify({ ok, pruned, cleanup }));
        if (!ok) process.exitCode = 1;
      } else {
        const pending = domain.listPendingAudioCleanup(1000);
        if (pending.length > 0) {
          console.log(
            JSON.stringify({
              ok: false,
              error: 'audio_dir_required_for_pending_cleanup',
              pruned,
              pendingAudioCleanup: pending.map((r) => r.audioKey),
            }),
          );
          process.exitCode = 1;
        } else {
          console.log(JSON.stringify({ ok: true, pruned, pendingAudioCleanup: [] }));
        }
      }
    } finally {
      store.close();
    }
    break;
  }
  case 'revoke-alexa': {
    const [dbPath, handle] = args;
    if (!dbPath || !handle) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const user = domain.getPrincipalByHandle(handle);
      if (!user) throw new Error('Handle not found');
      console.log(JSON.stringify({ ok: true, handle: user.handle, ...domain.revokeAlexaAccess(user.id) }));
    } finally {
      store.close();
    }
    break;
  }
  case 'delete-user': {
    const [dbPath, handle, audioDir] = args;
    if (!dbPath || !handle) usage();
    const store = openSqliteStore(dbPath);
    try {
      const domain = createDomain(store);
      const user = domain.getPrincipalByHandle(handle);
      if (!user) throw new Error('Handle not found');
      const result = domain.deletePrincipal(user.id);
      if (audioDir) {
        const audioStore = createFsAudioStore(audioDir);
        const cleanup = await domain.drainAudioCleanup(audioStore);
        const ok = cleanup.failed.length === 0 && cleanup.remaining === 0;
        console.log(JSON.stringify({ ok, handle: user.handle, ...result, cleanup }));
        if (!ok) process.exitCode = 1;
      } else {
        const pending = domain.listPendingAudioCleanup(1000);
        if (pending.length > 0) {
          console.log(
            JSON.stringify({
              ok: false,
              error: 'audio_dir_required_for_pending_cleanup',
              handle: user.handle,
              ...result,
              pendingAudioCleanup: pending.map((r) => r.audioKey),
            }),
          );
          process.exitCode = 1;
        } else {
          console.log(JSON.stringify({ ok: true, handle: user.handle, ...result, pendingAudioCleanup: [] }));
        }
      }
    } finally {
      store.close();
    }
    break;
  }
  default:
    usage();
}
