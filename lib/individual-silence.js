import { nowSeconds, normalizeJid } from './helpers.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS individual_silences (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  moderator_jid TEXT NOT NULL,
  PRIMARY KEY (group_jid, user_jid)
);
`;

function requiredJid(value, label) {
  const jid = normalizeJid(value);
  if (!jid) throw new TypeError(`An individual silence needs a valid ${label}.`);
  return jid;
}

export class IndividualSilenceStore {
  static ensureSchema(db) {
    if (!db || typeof db.exec !== 'function') {
      throw new TypeError('An individual silence store needs a database handle.');
    }
    db.exec(SCHEMA);
  }

  constructor({ db, now = nowSeconds } = {}) {
    if (!db || typeof db.prepare !== 'function') {
      throw new TypeError('An individual silence store needs a database handle.');
    }
    IndividualSilenceStore.ensureSchema(db);
    this.db = db;
    this.now = typeof now === 'function' ? now : nowSeconds;
  }

  set(groupJid, userJid, { expiresAt = null, moderatorJid, createdAt = this.now() } = {}) {
    const group = requiredJid(groupJid, 'group JID');
    const user = requiredJid(userJid, 'user JID');
    const moderator = requiredJid(moderatorJid, 'moderator JID');
    if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) {
      throw new TypeError('An individual silence expiry must be a Unix timestamp in seconds.');
    }
    if (!Number.isSafeInteger(createdAt)) {
      throw new TypeError('An individual silence creation time must be a Unix timestamp in seconds.');
    }

    this.db.prepare(
      `INSERT INTO individual_silences
         (group_jid, user_jid, expires_at, created_at, moderator_jid)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_jid, user_jid) DO UPDATE SET
         expires_at = excluded.expires_at,
         created_at = excluded.created_at,
         moderator_jid = excluded.moderator_jid`,
    ).run(group, user, expiresAt, createdAt, moderator);
    return this.db.prepare(
      'SELECT * FROM individual_silences WHERE group_jid = ? AND user_jid = ?',
    ).get(group, user);
  }

  getActive(groupJid, userJids, at = this.now()) {
    const group = requiredJid(groupJid, 'group JID');
    const users = [...new Set((Array.isArray(userJids) ? userJids : [userJids])
      .map(normalizeJid)
      .filter(Boolean))];
    if (!users.length) return null;

    const placeholders = users.map(() => '?').join(', ');
    return this.db.prepare(
      `SELECT * FROM individual_silences
       WHERE group_jid = ?
         AND user_jid IN (${placeholders})
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC
       LIMIT 1`,
    ).get(group, ...users, at) || null;
  }

  pruneExpired(now = this.now()) {
    if (!Number.isSafeInteger(now)) {
      throw new TypeError('An individual silence pruning time must be a Unix timestamp in seconds.');
    }
    return this.db.prepare(
      'DELETE FROM individual_silences WHERE expires_at IS NOT NULL AND expires_at <= ?',
    ).run(now).changes;
  }

  remove(groupJid, userJid) {
    const group = requiredJid(groupJid, 'group JID');
    const user = requiredJid(userJid, 'user JID');
    const now = this.now();
    const active = this.db.prepare(
      `DELETE FROM individual_silences
       WHERE group_jid = ? AND user_jid = ?
         AND (expires_at IS NULL OR expires_at > ?)`,
    ).run(group, user, now);
    if (active.changes) return active.changes;
    this.db.prepare(
      `DELETE FROM individual_silences
       WHERE group_jid = ? AND user_jid = ? AND expires_at <= ?`,
    ).run(group, user, now);
    return 0;
  }
}
