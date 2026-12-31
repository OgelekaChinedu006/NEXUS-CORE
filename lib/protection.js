import { randomUUID } from 'node:crypto';
import { normalizeJid, isUserJid } from './helpers.js';
import {
  identityJids,
  participantAliases,
  resolveParticipantIdentity,
} from './identity.js';

export const CANONICAL_FEATURE_IDS = Object.freeze([
  'link',
  'spam',
  'bot',
  'mention',
  'call',
  'group-status',
  'profanity',
  'media:sticker',
  'media:image',
  'media:video',
  'media:audio',
  'media:document',
]);

const LEGACY_UNSUPPORTED_FEATURE_ALIASES = new Map([
  ['location', 'media:location'],
  ['contact', 'media:contact'],
  ['view-once', 'media:view-once'],
]);

const FEATURE_ALIASES = new Map([
  ['linkrune', 'link'],
  ['anti-link', 'link'],
  ['antispam', 'spam'],
  ['spamrune', 'spam'],
  ['botrune', 'bot'],
  ['antibot', 'bot'],
  ['antimention', 'mention'],
  ['anti-mention', 'mention'],
  ['callrune', 'call'],
  ['anticall', 'call'],
  ['groupstatus', 'group-status'],
  ['status', 'group-status'],
  ['media', 'media:image'],
  ['image', 'media:image'],
  ['video', 'media:video'],
  ['audio', 'media:audio'],
  ['document', 'media:document'],
  ['sticker', 'media:sticker'],
]);

const SCHEMA_VERSION = 4;
const PROTECTION_TABLE = 'moderation_protections';
const ALIAS_TABLE = 'moderation_identity_aliases';

export function resolveFeatureId(value) {
  const feature = String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!feature) return null;
  const alias = FEATURE_ALIASES.get(feature);
  if (alias) return alias;
  if (feature.startsWith('media:')) {
    const category = feature.slice('media:'.length);
    return CANONICAL_FEATURE_IDS.includes(`media:${category}`)
      ? `media:${category}`
      : null;
  }
  return CANONICAL_FEATURE_IDS.includes(feature) ? feature : null;
}

export function resolveStoredFeatureId(value) {
  const feature = String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!feature) return null;
  const activeFeature = resolveFeatureId(feature);
  if (activeFeature) return activeFeature;
  return LEGACY_UNSUPPORTED_FEATURE_ALIASES.get(feature) || feature;
}

export function validFeatureList() {
  return CANONICAL_FEATURE_IDS.join(', ');
}

function normalizeAlias(value) {
  const alias = normalizeJid(value);
  return isUserJid(alias) ? alias : null;
}

function tableExists(db, table) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE moderation_identities (
      identity_key TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_protections (
      identity_key TEXT NOT NULL,
      protection_type TEXT NOT NULL CHECK (protection_type IN ('exalt', 'elevate')),
      feature_id TEXT NOT NULL DEFAULT '',
      granted_by TEXT,
      created_at INTEGER NOT NULL,
      CHECK (
        (protection_type = 'exalt' AND feature_id = '')
        OR
        (protection_type = 'elevate' AND feature_id <> '')
      ),
      PRIMARY KEY (identity_key, protection_type, feature_id),
      FOREIGN KEY (identity_key) REFERENCES moderation_identities(identity_key) ON DELETE CASCADE
    );
    CREATE INDEX idx_moderation_protections_type_feature
      ON moderation_protections(protection_type, feature_id);
    CREATE TABLE moderation_identity_aliases (
      identity_key TEXT NOT NULL,
      alias_jid TEXT NOT NULL CHECK (length(alias_jid) > 0),
      PRIMARY KEY (identity_key, alias_jid),
      FOREIGN KEY (identity_key) REFERENCES moderation_identities(identity_key) ON DELETE CASCADE
    );
    CREATE INDEX idx_moderation_identity_aliases_alias
      ON moderation_identity_aliases(alias_jid);
    CREATE TABLE moderation_ambiguous_aliases (
      alias_jid TEXT PRIMARY KEY NOT NULL CHECK (length(alias_jid) > 0),
      discovered_at INTEGER NOT NULL
    );
    CREATE TABLE moderation_protection_schema (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS moderation_identity_resolution_audit (
      resolution_id INTEGER PRIMARY KEY AUTOINCREMENT,
      alias_jid TEXT NOT NULL,
      target_jid TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      actor_jid TEXT NOT NULL,
      identity_key TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('resolved', 'unresolved')),
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_moderation_identity_resolution_audit_alias
      ON moderation_identity_resolution_audit(alias_jid, created_at);
    INSERT INTO moderation_protection_schema (singleton, version)
      VALUES (1, ${SCHEMA_VERSION});
  `);
}

function migrateLegacySchema(db, hasProtections, hasAliases) {
  db.transaction(() => {
    if (hasProtections) {
      db.exec(`ALTER TABLE ${PROTECTION_TABLE} RENAME TO moderation_protections_legacy`);
    }
    if (hasAliases) {
      db.exec(`ALTER TABLE ${ALIAS_TABLE} RENAME TO moderation_identity_aliases_legacy`);
    }
    createSchema(db);

    const identityKeys = new Set();
    const protectionRows = hasProtections
      ? db.prepare('SELECT * FROM moderation_protections_legacy').all()
      : [];
    const aliasRows = hasAliases
      ? db.prepare('SELECT * FROM moderation_identity_aliases_legacy').all()
      : [];
    for (const row of protectionRows) {
      const key = String(row.identity_key || '').trim();
      if (!key) throw new Error('Legacy protection migration found an empty identity key.');
      identityKeys.add(key);
    }
    for (const row of aliasRows) {
      const key = String(row.identity_key || '').trim();
      if (!key) throw new Error('Legacy protection migration found an empty alias identity key.');
      identityKeys.add(key);
    }

    const insertIdentity = db.prepare(
      'INSERT INTO moderation_identities (identity_key, created_at) VALUES (?, ?)',
    );
    const insertAlias = db.prepare(
      'INSERT OR IGNORE INTO moderation_identity_aliases (identity_key, alias_jid) VALUES (?, ?)',
    );
    const insertAmbiguousAlias = db.prepare(
      'INSERT OR IGNORE INTO moderation_ambiguous_aliases (alias_jid, discovered_at) VALUES (?, ?)',
    );
    const insertProtection = db.prepare(`
      INSERT INTO moderation_protections
        (identity_key, protection_type, feature_id, granted_by, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(identity_key, protection_type, feature_id) DO UPDATE SET
        granted_by = CASE
          WHEN excluded.created_at >= moderation_protections.created_at
          THEN excluded.granted_by ELSE moderation_protections.granted_by END,
        created_at = MAX(moderation_protections.created_at, excluded.created_at)
    `);
    const migrationTime = Math.floor(Date.now() / 1000);
    for (const key of identityKeys) insertIdentity.run(key, migrationTime);

    for (const row of aliasRows) {
      const alias = String(row.alias_jid || '').trim();
      if (alias) insertAlias.run(String(row.identity_key).trim(), alias);
    }
    for (const key of identityKeys) {
      const alias = normalizeAlias(key);
      if (alias) insertAlias.run(key, alias);
    }
    if (hasAliases) {
      for (const row of db.prepare(`
        SELECT alias_jid
        FROM moderation_identity_aliases
        GROUP BY alias_jid
        HAVING COUNT(DISTINCT identity_key) > 1
      `).all()) {
        insertAmbiguousAlias.run(row.alias_jid, migrationTime);
      }
    }

    for (const row of protectionRows) {
      const type = String(row.protection_type || '').toLowerCase();
      if (type !== 'exalt' && type !== 'elevate') {
        throw new Error(`Legacy protection migration found unsupported type "${type}".`);
      }
      const feature = type === 'exalt'
        ? ''
        : String(row.feature_id || '').trim() || 'legacy:unmapped';
      insertProtection.run(
        String(row.identity_key).trim(),
        type,
        feature,
        row.granted_by ?? null,
        Number(row.created_at) || migrationTime,
      );
    }

    if (hasAliases) db.exec('DROP TABLE moderation_identity_aliases_legacy');
    if (hasProtections) db.exec('DROP TABLE moderation_protections_legacy');
  })();
}

function ensureSchema(db) {
  const hasProtections = tableExists(db, PROTECTION_TABLE);
  const hasAliases = tableExists(db, ALIAS_TABLE);
  const hasVersion = tableExists(db, 'moderation_protection_schema');
  if (hasVersion) {
    let version = db.prepare(
      'SELECT version FROM moderation_protection_schema WHERE singleton = 1',
    ).get()?.version;
    if (version === 2) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE moderation_ambiguous_aliases (
            alias_jid TEXT PRIMARY KEY NOT NULL CHECK (length(alias_jid) > 0),
            discovered_at INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO moderation_ambiguous_aliases (alias_jid, discovered_at)
            SELECT alias_jid, ${Math.floor(Date.now() / 1000)}
            FROM moderation_identity_aliases
            GROUP BY alias_jid
            HAVING COUNT(DISTINCT identity_key) > 1;
          UPDATE moderation_protection_schema SET version = 3 WHERE singleton = 1;
        `);
      })();
      version = 3;
    }
    if (version === 3) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS moderation_identity_resolution_audit (
            resolution_id INTEGER PRIMARY KEY AUTOINCREMENT,
            alias_jid TEXT NOT NULL,
            target_jid TEXT NOT NULL,
            group_jid TEXT NOT NULL,
            actor_jid TEXT NOT NULL,
            identity_key TEXT,
            outcome TEXT NOT NULL CHECK (outcome IN ('resolved', 'unresolved')),
            reason TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_moderation_identity_resolution_audit_alias
            ON moderation_identity_resolution_audit(alias_jid, created_at);
          UPDATE moderation_protection_schema SET version = ${SCHEMA_VERSION} WHERE singleton = 1;
        `);
      })();
      version = SCHEMA_VERSION;
    }
    if (version !== SCHEMA_VERSION) {
      throw new Error(`Unsupported moderation protection schema version: ${version}.`);
    }
    if (
      !tableExists(db, 'moderation_identities')
      || !hasProtections
      || !hasAliases
      || !tableExists(db, 'moderation_identity_resolution_audit')
    ) {
      throw new Error('Moderation protection schema metadata does not match its tables.');
    }
    return;
  }

  if (hasProtections || hasAliases) {
    migrateLegacySchema(db, hasProtections, hasAliases);
    return;
  }

  db.transaction(() => createSchema(db))();
}

function createIdentity(target, groupMeta, aliases) {
  const targetJid = normalizeAlias(target);
  const participant = resolveParticipantIdentity(groupMeta, targetJid);
  const foundAliases = identityJids(groupMeta, targetJid, aliases)
    .map(normalizeAlias)
    .filter(Boolean);
  if (participant.participant) {
    foundAliases.push(...participantAliases(participant.participant).map(normalizeAlias).filter(Boolean));
  }
  const knownAliases = [...new Set([targetJid, ...foundAliases].filter(Boolean))];
  const ambiguousAliases = knownAliases.filter((alias) => (
    resolveParticipantIdentity(groupMeta, alias).ambiguous
  ));
  return {
    targetJid,
    aliases: knownAliases,
    ambiguousAliases,
    authoritative: Boolean(participant.participant),
    ambiguous: Boolean(participant.ambiguous),
  };
}

function requireTargetIdentity(identity) {
  if (!identity.targetJid) throw new Error('A valid user JID is required.');
}

export class ProtectionStore {
  static ensureSchema(db) {
    ensureSchema(db);
  }

  constructor({ db, now = () => Math.floor(Date.now() / 1000) }) {
    this.db = db;
    this.now = now;
    this.recordsByIdentity = new Map();
    this.identitiesByAlias = new Map();
    this.ambiguousAliases = new Set();
    this.listeners = new Set();
    ensureSchema(db);
    this.reload();
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('Protection listener must be a function.');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitChange(aliases) {
    const changed = [...new Set(aliases.map(normalizeAlias).filter(Boolean))]
      .filter((alias) => (
        !this.ambiguousAliases.has(alias)
        && (this.identitiesByAlias.get(alias)?.size || 0) <= 1
      ));
    if (!changed.length) return;
    for (const listener of this.listeners) listener(changed);
  }

  reload() {
    const records = new Map();
    const aliasesByIdentity = new Map();
    for (const row of this.db.prepare(
      'SELECT identity_key, protection_type, feature_id, granted_by, created_at FROM moderation_protections',
    ).all()) {
      const record = records.get(row.identity_key) || {
        identity_key: row.identity_key,
        exalt: null,
        elevate: new Map(),
        aliases: new Set(),
      };
      if (row.protection_type === 'exalt') record.exalt = row;
      else if (row.protection_type === 'elevate') record.elevate.set(row.feature_id, row);
      records.set(row.identity_key, record);
    }
    for (const row of this.db.prepare(
      'SELECT identity_key, alias_jid FROM moderation_identity_aliases',
    ).all()) {
      const alias = normalizeAlias(row.alias_jid);
      if (!alias) continue;
      const record = records.get(row.identity_key) || {
        identity_key: row.identity_key,
        exalt: null,
        elevate: new Map(),
        aliases: new Set(),
      };
      record.aliases.add(alias);
      records.set(row.identity_key, record);
      const owners = aliasesByIdentity.get(alias) || new Set();
      owners.add(row.identity_key);
      aliasesByIdentity.set(alias, owners);
    }
    this.recordsByIdentity = records;
    this.identitiesByAlias = aliasesByIdentity;
    this.ambiguousAliases = new Set(this.db.prepare(
      'SELECT alias_jid FROM moderation_ambiguous_aliases',
    ).all().map((row) => normalizeAlias(row.alias_jid)).filter(Boolean));
    return this;
  }

  learnAmbiguity(identity) {
    this.markAmbiguousAliases(identity.ambiguousAliases);
  }

  markAmbiguousAliases(aliases) {
    const newAliases = [...new Set(aliases)]
      .filter((alias) => !this.ambiguousAliases.has(alias));
    if (!newAliases.length) return;
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO moderation_ambiguous_aliases (alias_jid, discovered_at) VALUES (?, ?)',
    );
    const transaction = this.db.transaction(() => {
      for (const alias of newAliases) insert.run(alias, this.now());
    });
    transaction();
    this.reload();
    this.emitChange(newAliases);
  }

  recordAliasResolutionFailure({ targetJid, aliasJid, groupJid, actorJid, reason }) {
    const target = normalizeAlias(targetJid);
    const alias = normalizeAlias(aliasJid);
    const group = normalizeJid(groupJid);
    const actor = normalizeAlias(actorJid);
    if (!target || !alias || !group?.endsWith('@g.us') || !actor) {
      throw new Error('Cannot audit alias resolution without valid participant, alias, group, and operator JIDs.');
    }
    this.db.prepare(`
      INSERT INTO moderation_identity_resolution_audit
        (alias_jid, target_jid, group_jid, actor_jid, identity_key, outcome, reason, created_at)
      VALUES (?, ?, ?, ?, NULL, 'unresolved', ?, ?)
    `).run(alias, target, group, actor, String(reason), this.now());
    return { resolved: false, reason: String(reason) };
  }

  resolveAliasConflict({ groupMeta, targetJid, aliasJid, groupJid, actorJid }) {
    const target = normalizeAlias(targetJid);
    const alias = normalizeAlias(aliasJid);
    const group = normalizeJid(groupJid);
    const actor = normalizeAlias(actorJid);
    if (!target || !alias || !group?.endsWith('@g.us') || !actor) {
      return {
        resolved: false,
        reason: 'A valid participant JID, alias JID, group JID, and operator JID are required.',
      };
    }

    const recordAttempt = (outcome, reason, identityKey = null) => {
      if (outcome === 'unresolved') {
        return this.recordAliasResolutionFailure({
          targetJid: target,
          aliasJid: alias,
          groupJid: group,
          actorJid: actor,
          reason,
        });
      }
      this.db.prepare(`
        INSERT INTO moderation_identity_resolution_audit
          (alias_jid, target_jid, group_jid, actor_jid, identity_key, outcome, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(alias, target, group, actor, identityKey, outcome, reason, this.now());
      return { resolved: outcome === 'resolved', reason, identityKey };
    };

    const targetResolution = resolveParticipantIdentity(groupMeta, target);
    const participant = targetResolution.participant;
    const participantId = normalizeAlias(
      typeof participant === 'string' ? participant : participant?.id,
    );
    if (targetResolution.ambiguous || !participant || participantId !== target) {
      return recordAttempt(
        'unresolved',
        'Fresh group metadata must identify the target by its exact participant ID; alias-only targets are not accepted.',
      );
    }
    if (!participantAliases(participant).map(normalizeAlias).includes(alias)) {
      return recordAttempt('unresolved', 'The selected participant metadata does not contain this alias.');
    }
    const aliasResolution = resolveParticipantIdentity(groupMeta, alias);
    const aliasParticipantId = normalizeAlias(
      typeof aliasResolution.participant === 'string'
        ? aliasResolution.participant
        : aliasResolution.participant?.id,
    );
    if (aliasResolution.ambiguous || aliasParticipantId !== target) {
      return recordAttempt(
        'unresolved',
        'Fresh group metadata maps this alias to multiple participants or does not map it to the selected participant.',
      );
    }
    if (this.ambiguousAliases.has(target) && alias !== target) {
      return recordAttempt(
        'unresolved',
        'The selected participant ID is itself ambiguous in the persisted identity index.',
      );
    }

    const targetOwners = this.identitiesByAlias.get(target) || new Set();
    const aliasOwners = this.identitiesByAlias.get(alias) || new Set();
    if (targetOwners.size > 1 || aliasOwners.size > 1) {
      if (aliasOwners.size > 1) this.markAmbiguousAliases([alias]);
      return recordAttempt(
        'unresolved',
        'Multiple persisted identities still own this participant ID or alias. No identities or protections were merged or changed.',
      );
    }
    if (!this.ambiguousAliases.has(alias)) {
      return recordAttempt('unresolved', 'This alias is not currently marked as ambiguous.');
    }

    const targetKey = targetOwners.size === 1 ? [...targetOwners][0] : null;
    const aliasKey = aliasOwners.size === 1 ? [...aliasOwners][0] : null;
    if (aliasKey && aliasKey !== targetKey) {
      return recordAttempt(
        'unresolved',
        'The alias belongs to a different persisted identity. Metadata cannot authorize merging or reassignment without risking unrelated protections.',
      );
    }

    const identityKey = targetKey || randomUUID();
    const transaction = this.db.transaction(() => {
      if (!targetKey) this.db.prepare(
        'INSERT INTO moderation_identities (identity_key, created_at) VALUES (?, ?)',
      ).run(identityKey, this.now());
      const insertAlias = this.db.prepare(
        'INSERT OR IGNORE INTO moderation_identity_aliases (identity_key, alias_jid) VALUES (?, ?)',
      );
      insertAlias.run(identityKey, target);
      insertAlias.run(identityKey, alias);
      this.db.prepare(
        'DELETE FROM moderation_ambiguous_aliases WHERE alias_jid = ?',
      ).run(alias);
      this.db.prepare(`
        INSERT INTO moderation_identity_resolution_audit
          (alias_jid, target_jid, group_jid, actor_jid, identity_key, outcome, reason, created_at)
        VALUES (?, ?, ?, ?, ?, 'resolved', ?, ?)
      `).run(
        alias,
        target,
        group,
        actor,
        identityKey,
        'Unique authoritative participant metadata confirmed the association; no protection records were merged or removed.',
        this.now(),
      );
    });
    transaction();
    this.reload();
    this.emitChange([target, alias]);
    return {
      resolved: true,
      reason: 'Unique authoritative participant metadata confirmed the association; no protection records were merged or removed.',
      identityKey,
    };
  }

  listAmbiguousAliases() {
    return this.db.prepare(`
      WITH conflicts(alias_jid) AS (
        SELECT alias_jid FROM moderation_ambiguous_aliases
        UNION
        SELECT alias_jid
        FROM moderation_identity_aliases
        GROUP BY alias_jid
        HAVING COUNT(DISTINCT identity_key) > 1
      )
      SELECT conflicts.alias_jid,
        (
          SELECT COUNT(DISTINCT owners.identity_key)
          FROM moderation_identity_aliases AS owners
          WHERE owners.alias_jid = conflicts.alias_jid
        ) AS identity_count,
        (
          SELECT GROUP_CONCAT(DISTINCT related.alias_jid)
          FROM moderation_identity_aliases AS related
          WHERE related.identity_key IN (
            SELECT owners.identity_key
            FROM moderation_identity_aliases AS owners
            WHERE owners.alias_jid = conflicts.alias_jid
          )
          AND related.alias_jid != conflicts.alias_jid
        ) AS related_aliases,
        (
          SELECT GROUP_CONCAT(DISTINCT CASE
            WHEN protections.protection_type = 'exalt' THEN 'EXALT'
            ELSE 'ELEVATE:' || protections.feature_id
          END)
          FROM moderation_protections AS protections
          WHERE protections.identity_key IN (
            SELECT owners.identity_key
            FROM moderation_identity_aliases AS owners
            WHERE owners.alias_jid = conflicts.alias_jid
          )
        ) AS protections
      FROM conflicts
      ORDER BY conflicts.alias_jid
    `).all();
  }

  matchingIdentity(identity) {
    if (!identity || identity.ambiguous || !identity.aliases.length) {
      return { keys: [], ambiguous: Boolean(identity?.ambiguous), foreign: new Set() };
    }
    const collisions = identity.aliases.filter((alias) => (
      (this.identitiesByAlias.get(alias)?.size || 0) > 1
    ));
    this.markAmbiguousAliases(collisions);
    const aliases = identity.aliases.filter((alias) => !this.ambiguousAliases.has(alias));
    if (!aliases.length) {
      return { keys: [], ambiguous: true, foreign: new Set() };
    }
    const ownerKeys = new Set();
    const uniqueOwnerKeys = new Set();
    for (const alias of aliases) {
      const owners = this.identitiesByAlias.get(alias);
      if (!owners) continue;
      for (const key of owners) ownerKeys.add(key);
      if (owners.size === 1) uniqueOwnerKeys.add([...owners][0]);
    }

    if (!identity.authoritative) {
      if (ownerKeys.size > 1) {
        return { keys: [], ambiguous: true, foreign: ownerKeys };
      }
      return { keys: [...ownerKeys], ambiguous: false, foreign: new Set() };
    }

    if (uniqueOwnerKeys.size > 1) {
      const candidates = [...uniqueOwnerKeys].filter((key) => {
        const record = this.recordsByIdentity.get(key);
        return record && [...record.aliases]
          .filter((alias) => !this.ambiguousAliases.has(alias))
          .every((alias) => aliases.includes(alias));
      });
      if (candidates.length > 1) {
        return { keys: candidates, ambiguous: false, foreign: new Set() };
      }
      return { keys: candidates, ambiguous: true, foreign: ownerKeys };
    }

    if (uniqueOwnerKeys.size === 1) {
      const key = [...uniqueOwnerKeys][0];
      const record = this.recordsByIdentity.get(key);
      if (
        record
        && [...record.aliases]
          .filter((alias) => !this.ambiguousAliases.has(alias))
          .every((alias) => aliases.includes(alias))
      ) {
        return { keys: [key], ambiguous: false, foreign: new Set([...ownerKeys].filter((owner) => owner !== key)) };
      }
      return { keys: [], ambiguous: false, foreign: ownerKeys };
    }

    if (ownerKeys.size) return { keys: [], ambiguous: true, foreign: ownerKeys };
    return { keys: [], ambiguous: false, foreign: new Set() };
  }

  matchingRecords(identity) {
    const match = this.matchingIdentity(identity);
    if (match.ambiguous || !match.keys.length) {
      return { ...match, records: [] };
    }
    return {
      ...match,
      records: match.keys.map((key) => this.recordsByIdentity.get(key)).filter(Boolean),
    };
  }

  mutateIdentity(identity, match, operation, { create = false } = {}) {
    if (identity.ambiguous || match.ambiguous) {
      throw new Error('The identity is ambiguous; no protection changes were made.');
    }
    const keys = match.keys;
    if (!keys.length && !create) return { identityKey: null, changed: 0 };
    const targetKey = keys[0] || randomUUID();
    const touchedAliases = new Set(identity.aliases);
    for (const key of keys) {
      for (const alias of this.recordsByIdentity.get(key)?.aliases || []) touchedAliases.add(alias);
    }
    const contestedBefore = new Set([...touchedAliases].filter((alias) => (
      this.ambiguousAliases.has(alias)
      || (this.identitiesByAlias.get(alias)?.size || 0) > 1
    )));

    const insertIdentity = this.db.prepare(
      'INSERT OR IGNORE INTO moderation_identities (identity_key, created_at) VALUES (?, ?)',
    );
    const insertAlias = this.db.prepare(
      'INSERT OR IGNORE INTO moderation_identity_aliases (identity_key, alias_jid) VALUES (?, ?)',
    );
    const copyProtection = this.db.prepare(`
      INSERT INTO moderation_protections
        (identity_key, protection_type, feature_id, granted_by, created_at)
      SELECT ?, protection_type, feature_id, granted_by, created_at
      FROM moderation_protections WHERE identity_key = ?
      ON CONFLICT(identity_key, protection_type, feature_id) DO UPDATE SET
        granted_by = CASE
          WHEN excluded.created_at >= moderation_protections.created_at
          THEN excluded.granted_by ELSE moderation_protections.granted_by END,
        created_at = MAX(moderation_protections.created_at, excluded.created_at)
    `);
    const copyAlias = this.db.prepare(
      'INSERT OR IGNORE INTO moderation_identity_aliases (identity_key, alias_jid) SELECT ?, alias_jid FROM moderation_identity_aliases WHERE identity_key = ?',
    );
    const deleteIdentity = this.db.prepare(
      'DELETE FROM moderation_identities WHERE identity_key = ?',
    );
    const aliasOwnerCount = this.db.prepare(
      'SELECT COUNT(DISTINCT identity_key) AS count FROM moderation_identity_aliases WHERE alias_jid = ?',
    );
    const markAmbiguous = this.db.prepare(
      'INSERT OR IGNORE INTO moderation_ambiguous_aliases (alias_jid, discovered_at) VALUES (?, ?)',
    );
    let changed = false;
    const transaction = this.db.transaction(() => {
      if (insertIdentity.run(targetKey, this.now()).changes) changed = true;
      for (const alias of identity.aliases) {
        if (this.ambiguousAliases.has(alias)) continue;
        const owners = this.identitiesByAlias.get(alias) || new Set();
        if (!owners.size || [...owners].every((key) => keys.includes(key))) {
          if (insertAlias.run(targetKey, alias).changes) changed = true;
        } else if (identity.authoritative) {
          if (insertAlias.run(targetKey, alias).changes) changed = true;
        }
      }
      for (const key of keys) {
        if (key === targetKey) continue;
        if (copyProtection.run(targetKey, key).changes) changed = true;
        if (copyAlias.run(targetKey, key).changes) changed = true;
        if (deleteIdentity.run(key).changes) changed = true;
      }
      for (const alias of touchedAliases) {
        if (aliasOwnerCount.get(alias).count > 1 && markAmbiguous.run(alias, this.now()).changes) {
          changed = true;
        }
      }
      const operationChanges = operation ? operation(targetKey) : 0;
      if (Number(operationChanges) > 0) changed = true;
      return { identityKey: targetKey, changed: operationChanges };
    });

    const result = transaction();
    this.reload();
    this.markAmbiguousAliases([...touchedAliases].filter((alias) => (
      (this.identitiesByAlias.get(alias)?.size || 0) > 1
    )));
    if (changed) {
      this.emitChange([...touchedAliases].filter((alias) => !contestedBefore.has(alias)));
    }
    return result;
  }

  learnIdentity(identity) {
    if (identity.ambiguous) return null;
    const match = this.matchingIdentity(identity);
    if (match.ambiguous || !match.keys.length) return null;
    const needsMerge = match.keys.length > 1;
    const needsAlias = identity.aliases.some((alias) => {
      if (this.ambiguousAliases.has(alias)) return false;
      const owners = this.identitiesByAlias.get(alias);
      return !owners || (!owners.has(match.keys[0]) && !match.foreign.has([...owners][0]));
    });
    const hasSafeForeignAlias = identity.authoritative
      && [...match.foreign].some((key) => {
        const record = this.recordsByIdentity.get(key);
        return identity.aliases.some((alias) => (
          !this.ambiguousAliases.has(alias)
          &&
          !this.identitiesByAlias.get(alias)?.has(match.keys[0])
          &&
          this.identitiesByAlias.get(alias)?.has(key)
          && record
          && [...record.aliases].some((other) => other !== alias && !identity.aliases.includes(other))
        ));
      });
    if (needsMerge || needsAlias || hasSafeForeignAlias) {
      return this.mutateIdentity(identity, match, null);
    }
    return { identityKey: match.keys[0], changed: 0 };
  }

  isExalted(groupMeta, targetJid, aliases = []) {
    const identity = createIdentity(targetJid, groupMeta, aliases);
    this.learnAmbiguity(identity);
    const match = this.matchingRecords(identity);
    if (match.ambiguous) return false;
    this.learnIdentity(identity);
    return match.records.some((record) => Boolean(record?.exalt));
  }

  isElevated(featureId, groupMeta, targetJid, aliases = []) {
    const feature = resolveFeatureId(featureId);
    if (!feature) return false;
    const identity = createIdentity(targetJid, groupMeta, aliases);
    this.learnAmbiguity(identity);
    const match = this.matchingRecords(identity);
    if (match.ambiguous) return false;
    this.learnIdentity(identity);
    return match.records.some((record) => record?.elevate.has(feature));
  }

  isProtected(featureId, groupMeta, targetJid, aliases = []) {
    return this.isExalted(groupMeta, targetJid, aliases)
      || this.isElevated(featureId, groupMeta, targetJid, aliases);
  }

  grant({ type, groupMeta = null, targetJid, aliases = [], featureId = null, grantedBy = null }) {
    if (type !== 'exalt' && type !== 'elevate') throw new Error('Unsupported protection type.');
    const feature = type === 'exalt' ? '' : resolveFeatureId(featureId);
    if (type === 'elevate' && !feature) throw new Error('Unknown ELEVATE feature.');
    const identity = createIdentity(targetJid, groupMeta, aliases);
    requireTargetIdentity(identity);
    this.learnAmbiguity(identity);
    const match = this.matchingIdentity(identity);
    if (identity.ambiguous || match.ambiguous) {
      throw new Error('The identity is ambiguous; no protection was granted.');
    }
    const result = this.mutateIdentity(identity, match, (identityKey) => {
      const exists = this.db.prepare(`
        SELECT 1 FROM moderation_protections
        WHERE identity_key = ? AND protection_type = ? AND feature_id = ?
      `).get(identityKey, type, feature);
      if (exists) return 0;
      this.db.prepare(`
        INSERT INTO moderation_protections
          (identity_key, protection_type, feature_id, granted_by, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(identityKey, type, feature, grantedBy, this.now());
      return 1;
    }, { create: true });
    return { granted: result.changed > 0, duplicate: result.changed === 0, identityKey: result.identityKey };
  }

  grantExalt(options) {
    return this.grant({ ...options, type: 'exalt' });
  }

  grantElevate(options) {
    return this.grant({ ...options, type: 'elevate' });
  }

  revokeExalt({ groupMeta = null, targetJid, aliases = [] }) {
    const identity = createIdentity(targetJid, groupMeta, aliases);
    requireTargetIdentity(identity);
    this.learnAmbiguity(identity);
    const match = this.matchingIdentity(identity);
    if (identity.ambiguous || match.ambiguous) {
      throw new Error('The identity is ambiguous; no protection was removed.');
    }
    const result = this.mutateIdentity(identity, match, (identityKey) => {
      const deletion = this.db.prepare(
        "DELETE FROM moderation_protections WHERE identity_key = ? AND protection_type = 'exalt'",
      ).run(identityKey);
      this.db.prepare(`
        DELETE FROM moderation_identities
        WHERE identity_key = ?
          AND NOT EXISTS (
            SELECT 1 FROM moderation_protections WHERE identity_key = ?
          )
      `).run(identityKey, identityKey);
      return deletion.changes;
    });
    return { removed: result.changed > 0 };
  }

  stripElevate({ groupMeta = null, targetJid, aliases = [], featureId }) {
    const feature = resolveStoredFeatureId(featureId);
    if (!feature) throw new Error('Unknown ELEVATE feature.');
    const identity = createIdentity(targetJid, groupMeta, aliases);
    requireTargetIdentity(identity);
    this.learnAmbiguity(identity);
    const match = this.matchingIdentity(identity);
    if (identity.ambiguous || match.ambiguous) {
      throw new Error('The identity is ambiguous; no protection was removed.');
    }
    const result = this.mutateIdentity(identity, match, (identityKey) => {
      const deletion = this.db.prepare(`
        DELETE FROM moderation_protections
        WHERE identity_key = ? AND protection_type = 'elevate' AND feature_id = ?
      `).run(identityKey, feature);
      this.db.prepare(`
        DELETE FROM moderation_identities
        WHERE identity_key = ?
          AND NOT EXISTS (
            SELECT 1 FROM moderation_protections WHERE identity_key = ?
          )
      `).run(identityKey, identityKey);
      return deletion.changes;
    });
    return { removed: result.changed > 0 };
  }

  listExalt() {
    return this.db.prepare(`
      SELECT p.identity_key, p.granted_by, p.created_at,
             MIN(a.alias_jid) AS alias_jid,
             GROUP_CONCAT(DISTINCT a.alias_jid) AS aliases
      FROM moderation_protections p
      LEFT JOIN moderation_identity_aliases a ON a.identity_key = p.identity_key
      WHERE p.protection_type = 'exalt'
      GROUP BY p.identity_key, p.granted_by, p.created_at
      ORDER BY p.created_at DESC, p.identity_key
    `).all();
  }

  listElevate(targetJid = null, groupMeta = null, aliases = []) {
    if (!targetJid) {
      return this.db.prepare(`
        SELECT p.identity_key, p.feature_id, p.granted_by, p.created_at,
               MIN(a.alias_jid) AS alias_jid
        FROM moderation_protections p
        LEFT JOIN moderation_identity_aliases a ON a.identity_key = p.identity_key
        WHERE p.protection_type = 'elevate'
        GROUP BY p.identity_key, p.feature_id, p.granted_by, p.created_at
        ORDER BY p.created_at DESC, p.identity_key, p.feature_id
      `).all();
    }
    const identity = createIdentity(targetJid, groupMeta, aliases);
    this.learnAmbiguity(identity);
    const match = this.matchingIdentity(identity);
    if (match.ambiguous) return [];
    this.learnIdentity(identity);
    if (!match.keys.length) return [];
    const placeholders = match.keys.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT p.identity_key, p.feature_id, p.granted_by, p.created_at,
             MIN(a.alias_jid) AS alias_jid
      FROM moderation_protections p
      LEFT JOIN moderation_identity_aliases a ON a.identity_key = p.identity_key
      WHERE p.protection_type = 'elevate' AND p.identity_key IN (${placeholders})
      GROUP BY p.identity_key, p.feature_id, p.granted_by, p.created_at
      ORDER BY p.created_at DESC, p.feature_id
    `).all(...match.keys);
  }
}
