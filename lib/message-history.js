import { normalizeJid, nowSeconds } from './helpers.js';

export const MESSAGE_HISTORY_RETENTION_SECONDS = 24 * 60 * 60;
export const MESSAGE_HISTORY_RETENTION_GRACE_SECONDS = 60 * 60;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS message_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  sender_jid TEXT NOT NULL,
  sender_identities TEXT NOT NULL,
  message_id TEXT NOT NULL,
  remote_jid TEXT,
  participant_jid TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  key_usable INTEGER NOT NULL DEFAULT 0,
  message_timestamp INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  UNIQUE(group_jid, message_id)
);
CREATE INDEX IF NOT EXISTS idx_message_history_sweep
  ON message_history(group_jid, sender_jid, message_timestamp);
CREATE INDEX IF NOT EXISTS idx_message_history_observed
  ON message_history(observed_at);
CREATE INDEX IF NOT EXISTS idx_message_history_group_time
  ON message_history(group_jid, message_timestamp);
`;

function requiredJid(value, label) {
  const jid = normalizeJid(value);
  if (!jid) throw new TypeError(`A message history record needs a valid ${label}.`);
  return jid;
}

function unixTimestampSeconds(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return null;
  return number > 1e12 ? Math.floor(number / 1000) : number;
}

function serializeAliases(aliases) {
  const normalized = [...new Set((Array.isArray(aliases) ? aliases : aliases ? [aliases] : [])
    .map(normalizeJid)
    .filter(Boolean))];
  return JSON.stringify(normalized);
}

function parseAliases(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed)
      ? parsed.map(normalizeJid).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

export class MessageHistoryStore {
  static ensureSchema(db) {
    if (!db || typeof db.exec !== 'function') {
      throw new TypeError('A message history store needs a database handle.');
    }
    db.exec(SCHEMA);
  }

  constructor({ db, now = nowSeconds } = {}) {
    if (!db || typeof db.prepare !== 'function') {
      throw new TypeError('A message history store needs a database handle.');
    }
    MessageHistoryStore.ensureSchema(db);
    this.db = db;
    this.now = typeof now === 'function' ? now : nowSeconds;
  }

  index({
    groupJid,
    senderJid,
    senderAliases = [],
    key = null,
    messageId = null,
    messageTimestamp = null,
    observedAt = this.now(),
  } = {}) {
    const group = requiredJid(groupJid, 'group JID');
    const sender = requiredJid(senderJid, 'sender JID');
    if (!Number.isSafeInteger(observedAt)) {
      throw new TypeError('A message history observation time must be a Unix timestamp in seconds.');
    }
    const timestamp = unixTimestampSeconds(messageTimestamp);
    if (timestamp === null) {
      throw new TypeError('A message history timestamp must be a Unix timestamp.');
    }

    const resolvedMessageId = typeof key?.id === 'string'
      ? key.id.trim()
      : (typeof messageId === 'string' ? messageId.trim() : '');
    if (!resolvedMessageId) {
      throw new TypeError('A message history record needs a WhatsApp message ID.');
    }

    const remoteJid = normalizeJid(key?.remoteJid);
    const participantJid = normalizeJid(
      key?.participant
      || key?.participantAlt
      || key?.participantPn
      || key?.senderPn,
    );
    const aliasList = Array.isArray(senderAliases)
      ? senderAliases
      : senderAliases ? [senderAliases] : [];
    const aliases = [...new Set([
      sender,
      ...aliasList.map(normalizeJid).filter(Boolean),
    ])];
    const keyUsable = Boolean(
      remoteJid
      && remoteJid === group
      && participantJid,
    );

    const result = this.db.prepare(
      `INSERT OR IGNORE INTO message_history
         (group_jid, sender_jid, sender_identities, message_id, remote_jid,
          participant_jid, from_me, key_usable, message_timestamp, observed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      group,
      sender,
      serializeAliases(aliases),
      resolvedMessageId,
      remoteJid,
      participantJid,
      key?.fromMe === true ? 1 : 0,
      keyUsable ? 1 : 0,
      timestamp,
      observedAt,
    );

    return {
      inserted: result.changes === 1,
      record: this.db.prepare(
        'SELECT * FROM message_history WHERE group_jid = ? AND message_id = ?',
      ).get(group, resolvedMessageId),
    };
  }

  findForSweep({
    groupJid,
    senderJids = [],
    startSeconds,
    endSeconds,
  } = {}) {
    const group = requiredJid(groupJid, 'group JID');
    if (!Number.isSafeInteger(startSeconds) || !Number.isSafeInteger(endSeconds)) {
      throw new TypeError('Message history sweep bounds must be Unix timestamps in seconds.');
    }
    if (endSeconds < startSeconds) {
      throw new RangeError('Message history sweep end time cannot precede start time.');
    }

    const aliases = new Set((Array.isArray(senderJids) ? senderJids : [senderJids])
      .map(normalizeJid)
      .filter(Boolean));
    const rows = this.db.prepare(
      `SELECT * FROM message_history
       WHERE group_jid = ?
         AND message_timestamp >= ?
         AND message_timestamp <= ?
       ORDER BY message_timestamp DESC, id DESC`,
    ).all(group, startSeconds, endSeconds);

    return rows.filter((row) => {
      if (!aliases.size) return false;
      if (aliases.has(row.sender_jid)) return true;
      return parseAliases(row.sender_identities).some((identity) => aliases.has(identity));
    });
  }

  getCoverage({ groupJid } = {}) {
    const group = requiredJid(groupJid, 'group JID');
    const earliest = this.db.prepare(
      `SELECT message_timestamp AS timestamp
       FROM message_history
       WHERE group_jid = ?
       ORDER BY message_timestamp ASC
       LIMIT 1`,
    ).get(group);
    const latest = this.db.prepare(
      `SELECT message_timestamp AS timestamp
       FROM message_history
       WHERE group_jid = ?
       ORDER BY message_timestamp DESC
       LIMIT 1`,
    ).get(group);
    return {
      earliestTimestamp: earliest?.timestamp ?? null,
      latestTimestamp: latest?.timestamp ?? null,
      complete: earliest?.timestamp != null,
    };
  }

  countUnusable({ groupJid } = {}) {
    const group = requiredJid(groupJid, 'group JID');
    return this.db.prepare(
      'SELECT COUNT(*) AS count FROM message_history WHERE group_jid = ? AND key_usable = 0',
    ).get(group).count;
  }

  prune(
    maxAgeSeconds = MESSAGE_HISTORY_RETENTION_SECONDS + MESSAGE_HISTORY_RETENTION_GRACE_SECONDS,
    now = this.now(),
  ) {
    if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
      throw new TypeError('Message history retention must be a non-negative integer.');
    }
    if (!Number.isSafeInteger(now)) {
      throw new TypeError('Message history pruning time must be a Unix timestamp in seconds.');
    }
    return this.db.prepare(
      `DELETE FROM message_history
       WHERE observed_at < ?
         AND message_timestamp < ?`,
    ).run(now - maxAgeSeconds, now - MESSAGE_HISTORY_RETENTION_SECONDS).changes;
  }

  reconstructKey(row) {
    if (!row || row.key_usable !== 1) return null;
    const remoteJid = normalizeJid(row.remote_jid);
    const participantJid = normalizeJid(row.participant_jid);
    if (!remoteJid || !row.message_id || !participantJid) return null;
    return {
      id: row.message_id,
      remoteJid,
      participant: participantJid,
      fromMe: row.from_me === 1,
    };
  }
}
