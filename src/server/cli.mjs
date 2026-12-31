// @ts-check
// Local operations & backup/restore CLI for QueueKindly.
// Secrets/passphrases are read strictly from environment variables or stdin, never argv.
import fs from 'node:fs';
import { openSqliteStore } from '../core/store-sqlite.mjs';
import { createFsAudioStore } from '../core/audio-store.mjs';
import { createDomain } from '../core/domain.mjs';
import { decryptSnapshot, encryptSnapshot, exportSnapshot, importSnapshot } from '../core/crypto-utils.mjs';

function readStdinTrimmed() {
  return fs.readFileSync(0, 'utf8').trim();
}

function usage() {
  throw new Error(
    [
      'Usage: node src/server/cli.mjs <command> [args]',
      'Commands (pass passwords via QK_PASSWORD or stdin; backup passphrase via QK_BACKUP_PASSPHRASE):',
      '  init-db <dbPath>',
      '  create-user <dbPath> <handle> <displayName>',
      '  link-contact <dbPath> <ownerHandle> <contactHandle> <label>',
      '  create-invite <dbPath> <creatorHandle> [maxUses]',
      '  backup <dbPath> <destSqlitePath>',
      '  restore <backupSqlitePath> <destDbPath>',
      '  export-encrypted <dbPath> <destEncJson>',
      '  import-encrypted <srcEncJson> <destDbPath>',
      '  prune <dbPath> [audioDir]',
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
    const [dbPath, destEnc] = args;
    if (!dbPath || !destEnc) usage();
    const passphrase = process.env.QK_BACKUP_PASSPHRASE ?? readStdinTrimmed();
    const store = openSqliteStore(dbPath);
    try {
      const snap = exportSnapshot(store);
      const envelope = encryptSnapshot(snap, passphrase);
      fs.writeFileSync(destEnc, JSON.stringify(envelope) + '\n', { mode: 0o600 });
      console.log(JSON.stringify({ ok: true, action: 'export-encrypted', destEnc }));
    } finally {
      store.close();
    }
    break;
  }
  case 'import-encrypted': {
    const [srcEnc, destDb] = args;
    if (!srcEnc || !destDb) usage();
    const passphrase = process.env.QK_BACKUP_PASSPHRASE ?? readStdinTrimmed();
    const envelope = JSON.parse(fs.readFileSync(srcEnc, 'utf8'));
    const snap = decryptSnapshot(envelope, passphrase);
    const store = openSqliteStore(destDb);
    try {
      importSnapshot(store, snap, { replace: true });
      console.log(JSON.stringify({ ok: true, action: 'import-encrypted', destDb }));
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
      if (audioDir && pruned.prunedAudioKeys.length > 0) {
        const audioStore = createFsAudioStore(audioDir);
        for (const key of pruned.prunedAudioKeys) {
          await audioStore.delete(key);
        }
      }
      console.log(JSON.stringify({ ok: true, pruned }));
    } finally {
      store.close();
    }
    break;
  }
  default:
    usage();
}
