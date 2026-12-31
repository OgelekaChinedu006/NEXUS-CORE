import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NexusDatabase } from '../lib/database.js';
import { ProtectionStore } from '../lib/protection.js';
import {
  executeModerationAction,
  moderationGatewayDecision,
} from '../lib/moderation-gateway.js';
import {
  CANONICAL_FEATURE_IDS,
  resolveFeatureId,
  resolveStoredFeatureId,
} from '../lib/protection.js';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import exaltCommand from '../commands/domain/exalt.js';
import revokeCommand from '../commands/domain/revoke.js';
import elevateCommand from '../commands/domain/elevate.js';
import stripCommand from '../commands/domain/strip.js';
import resolveAliasCommand from '../commands/domain/resolvealias.js';

const logger = createLogger({ level: 'silent' });
const PHONE = '11111111111@s.whatsapp.net';
const LID = '1234567890@lid';
const OTHER = '22222222222@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const SECOND_LID = '9876543210@lid';

function db(t) {
  const store = new NexusDatabase(':memory:');
  t.after(() => store.close());
  return store;
}

function commandContext(store, overrides = {}) {
  const replies = [];
  return {
    prefix: '!',
    args: [],
    argsText: '',
    senderJid: 'operator@s.whatsapp.net',
    targetJid: null,
    targetJids: [],
    mentions: [],
    quoted: null,
    isGroup: false,
    isOwner: false,
    isSudo: true,
    isAdmin: false,
    groupMeta: null,
    db: store,
    reply: async (text) => replies.push(text),
    replies,
    ...overrides,
  };
}

test('canonical feature identifiers and aliases are stable', () => {
  assert.equal(resolveFeatureId('linkrune'), 'link');
  assert.equal(resolveFeatureId('call'), 'call');
  assert.equal(resolveFeatureId('image'), 'media:image');
  assert.equal(resolveFeatureId('media:document'), 'media:document');
  assert.equal(resolveFeatureId('location'), null);
  assert.equal(resolveFeatureId('media:contact'), null);
  assert.equal(resolveFeatureId('view-once'), null);
  assert.equal(resolveStoredFeatureId('location'), 'media:location');
  assert.equal(resolveFeatureId('unknown-feature'), null);
  assert.ok(CANONICAL_FEATURE_IDS.includes('profanity'));
});

test('unsupported legacy ELEVATE features cannot be granted and remain removable', async (t) => {
  const store = db(t);
  const identityKey = 'legacy-location-identity';
  store.db.prepare(
    'INSERT INTO moderation_identities (identity_key, created_at) VALUES (?, ?)',
  ).run(identityKey, 1);
  store.db.prepare(`
    INSERT INTO moderation_identity_aliases (identity_key, alias_jid)
    VALUES (?, ?)
  `).run(identityKey, PHONE);
  store.db.prepare(`
    INSERT INTO moderation_protections
      (identity_key, protection_type, feature_id, granted_by, created_at)
    VALUES (?, 'elevate', 'media:location', 'legacy-operator', 1)
  `).run(identityKey);
  store.protection.reload();

  for (const featureId of ['location', 'contact', 'view-once', 'media:location']) {
    assert.throws(
      () => store.protection.grantElevate({ targetJid: PHONE, featureId }),
      /Unknown ELEVATE feature/,
    );
  }
  assert.equal(store.protection.isElevated('media:location', null, PHONE), false);
  assert.equal(store.protection.listElevate()[0].feature_id, 'media:location');
  const legacyList = commandContext(store, { args: ['list'] });
  await elevateCommand.execute(legacyList);
  assert.match(legacyList.replies[0], /media:location \(unsupported\/inactive legacy\)/);
  const grantContext = commandContext(store, {
    args: ['location'],
    targetJid: PHONE,
  });
  await assert.rejects(
    elevateCommand.execute(grantContext),
    /No moderation enforcement exists.*No grant was made/,
  );
  assert.equal(store.protection.listElevate().length, 1);

  const stripContext = commandContext(store, {
    args: ['location'],
    targetJid: PHONE,
  });
  await stripCommand.execute(stripContext);
  assert.equal(store.protection.listElevate().length, 0);
});

test('EXALT and ELEVATE persist, coexist, and revoke independently', (t) => {
  const store = db(t);
  const groupMeta = {
    participants: [
      { id: LID, jid: PHONE, lid: LID, lidJid: LID, phoneNumber: '11111111111' },
    ],
  };

  assert.equal(store.protection.grantExalt({
    groupMeta,
    targetJid: PHONE,
    aliases: [PHONE, LID],
    grantedBy: 'owner@s.whatsapp.net',
  }).granted, true);
  assert.equal(store.protection.grantElevate({
    groupMeta,
    targetJid: LID,
    aliases: [PHONE, LID],
    featureId: 'link',
  }).granted, true);
  assert.equal(store.protection.grantElevate({
    groupMeta,
    targetJid: PHONE,
    aliases: [PHONE, LID],
    featureId: 'spam',
  }).granted, true);

  assert.equal(store.protection.isExalted(groupMeta, LID, [PHONE, LID]), true);
  assert.equal(store.protection.isElevated('link', groupMeta, PHONE, [PHONE, LID]), true);
  assert.equal(store.protection.isElevated('spam', groupMeta, LID, [PHONE, LID]), true);

  assert.equal(store.protection.stripElevate({
    groupMeta,
    targetJid: LID,
    aliases: [PHONE, LID],
    featureId: 'link',
  }).removed, true);
  assert.equal(store.protection.isElevated('link', groupMeta, PHONE, [PHONE, LID]), false);
  assert.equal(store.protection.isElevated('spam', groupMeta, PHONE, [PHONE, LID]), true);
  assert.equal(store.protection.isExalted(groupMeta, PHONE, [PHONE, LID]), true);

  assert.equal(store.protection.revokeExalt({
    groupMeta,
    targetJid: LID,
    aliases: [PHONE, LID],
  }).removed, true);
  assert.equal(store.protection.isExalted(groupMeta, PHONE, [PHONE, LID]), false);
  assert.equal(store.protection.isElevated('spam', groupMeta, PHONE, [PHONE, LID]), true);
});

test('phone EXALT resolves a LID lookup and persists the discovered alias', (t) => {
  const store = db(t);
  assert.equal(store.protection.grantExalt({ targetJid: PHONE }).granted, true);

  assert.equal(store.protection.isExalted(null, LID, [PHONE]), true);
  assert.ok(store.db.prepare(
    'SELECT 1 FROM moderation_identity_aliases WHERE alias_jid = ?',
  ).get(LID));
  assert.equal(store.protection.isExalted(null, LID), true);
});

test('LID EXALT resolves a phone lookup without changing its stable identity key', (t) => {
  const store = db(t);
  assert.equal(store.protection.grantExalt({ targetJid: LID }).granted, true);

  assert.equal(store.protection.isExalted(null, PHONE, [LID]), true);
  assert.ok(store.db.prepare(
    `SELECT 1
     FROM moderation_protections p
     JOIN moderation_identity_aliases a ON a.identity_key = p.identity_key
     WHERE a.alias_jid = ? AND p.protection_type = ?`,
  ).get(LID, 'exalt'));
  assert.equal(store.protection.isExalted(null, PHONE), true);
});

test('protection lookup is global across different groups and private chats', (t) => {
  const store = db(t);
  const groupA = {
    participants: [{ id: LID, jid: PHONE }],
  };
  const groupB = {
    participants: [{ id: LID, jid: PHONE }],
  };
  store.protection.grantExalt({ targetJid: PHONE });
  store.protection.grantElevate({
    groupMeta: groupA,
    targetJid: LID,
    featureId: 'media:image',
  });

  assert.equal(store.protection.isExalted(groupA, LID), true);
  assert.equal(store.protection.isExalted(groupB, LID), true);
  assert.equal(store.protection.isExalted(null, PHONE), true);
  assert.equal(store.protection.isElevated('media:image', null, PHONE), true);
});

test('duplicate EXALT grants remain one SQLite row', (t) => {
  const store = db(t);
  assert.equal(store.protection.grantExalt({ targetJid: PHONE }).granted, true);
  assert.equal(store.protection.grantExalt({ targetJid: PHONE }).duplicate, true);
  assert.equal(store.db.prepare(
    "SELECT COUNT(*) AS count FROM moderation_protections WHERE protection_type = 'exalt'",
  ).get().count, 1);
});

test('protection writes reject targets that are not valid user JIDs', (t) => {
  const store = db(t);
  assert.throws(
    () => store.protection.grantExalt({ targetJid: GROUP }),
    /valid user JID/,
  );
  assert.throws(
    () => store.protection.grantElevate({ targetJid: 'not-a-jid', featureId: 'link' }),
    /valid user JID/,
  );
  assert.equal(store.protection.listExalt().length, 0);
  assert.equal(store.protection.listElevate().length, 0);
});

test('authoritative metadata merges matching records and REVOKE/STRIP span the identity', (t) => {
  const store = db(t);
  const addIdentity = store.db.prepare(
    'INSERT INTO moderation_identities (identity_key, created_at) VALUES (?, ?)',
  );
  const addLegacyIdentity = store.db.prepare(
    `INSERT INTO moderation_protections
       (identity_key, protection_type, feature_id, granted_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const addAlias = store.db.prepare(
    'INSERT INTO moderation_identity_aliases (identity_key, alias_jid) VALUES (?, ?)',
  );
  for (const key of [LID, PHONE, SECOND_LID]) addIdentity.run(key, 1);
  addLegacyIdentity.run(LID, 'exalt', '', 'operator', 1);
  addLegacyIdentity.run(PHONE, 'elevate', 'link', 'operator', 2);
  addLegacyIdentity.run(SECOND_LID, 'elevate', 'link', 'operator', 3);
  addLegacyIdentity.run(SECOND_LID, 'elevate', 'spam', 'operator', 4);
  for (const key of [LID, PHONE, SECOND_LID]) addAlias.run(key, key);
  store.protection.reload();
  const groupMeta = {
    participants: [{
      id: LID,
      jid: PHONE,
      lid: SECOND_LID,
    }],
  };

  assert.equal(store.protection.isExalted(groupMeta, LID), true);
  assert.equal(store.protection.isElevated('link', groupMeta, LID), true);
  assert.equal(store.protection.isElevated('spam', groupMeta, LID), true);
  assert.equal(store.db.prepare(`
    SELECT COUNT(DISTINCT identity_key) AS count
    FROM moderation_identity_aliases
    WHERE alias_jid IN (?, ?, ?)
  `).get(LID, PHONE, SECOND_LID).count, 1);

  assert.equal(store.protection.stripElevate({
    groupMeta,
    targetJid: LID,
    featureId: 'link',
  }).removed, true);
  assert.equal(store.protection.isElevated('link', groupMeta, LID), false);
  assert.equal(store.protection.isElevated('spam', groupMeta, LID), true);

  assert.equal(store.protection.revokeExalt({ groupMeta, targetJid: LID }).removed, true);
  assert.equal(store.protection.isExalted(groupMeta, LID), false);
  assert.equal(store.protection.isElevated('spam', groupMeta, LID), true);
  assert.equal(store.protection.isElevated('spam', null, PHONE), true);
});

test('ambiguous group aliases cannot receive a protection grant', (t) => {
  const store = db(t);
  const ambiguousPhone = '33333333333@s.whatsapp.net';
  const groupMeta = {
    participants: [
      { id: LID, jid: ambiguousPhone },
      { id: SECOND_LID, jid: ambiguousPhone },
    ],
  };
  assert.throws(
    () => store.protection.grantExalt({ groupMeta, targetJid: ambiguousPhone }),
    /ambiguous/,
  );
  assert.equal(store.protection.listExalt().length, 0);
});

test('ambiguous secondary aliases are not attached to an otherwise unique identity', (t) => {
  const store = db(t);
  const sharedPhone = '55555555555@s.whatsapp.net';
  const groupMeta = {
    participants: [
      { id: LID, jid: sharedPhone },
      { id: SECOND_LID, jid: sharedPhone },
    ],
  };
  assert.equal(store.protection.grantExalt({ groupMeta, targetJid: LID }).granted, true);
  assert.equal(store.protection.isExalted(null, LID), true);
  assert.equal(store.protection.isExalted(null, sharedPhone), false);
  assert.equal(store.db.prepare(
    'SELECT 1 FROM moderation_identity_aliases WHERE alias_jid = ?',
  ).get(sharedPhone), undefined);
  assert.ok(store.db.prepare(
    'SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
  ).get(sharedPhone));
});

test('conflicting phone aliases keep separate LID protections isolated across reloads', (t) => {
  const store = db(t);
  const sharedPhone = '66666666666@s.whatsapp.net';
  const firstGroup = {
    participants: [{ id: LID, jid: sharedPhone }],
  };
  const secondGroup = {
    participants: [{ id: SECOND_LID, jid: sharedPhone }],
  };

  assert.equal(store.protection.grantExalt({
    groupMeta: firstGroup,
    targetJid: LID,
  }).granted, true);
  assert.equal(store.protection.grantElevate({
    groupMeta: secondGroup,
    targetJid: SECOND_LID,
    featureId: 'link',
  }).granted, true);
  assert.equal(store.db.prepare(
    'SELECT COUNT(*) AS count FROM moderation_identity_aliases WHERE alias_jid = ?',
  ).get(sharedPhone).count, 2);

  assert.equal(store.protection.isExalted(null, sharedPhone), false);
  assert.equal(store.protection.isElevated('link', null, sharedPhone), false);
  assert.throws(
    () => store.protection.revokeExalt({ targetJid: sharedPhone }),
    /ambiguous/,
  );
  assert.throws(
    () => store.protection.stripElevate({ targetJid: sharedPhone, featureId: 'link' }),
    /ambiguous/,
  );
  assert.equal(store.protection.isExalted(firstGroup, LID), true);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), true);
  assert.equal(store.protection.isExalted(secondGroup, SECOND_LID), false);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), true);

  store.protection.reload();
  assert.equal(store.protection.isExalted(null, sharedPhone), false);
  assert.equal(store.protection.isElevated('link', null, sharedPhone), false);

  assert.equal(store.protection.revokeExalt({
    groupMeta: secondGroup,
    targetJid: SECOND_LID,
  }).removed, false);
  assert.equal(store.protection.isExalted(firstGroup, LID), true);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), true);
  assert.equal(store.protection.stripElevate({
    groupMeta: secondGroup,
    targetJid: SECOND_LID,
    featureId: 'link',
  }).removed, true);
  assert.equal(store.protection.isExalted(firstGroup, LID), true);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), false);
  assert.equal(store.protection.isExalted(null, sharedPhone), false);
  assert.ok(store.db.prepare(
    'SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
  ).get(sharedPhone));
});

test('alias resolution requires fresh metadata and never merges multiple owners', async (t) => {
  const store = db(t);
  const sharedPhone = '77777777777@s.whatsapp.net';
  const firstGroup = { participants: [{ id: LID, jid: sharedPhone }] };
  const secondGroup = { participants: [{ id: SECOND_LID, jid: sharedPhone }] };
  store.protection.grantExalt({ groupMeta: firstGroup, targetJid: LID });
  store.protection.grantElevate({
    groupMeta: secondGroup,
    targetJid: SECOND_LID,
    featureId: 'link',
  });
  const conflictList = commandContext(store, { args: ['list'] });
  await resolveAliasCommand.execute(conflictList);
  assert.match(conflictList.replies[0], /2 persisted owner\(s\)/);
  assert.match(conflictList.replies[0], /EXALT/);
  assert.match(conflictList.replies[0], /ELEVATE:link/);

  const context = commandContext(store, {
    args: [LID, sharedPhone],
    isGroup: true,
    chatJid: GROUP,
    sock: { async groupMetadata() { return firstGroup; } },
  });
  await resolveAliasCommand.execute(context);

  assert.match(context.replies[0], /ALIAS CONFLICT UNRESOLVED/);
  assert.match(context.replies[0], /Multiple persisted identities still own/);
  assert.equal(store.protection.isExalted(firstGroup, LID), true);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), true);
  assert.equal(store.db.prepare(
    'SELECT COUNT(*) AS count FROM moderation_identity_aliases WHERE alias_jid = ?',
  ).get(sharedPhone).count, 2);
  assert.equal(store.db.prepare(
    `SELECT outcome FROM moderation_identity_resolution_audit
     WHERE alias_jid = ? ORDER BY resolution_id DESC LIMIT 1`,
  ).get(sharedPhone).outcome, 'unresolved');

  const aliasOnly = store.protection.resolveAliasConflict({
    groupMeta: firstGroup,
    targetJid: sharedPhone,
    aliasJid: sharedPhone,
    groupJid: GROUP,
    actorJid: 'operator@s.whatsapp.net',
  });
  assert.equal(aliasOnly.resolved, false);
  assert.match(aliasOnly.reason, /exact participant ID/);
  const ambiguousMetadata = store.protection.resolveAliasConflict({
    groupMeta: {
      participants: [
        { id: LID, jid: sharedPhone },
        { id: SECOND_LID, jid: sharedPhone },
      ],
    },
    targetJid: LID,
    aliasJid: sharedPhone,
    groupJid: GROUP,
    actorJid: 'operator@s.whatsapp.net',
  });
  assert.equal(ambiguousMetadata.resolved, false);
  assert.match(ambiguousMetadata.reason, /multiple participants/);
  assert.equal(store.protection.isExalted(firstGroup, LID), true);
  assert.equal(store.protection.isElevated('link', secondGroup, SECOND_LID), true);
});

test('authoritative alias resolution clears only a stale marker on the same identity', async (t) => {
  const store = db(t);
  const groupMeta = { participants: [{ id: LID, jid: PHONE }] };
  store.protection.grantExalt({ groupMeta, targetJid: LID });
  store.db.prepare(`
    INSERT INTO moderation_ambiguous_aliases (alias_jid, discovered_at)
    VALUES (?, ?)
  `).run(PHONE, 1);
  store.protection.reload();
  const before = store.protection.listExalt().length;

  const context = commandContext(store, {
    args: [LID, PHONE],
    isGroup: true,
    chatJid: GROUP,
    sock: { async groupMetadata() { return groupMeta; } },
  });
  await resolveAliasCommand.execute(context);

  assert.match(context.replies[0], /ALIAS CONFLICT RESOLVED/);
  assert.equal(store.protection.isExalted(null, PHONE), true);
  assert.equal(store.protection.listExalt().length, before);
  assert.equal(store.db.prepare(
    'SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
  ).get(PHONE), undefined);
  const audit = store.db.prepare(`
    SELECT outcome, identity_key
    FROM moderation_identity_resolution_audit
    WHERE alias_jid = ? ORDER BY resolution_id DESC LIMIT 1
  `).get(PHONE);
  assert.equal(audit.outcome, 'resolved');
  assert.ok(audit.identity_key);
});

test('alias resolution metadata-fetch failures are audited without mutation', async (t) => {
  const store = db(t);
  const groupMeta = { participants: [{ id: LID, jid: PHONE }] };
  store.protection.grantExalt({ groupMeta, targetJid: LID });
  store.db.prepare(`
    INSERT INTO moderation_ambiguous_aliases (alias_jid, discovered_at)
    VALUES (?, ?)
  `).run(PHONE, 1);
  store.protection.reload();
  const context = commandContext(store, {
    args: [LID, PHONE],
    isGroup: true,
    chatJid: GROUP,
    sock: { async groupMetadata() { throw new Error('metadata unavailable'); } },
  });

  await resolveAliasCommand.execute(context);

  assert.match(context.replies[0], /metadata unavailable/);
  assert.equal(store.protection.isExalted(null, LID), true);
  assert.ok(store.db.prepare(`
    SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?
  `).get(PHONE));
  assert.equal(store.db.prepare(`
    SELECT outcome FROM moderation_identity_resolution_audit
    WHERE alias_jid = ? ORDER BY resolution_id DESC LIMIT 1
  `).get(PHONE).outcome, 'unresolved');
});

test('learning a new non-conflicting authoritative alias updates the indexed identity', (t) => {
  const store = db(t);
  const groupMeta = {
    participants: [{
      id: LID,
      jid: PHONE,
      lid: SECOND_LID,
    }],
  };
  store.protection.grantExalt({ targetJid: LID });

  assert.equal(store.protection.isExalted(groupMeta, LID), true);
  assert.equal(store.db.prepare(
    'SELECT COUNT(*) AS count FROM moderation_identity_aliases WHERE alias_jid IN (?, ?, ?)',
  ).get(LID, PHONE, SECOND_LID).count, 3);
  assert.equal(store.protection.isExalted(null, PHONE), true);
});

test('legacy protection schema migrates and deduplicates without losing grants', (t) => {
  const legacyDb = new Database(':memory:');
  const legacyIdentity = '44444444444@s.whatsapp.net';
  t.after(() => legacyDb.close());
  legacyDb.pragma('foreign_keys = ON');
  legacyDb.exec(`
    CREATE TABLE moderation_protections (
      identity_key TEXT NOT NULL,
      protection_type TEXT NOT NULL CHECK (protection_type IN ('exalt', 'elevate')),
      feature_id TEXT,
      granted_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (identity_key, protection_type, feature_id)
    );
    CREATE TABLE moderation_identity_aliases (
      identity_key TEXT NOT NULL,
      alias_jid TEXT NOT NULL,
      PRIMARY KEY (identity_key, alias_jid)
    );
    INSERT INTO moderation_protections VALUES
      ('44444444444@s.whatsapp.net', 'exalt', NULL, 'operator-a', 10),
      ('44444444444@s.whatsapp.net', 'exalt', NULL, 'operator-b', 11),
      ('44444444444@s.whatsapp.net', 'elevate', 'link', 'operator-c', 12),
      ('44444444444@s.whatsapp.net', 'elevate', NULL, 'operator-d', 13);
    INSERT INTO moderation_identity_aliases VALUES
      ('44444444444@s.whatsapp.net', '44444444444@s.whatsapp.net');
  `);

  const protection = new ProtectionStore({ db: legacyDb });
  assert.equal(legacyDb.pragma('table_info(moderation_protections)')
    .find((column) => column.name === 'feature_id').notnull, 1);
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM moderation_protections',
  ).get().count, 3);
  assert.deepEqual(legacyDb.prepare(
    `SELECT granted_by, created_at FROM moderation_protections
     WHERE protection_type = 'exalt'`,
  ).get(), { granted_by: 'operator-b', created_at: 11 });
  assert.equal(protection.isExalted(null, legacyIdentity), true);
  assert.equal(protection.isElevated('link', null, legacyIdentity), true);
  assert.ok(legacyDb.prepare(
    `SELECT 1 FROM moderation_protections
     WHERE identity_key = ? AND protection_type = 'elevate' AND feature_id = 'legacy:unmapped'`,
  ).get(legacyIdentity));
  assert.ok(legacyDb.prepare(
    'SELECT 1 FROM moderation_identity_aliases WHERE identity_key = ? AND alias_jid = ?',
  ).get(legacyIdentity, legacyIdentity));
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM moderation_ambiguous_aliases',
  ).get().count, 0);
});

test('version-two schema upgrade preserves rows and marks conflicting aliases ambiguous', (t) => {
  const legacyDb = new Database(':memory:');
  t.after(() => legacyDb.close());
  legacyDb.pragma('foreign_keys = ON');
  legacyDb.exec(`
    CREATE TABLE moderation_identities (
      identity_key TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_protections (
      identity_key TEXT NOT NULL,
      protection_type TEXT NOT NULL,
      feature_id TEXT NOT NULL DEFAULT '',
      granted_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (identity_key, protection_type, feature_id)
    );
    CREATE TABLE moderation_identity_aliases (
      identity_key TEXT NOT NULL,
      alias_jid TEXT NOT NULL,
      PRIMARY KEY (identity_key, alias_jid)
    );
    CREATE TABLE moderation_protection_schema (
      singleton INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO moderation_protection_schema VALUES (1, 2);
    INSERT INTO moderation_identities VALUES ('identity-a', 1), ('identity-b', 1);
    INSERT INTO moderation_protections VALUES
      ('identity-a', 'exalt', '', 'operator-a', 1),
      ('identity-b', 'elevate', 'link', 'operator-b', 2);
    INSERT INTO moderation_identity_aliases VALUES
      ('identity-a', '${PHONE}'),
      ('identity-b', '${PHONE}');
  `);

  const protection = new ProtectionStore({ db: legacyDb });
  assert.equal(legacyDb.prepare(
    'SELECT version FROM moderation_protection_schema WHERE singleton = 1',
  ).get().version, 4);
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM moderation_protections',
  ).get().count, 2);
  assert.ok(legacyDb.prepare(
    'SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
  ).get(PHONE));
  assert.equal(protection.isExalted(null, PHONE), false);
  assert.equal(protection.isElevated('link', null, PHONE), false);
});

test('version-three upgrade adds resolution audit without changing protection records', (t) => {
  const legacyDb = new Database(':memory:');
  t.after(() => legacyDb.close());
  legacyDb.pragma('foreign_keys = ON');
  legacyDb.exec(`
    CREATE TABLE moderation_identities (
      identity_key TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_protections (
      identity_key TEXT NOT NULL,
      protection_type TEXT NOT NULL,
      feature_id TEXT NOT NULL DEFAULT '',
      granted_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (identity_key, protection_type, feature_id)
    );
    CREATE TABLE moderation_identity_aliases (
      identity_key TEXT NOT NULL,
      alias_jid TEXT NOT NULL,
      PRIMARY KEY (identity_key, alias_jid)
    );
    CREATE TABLE moderation_ambiguous_aliases (
      alias_jid TEXT PRIMARY KEY NOT NULL,
      discovered_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_protection_schema (
      singleton INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO moderation_protection_schema VALUES (1, 3);
    INSERT INTO moderation_identities VALUES ('identity-a', 1);
    INSERT INTO moderation_protections VALUES
      ('identity-a', 'elevate', 'media:location', 'operator', 7);
    INSERT INTO moderation_identity_aliases VALUES ('identity-a', '${LID}');
    INSERT INTO moderation_ambiguous_aliases VALUES ('${PHONE}', 6);
  `);

  const protection = new ProtectionStore({ db: legacyDb });
  assert.equal(legacyDb.prepare(
    'SELECT version FROM moderation_protection_schema WHERE singleton = 1',
  ).get().version, 4);
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM moderation_protections',
  ).get().count, 1);
  assert.equal(legacyDb.prepare(
    'SELECT feature_id FROM moderation_protections',
  ).get().feature_id, 'media:location');
  assert.ok(legacyDb.prepare(
    'SELECT 1 FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
  ).get(PHONE));
  assert.equal(protection.isElevated('media:location', null, LID), false);
  assert.equal(legacyDb.prepare(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'moderation_identity_resolution_audit'",
  ).get().count, 1);
});

test('failed legacy migration rolls back table renames and retains original rows', (t) => {
  const legacyDb = new Database(':memory:');
  t.after(() => legacyDb.close());
  legacyDb.pragma('foreign_keys = ON');
  legacyDb.exec(`
    CREATE TABLE moderation_protections (
      identity_key TEXT NOT NULL,
      protection_type TEXT NOT NULL,
      feature_id TEXT,
      granted_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_identity_aliases (
      identity_key TEXT NOT NULL,
      alias_jid TEXT NOT NULL
    );
    INSERT INTO moderation_protections VALUES
      ('${PHONE}', 'unexpected', NULL, 'operator', 10);
    INSERT INTO moderation_identity_aliases VALUES
      ('${PHONE}', '${PHONE}');
  `);

  assert.throws(() => new ProtectionStore({ db: legacyDb }), /unsupported type/);
  assert.equal(legacyDb.prepare(
    "SELECT COUNT(*) AS count FROM moderation_protections WHERE identity_key = ?",
  ).get(PHONE).count, 1);
  assert.equal(legacyDb.prepare(
    'SELECT COUNT(*) AS count FROM moderation_identity_aliases WHERE identity_key = ?',
  ).get(PHONE).count, 1);
  assert.equal(legacyDb.prepare(
    "SELECT 1 FROM sqlite_master WHERE name = 'moderation_protection_schema'",
  ).get(), undefined);
});

test('gateway applies EXALT precedence and ELEVATE feature scope', (t) => {
  const store = db(t);
  store.protection.grantElevate({
    targetJid: PHONE,
    featureId: 'link',
  });
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'spam',
    targetJid: PHONE,
  }).exempt, false);
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'linkrune',
    targetJid: PHONE,
  }).exempt, true);

  store.protection.grantExalt({ targetJid: PHONE });
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'spam',
    targetJid: PHONE,
  }).exempt, true);
});

test('explicit bans override EXALT in the centralized gateway', async (t) => {
  const store = db(t);
  store.protection.grantExalt({ targetJid: PHONE });
  store.banGlobal(PHONE, 'explicit ban', 'owner@s.whatsapp.net');
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'link',
    targetJid: PHONE,
  }).exempt, false);
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'link',
    targetJid: PHONE,
  }).reason, 'global-ban');
  let actions = 0;
  const globalBanAction = await executeModerationAction({
    db: store,
    feature: 'link',
    targetJid: PHONE,
  }, async () => {
    actions += 1;
    return 'enforced';
  });
  assert.equal(globalBanAction.exempt, false);
  assert.equal(globalBanAction.executed, true);
  assert.equal(actions, 1);

  store.unbanGlobal(PHONE);
  store.banFromGroup(GROUP, PHONE, 'explicit ban', 'owner@s.whatsapp.net');
  assert.equal(moderationGatewayDecision({
    db: store,
    feature: 'link',
    targetJid: PHONE,
    groupJid: GROUP,
  }).reason, 'group-ban');
  const groupBanAction = await executeModerationAction({
    db: store,
    feature: 'link',
    targetJid: PHONE,
    groupJid: GROUP,
  }, async () => {
    actions += 1;
    return 'enforced';
  });
  assert.equal(groupBanAction.exempt, false);
  assert.equal(groupBanAction.executed, true);
  assert.equal(actions, 2);
});

test('manual administrator sanctions bypass protection but still report explicit bans first', async (t) => {
  const store = db(t);
  store.protection.grantExalt({ targetJid: PHONE });
  const request = {
    db: store,
    feature: 'profanity',
    targetJid: PHONE,
    groupJid: GROUP,
    manualAdministratorAction: true,
    action: 'manual-warning-threshold-kick',
  };
  const protectedDecision = moderationGatewayDecision(request);
  assert.equal(protectedDecision.exempt, false);
  assert.equal(protectedDecision.reason, 'manual-administrator-action');

  store.banGlobal(PHONE, 'explicit ban', 'owner@s.whatsapp.net');
  let executed = false;
  const bannedDecision = await executeModerationAction(request, async () => {
    executed = true;
  });
  assert.equal(bannedDecision.reason, 'global-ban');
  assert.equal(bannedDecision.exempt, false);
  assert.equal(bannedDecision.executed, true);
  assert.equal(executed, true);
});

test('protection database records survive reopen', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-protection-'));
  const file = path.join(directory, 'nexus.db');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sharedPhone = '77777777777@s.whatsapp.net';
  const lidA = '7777777777@lid';
  const lidB = '7777777778@lid';
  const first = new NexusDatabase(file);
  first.protection.grantExalt({ targetJid: OTHER });
  first.protection.grantExalt({
    groupMeta: { participants: [{ id: lidA, jid: sharedPhone }] },
    targetJid: lidA,
  });
  first.protection.grantElevate({
    groupMeta: { participants: [{ id: lidB, jid: sharedPhone }] },
    targetJid: lidB,
    featureId: 'link',
  });
  first.close();

  const second = new NexusDatabase(file);
  t.after(() => second.close());
  assert.equal(second.protection.isExalted(null, OTHER, [OTHER]), true);
  assert.equal(second.protection.isExalted(null, sharedPhone), false);
  assert.equal(second.protection.isElevated('link', null, sharedPhone), false);
  assert.equal(second.protection.isExalted(
    { participants: [{ id: lidA, jid: sharedPhone }] },
    lidA,
  ), true);
  assert.equal(second.protection.isElevated(
    'link',
    { participants: [{ id: lidB, jid: sharedPhone }] },
    lidB,
  ), true);
  second.protection.reload();
  assert.equal(second.protection.isExalted(null, OTHER, [OTHER]), true);
  assert.equal(second.protection.isExalted(null, sharedPhone), false);
});

test('protection commands are independently registered with sudo', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const registry = await loadCommands(path.join(root, 'commands'), logger);
  for (const name of ['exalt', 'revoke', 'elevate', 'strip', 'resolvealias']) {
    const command = registry.get(name);
    assert.ok(command, `missing ${name}`);
    assert.equal(command.category, 'domain');
    assert.deepEqual(command.permissions, ['sudo']);
  }
});

test('protection list and info operations show aliases without crossing collisions', async (t) => {
  const store = db(t);
  const sharedPhone = '88888888888@s.whatsapp.net';
  const lidA = '8888888880@lid';
  const lidB = '8888888881@lid';
  const groupA = { participants: [{ id: lidA, jid: sharedPhone }] };
  const groupB = { participants: [{ id: lidB, jid: sharedPhone }] };
  store.protection.grantExalt({ groupMeta: groupA, targetJid: lidA });
  store.protection.grantElevate({
    groupMeta: groupA,
    targetJid: lidA,
    featureId: 'spam',
  });
  store.protection.grantElevate({
    groupMeta: groupB,
    targetJid: lidB,
    featureId: 'link',
  });

  const exaltList = commandContext(store, { args: ['list'] });
  await exaltCommand.execute(exaltList);
  assert.match(exaltList.replies[0], new RegExp(lidA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(exaltList.replies[0], /[0-9a-f]{8}-[0-9a-f]{4}-/i);

  const elevateList = commandContext(store, { args: ['list'] });
  await elevateCommand.execute(elevateList);
  assert.match(elevateList.replies[0], /link/);
  assert.match(elevateList.replies[0], /spam/);
  assert.doesNotMatch(elevateList.replies[0], /[0-9a-f]{8}-[0-9a-f]{4}-/i);

  const info = commandContext(store, {
    args: ['info', lidB],
    groupMeta: groupB,
  });
  await elevateCommand.execute(info);
  assert.match(info.replies[0], /link/);
  assert.doesNotMatch(info.replies[0], /spam/);
});

test('all four protection commands accept reply targets without redundant JIDs', async (t) => {
  const store = db(t);
  const quote = { participant: PHONE, remoteJid: PHONE };

  await exaltCommand.execute(commandContext(store, { quoted: quote }));
  assert.equal(store.protection.isExalted(null, PHONE), true);

  await elevateCommand.execute(commandContext(store, {
    args: ['linkrune'],
    quoted: quote,
  }));
  assert.equal(store.protection.isElevated('link', null, PHONE), true);

  await stripCommand.execute(commandContext(store, {
    args: ['linkrune'],
    quoted: quote,
  }));
  assert.equal(store.protection.isElevated('link', null, PHONE), false);

  await revokeCommand.execute(commandContext(store, { quoted: quote }));
  assert.equal(store.protection.isExalted(null, PHONE), false);
});

test('protection commands accept mentions and direct JIDs in group and DM contexts', async (t) => {
  const store = db(t);
  const exaltGrant = commandContext(store, {
    isGroup: true,
    args: ['@11111111111'],
    targetJid: PHONE,
    mentions: [PHONE],
  });
  await exaltCommand.execute(exaltGrant);
  assert.match(exaltGrant.replies[0], /integrated automated moderation paths/i);
  assert.doesNotMatch(exaltGrant.replies[0], /universal global moderation immunity/i);
  assert.equal(store.protection.isExalted(null, PHONE), true);

  await revokeCommand.execute(commandContext(store, {
    args: [PHONE],
    targetJid: PHONE,
  }));
  assert.equal(store.protection.isExalted(null, PHONE), false);

  await exaltCommand.execute(commandContext(store, {
    args: [PHONE],
    targetJid: PHONE,
  }));
  const elevateGrant = commandContext(store, {
    args: [PHONE, 'spamrune'],
    targetJid: PHONE,
  });
  await elevateCommand.execute(elevateGrant);
  assert.match(elevateGrant.replies[0], /integrated moderation paths/i);
  assert.doesNotMatch(elevateGrant.replies[0], /global moderation immunity/i);
  assert.equal(store.protection.isElevated('spam', null, PHONE), true);
});

test('private reply targeting can fall back to the quoted remote JID', async (t) => {
  const store = db(t);
  await exaltCommand.execute(commandContext(store, {
    quoted: { participant: null, remoteJid: PHONE },
  }));
  assert.equal(store.protection.isExalted(null, PHONE), true);
});
