import { fullFrame } from './formatter.js';
import {
  CommandError,
  commandUsageError,
  isUserJid,
  normalizeJid,
  toUserJid,
  nowSeconds,
} from './helpers.js';
import { canonicalUserJid, identityJids } from './identity.js';
import { isBotAdmin } from './permissions.js';
import { removeParticipant } from './moderation.js';
import { executeModerationAction } from './moderation-gateway.js';

export const PROFANITY_MODES = Object.freeze(['mercy', 'grace', 'exile']);
export const PROFANITY_MODE_SET = new Set(PROFANITY_MODES);
export const PROFANITY_PUNISHMENTS = Object.freeze(['kick']);
export const PROFANITY_PUNISHMENT_SET = new Set(PROFANITY_PUNISHMENTS);
export const PROFANITY_GRACE_PUNISH_AT = 4;
export const PROFANITY_OFFENSE = 'Foul language defiling the domain';

const TOGGLE_ON = new Set(['on', 'true', '1', 'enable', 'enabled']);
const TOGGLE_OFF = new Set(['off', 'false', '0', 'disable', 'disabled']);

const GRACE_WARNING_LINES = Object.freeze({
  1: 'First mark. The King has heard your tongue.',
  2: 'Second mark. The King grows impatient.',
  3: 'Third mark. One more violation and the configured punishment falls.',
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS profanity_violations (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (group_jid, user_jid)
);
CREATE INDEX IF NOT EXISTS idx_profanity_violations_group ON profanity_violations(group_jid);

CREATE TABLE IF NOT EXISTS profanity_events (
  event_id TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profanity_events_processed ON profanity_events(processed_at);
`;

const GROUP_COLUMNS = Object.freeze([
  ['profanity_mode', "TEXT NOT NULL DEFAULT 'grace'"],
  ['profanity_punishment', "TEXT NOT NULL DEFAULT 'kick'"],
]);

function asInt(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function ensureGroupColumns(db) {
  const columns = db.prepare('PRAGMA table_info(groups)').all();
  if (!columns.length) return;
  const have = new Set(columns.map((column) => column.name));
  for (const [name, type] of GROUP_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE groups ADD COLUMN ${name} ${type}`);
  }
}

export function normalizeProfanityMode(mode, fallback = 'grace') {
  const value = String(mode || '').trim().toLowerCase();
  return PROFANITY_MODE_SET.has(value) ? value : fallback;
}

export function normalizeProfanityPunishment(value, fallback = 'kick') {
  const punishment = String(value || '').trim().toLowerCase();
  return PROFANITY_PUNISHMENT_SET.has(punishment) ? punishment : fallback;
}

export function containsProfanity(text, words = []) {
  const normalized = String(text || '').toLowerCase();
  if (!normalized) return false;
  return words.some((word) => {
    if (!word) return false;
    const escaped = String(word).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) return false;
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(normalized);
  });
}

export class ProfanityStore {
  static ensureSchema(db) {
    if (!db || typeof db.exec !== 'function') {
      throw new TypeError('A profanity store needs a database handle.');
    }
    db.exec(SCHEMA);
    ensureGroupColumns(db);
  }

  constructor({ db, now = nowSeconds, transaction } = {}) {
    if (!db || typeof db.prepare !== 'function') {
      throw new TypeError('A profanity store needs a database handle.');
    }
    ProfanityStore.ensureSchema(db);
    this.db = db;
    this.now = typeof now === 'function' ? now : nowSeconds;
    this.transaction =
      typeof transaction === 'function' ? transaction : (fn) => this.db.transaction(fn)();
  }

  getSetting(groupJid) {
    const row = this.db
      .prepare('SELECT profanity, profanity_mode, profanity_punishment FROM groups WHERE jid = ?')
      .get(groupJid);
    if (!row) return null;
    return {
      enabled: asInt(row.profanity),
      mode: row.profanity_mode,
      punishment: row.profanity_punishment,
    };
  }

  setSetting(groupJid, patch = {}) {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO groups (jid, created_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(jid) DO NOTHING`,
      )
      .run(groupJid, now, now);
    const current = this.getSetting(groupJid) || { enabled: 0, mode: 'grace', punishment: 'kick' };
    const enabled = patch.enabled === undefined
      ? asInt(current.enabled)
      : (patch.enabled ? 1 : 0);
    const mode = normalizeProfanityMode(
      patch.mode === undefined ? current.mode : patch.mode,
    );
    const punishment = normalizeProfanityPunishment(
      patch.punishment === undefined ? current.punishment : patch.punishment,
    );
    this.db
      .prepare(
        `UPDATE groups
         SET profanity = ?, profanity_mode = ?, profanity_punishment = ?, updated_at = ?
         WHERE jid = ?`,
      )
      .run(enabled, mode, punishment, now, groupJid);
    return this.getSetting(groupJid);
  }

  getViolation(groupJid, userJid) {
    return (
      this.db
        .prepare('SELECT * FROM profanity_violations WHERE group_jid = ? AND user_jid = ?')
        .get(groupJid, userJid) || null
    );
  }

  getViolationCount(groupJid, userJid) {
    return asInt(this.getViolation(groupJid, userJid)?.count, 0);
  }

  incrementViolation(groupJid, userJid, at = this.now()) {
    this.db
      .prepare(
        `INSERT INTO profanity_violations (group_jid, user_jid, count, last_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(group_jid, user_jid) DO UPDATE SET
           count = count + 1,
           last_at = excluded.last_at`,
      )
      .run(groupJid, userJid, at);
    return this.getViolation(groupJid, userJid);
  }

  resetViolation(groupJid, userJid) {
    return this.db
      .prepare('DELETE FROM profanity_violations WHERE group_jid = ? AND user_jid = ?')
      .run(groupJid, userJid).changes;
  }

  claimEvent(eventId, at = this.now()) {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO profanity_events (event_id, processed_at) VALUES (?, ?)')
      .run(eventId, at);
    return result.changes === 1;
  }

  hasEvent(eventId) {
    return Boolean(
      this.db.prepare('SELECT 1 AS ok FROM profanity_events WHERE event_id = ?').get(eventId),
    );
  }

  releaseEvent(eventId) {
    return this.db.prepare('DELETE FROM profanity_events WHERE event_id = ?').run(eventId).changes;
  }

  pruneEvents(maxAgeSeconds = 86400, now = this.now()) {
    return this.db
      .prepare("DELETE FROM profanity_events WHERE processed_at < ? AND event_id NOT LIKE 'mercy:%'")
      .run(now - maxAgeSeconds).changes;
  }
}

export function resolveProfanitySetting(db, groupJid) {
  const stored = db?.profanity?.getSetting?.(groupJid) || null;
  if (stored) {
    return {
      groupJid,
      enabled: Boolean(asInt(stored.enabled)),
      mode: normalizeProfanityMode(stored.mode),
      punishment: normalizeProfanityPunishment(stored.punishment),
      source: 'profanity',
    };
  }

  const group = typeof db?.getGroup === 'function' ? db.getGroup(groupJid) : null;
  if (group && group.profanity !== undefined && group.profanity !== null) {
    return {
      groupJid,
      enabled: Boolean(asInt(group.profanity)),
      mode: normalizeProfanityMode(group.profanity_mode),
      punishment: normalizeProfanityPunishment(group.profanity_punishment),
      source: 'legacy',
    };
  }

  return {
    groupJid,
    enabled: false,
    mode: 'grace',
    punishment: 'kick',
    source: 'default',
  };
}

export function describeProfanitySetting(setting) {
  if (!setting?.enabled) return 'DORMANT';
  return `ACTIVE (${String(setting.mode || 'grace').toUpperCase()} / ${String(setting.punishment || 'kick').toUpperCase()})`;
}

function warningText(mode, count, extra = []) {
  const lines = [
    `🩸 MODE: ${String(mode).toUpperCase()}`,
    `⛓ OFFENSE: ${PROFANITY_OFFENSE}`,
    ...extra,
  ];
  if (mode === 'grace') {
    lines.push(`👁 MARKS: ${count}/${PROFANITY_GRACE_PUNISH_AT - 1}`);
    lines.push(GRACE_WARNING_LINES[count] || 'The ward has marked this soul.');
  } else if (mode === 'mercy') {
    lines.push('👁 MARK: a single warning. No further punishment in Mercy.');
  }
  return fullFrame('🩸 PROFANITY WARD', lines);
}

function failureText(failures) {
  return fullFrame('⚠️ PROFANITY WARD FAILED', [
    'The ward acted, but not every operation succeeded.',
    ...failures.map((entry) => `▸ ${entry}`),
  ]);
}

function punishmentText(punishment, extra = []) {
  return fullFrame('☠️ PROFANITY WARD', [
    `⛓ OFFENSE: ${PROFANITY_OFFENSE}`,
    `🩸 VERDICT: ${String(punishment).toUpperCase()}`,
    ...extra,
  ]);
}

async function deleteMessage(sock, chatJid, msg, logger) {
  if (!msg?.key) return { ok: false, reason: 'no-key' };
  try {
    await sock.sendMessage(chatJid, { delete: msg.key });
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Profanity deletion failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

async function sendNotice(sock, chatJid, content, mentions, logger) {
  try {
    await sock.sendMessage(chatJid, { text: content, ...(mentions?.length ? { mentions } : {}) });
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Profanity notice failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

async function applyKick({ sock, groupJid, targetJid, groupMeta, botJid, db, actorJid, reason, logger }) {
  if (!isBotAdmin(groupMeta, botJid)) {
    return { ok: false, reason: 'The vessel lacks admin power to banish this soul.' };
  }
  try {
    await removeParticipant({ sock, groupJid, targetJid });
    db?.logModeration?.(groupJid, 'profanity-kick', targetJid, actorJid || botJid, reason);
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Profanity kick failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

async function applyConfiguredPunishment({
  punishment = 'kick',
  sock,
  groupJid,
  targetJid,
  groupMeta,
  botJid,
  db,
  actorJid,
  reason,
  logger,
}) {
  const kind = String(punishment || '').trim().toLowerCase();
  if (kind === 'kick') {
    return applyKick({ sock, groupJid, targetJid, groupMeta, botJid, db, actorJid, reason, logger });
  }
  return { ok: false, reason: `Unsupported punishment "${kind}".` };
}

function profanityIdentity(groupMeta, userJid) {
  const target = normalizeJid(userJid);
  const ids = identityJids(groupMeta, target);
  return {
    userJid: target,
    canonicalJid: canonicalUserJid(groupMeta, target) || target,
    ids: ids.length ? ids : (target ? [target] : []),
  };
}

function adoptIdentityViolations(db, groupJid, userJid, groupMeta) {
  const identity = profanityIdentity(groupMeta, userJid);
  const target = identity.userJid;
  if (!target || !db?.profanity) return identity;
  let extra = 0;
  for (const id of identity.ids) {
    if (id === target) continue;
    extra += db.profanity.getViolationCount(groupJid, id);
    db.profanity.resetViolation(groupJid, id);
  }
  for (let index = 0; index < extra; index += 1) {
    db.profanity.incrementViolation(groupJid, target);
  }
  return identity;
}

export async function enforceProfanityViolation(options = {}) {
  const {
    db,
    chatJid,
    userJid,
    groupMeta = null,
  } = options;
  const execution = await executeModerationAction({
    db,
    feature: 'profanity',
    targetJid: userJid,
    groupJid: chatJid,
    groupMeta,
    action: 'profanity-violation',
  }, () => enforceProfanityViolationConsequences(options));
  if (execution.exempt) {
    return {
      deleted: false,
      warned: false,
      punished: false,
      count: 0,
      failures: [],
      reset: false,
      exempt: true,
      exemption: execution.reason,
    };
  }
  if (execution.failed) {
    throw new Error(`Automated profanity enforcement failed: ${execution.error}`);
  }
  return execution.result;
}

async function enforceProfanityViolationConsequences({
  db,
  sock,
  logger,
  chatJid,
  userJid,
  mode,
  punishment = 'kick',
  msg = null,
  groupMeta = null,
  botJid = null,
  notify = true,
  extraLines = [],
} = {}) {
  const identity = adoptIdentityViolations(db, chatJid, userJid, groupMeta);
  const targetJid = identity.userJid || userJid;
  const failures = [];
  let deleted = false;
  let warned = false;
  let punished = false;
  let count = db.profanity.getViolationCount(chatJid, targetJid);

  if (msg) {
    const deletion = await deleteMessage(sock, chatJid, msg, logger);
    deleted = deletion.ok;
    if (!deletion.ok) failures.push(`Delete failed: ${deletion.reason}`);
  }

  const noticeExtra = [
    ...extraLines,
    ...failures.map((entry) => `⚠️ ${entry}`),
  ];

  if (mode === 'mercy') {
    const alreadyWarned = identity.ids.some((id) => db.profanity.hasEvent(`mercy:${chatJid}:${id}`));
    if (alreadyWarned) {
      return { deleted, warned: false, punished: false, count, failures, reset: false, alreadyWarned: true };
    }
    if (notify) {
      const notice = warningText(mode, 1, noticeExtra);
      const sent = await sendNotice(sock, chatJid, notice, [targetJid], logger);
      warned = sent.ok;
      if (sent.ok) db.profanity.claimEvent(`mercy:${chatJid}:${targetJid}`);
      else failures.push(`Warning failed: ${sent.reason}`);
    }
    return { deleted, warned, punished: false, count, failures, reset: false };
  }

  const punishmentArgs = {
    punishment,
    sock,
    groupJid: chatJid,
    targetJid,
    groupMeta,
    botJid,
    db,
    actorJid: botJid,
    logger,
  };

  if (mode === 'exile') {
    const result = await applyConfiguredPunishment({
      ...punishmentArgs,
      reason: PROFANITY_OFFENSE,
    });
    punished = result.ok;
    if (!result.ok) failures.push(`Punishment failed: ${result.reason}`);
    if (notify) {
      const text = punished
        ? punishmentText(punishment, noticeExtra)
        : failureText(failures);
      const sent = await sendNotice(sock, chatJid, text, [targetJid], logger);
      if (!sent.ok) failures.push(`Notice failed: ${sent.reason}`);
    }
    return { deleted, warned: false, punished, count, failures, reset: punished };
  }

  const next = db.profanity.incrementViolation(chatJid, targetJid);
  count = next.count;

  if (count < PROFANITY_GRACE_PUNISH_AT) {
    const notice = warningText('grace', count, noticeExtra);
    if (notify) {
      const sent = await sendNotice(sock, chatJid, notice, [targetJid], logger);
      warned = sent.ok;
      if (!sent.ok) failures.push(`Warning failed: ${sent.reason}`);
    }
    return { deleted, warned, punished: false, count, failures, reset: false };
  }

  const result = await applyConfiguredPunishment({
    ...punishmentArgs,
    reason: `${PROFANITY_OFFENSE} (Grace ${count})`,
  });
  punished = result.ok;
  if (!result.ok) {
    failures.push(`Punishment failed: ${result.reason}`);
  } else {
    for (const id of identity.ids) {
      db.profanity.resetViolation(chatJid, id);
    }
  }
  if (notify) {
    const text = punished
      ? punishmentText(punishment, noticeExtra)
      : failureText(failures);
    const sent = await sendNotice(sock, chatJid, text, [targetJid], logger);
    if (!sent.ok) failures.push(`Notice failed: ${sent.reason}`);
  }
  return { deleted, warned: false, punished, count, failures, reset: punished };
}

function helpLines(ctx) {
  const prefix = ctx.prefix || '!';
  return [
    `${prefix}profanity [on|off]`,
    `${prefix}profanity mercy|grace|exile`,
    `${prefix}profanity punish kick`,
    `${prefix}profanity reset @user`,
    `${prefix}profanity status`,
    `${prefix}profanity help`,
    'Mercy deletes the foul speech and warns once. Later violations are still deleted, never punished.',
    'Grace warns on violations 1, 2 and 3. The configured punishment falls on violation 4.',
    'Exile deletes the foul speech and applies the configured punishment immediately.',
  ];
}

function statusLines(ctx, setting) {
  const count = ctx.targetJid
    ? ctx.db.profanity.getViolationCount(ctx.chatJid, ctx.targetJid)
    : null;
  const lines = [
    `🩸 STATUS: ${describeProfanitySetting(setting)}`,
    `👁 MODE: ${String(setting.mode).toUpperCase()}`,
    `☠️ PUNISHMENT: ${String(setting.punishment).toUpperCase()}`,
  ];
  if (setting.mode === 'grace') {
    lines.push('Grace warns on marks 1-3. Punishment falls on mark 4, then the ledger is wiped.');
  } else if (setting.mode === 'mercy') {
    lines.push('Mercy never punishes. One warning is inscribed; later fouls are still erased.');
  } else {
    lines.push('Exile applies the configured punishment on the first foul word.');
  }
  if (count != null) {
    lines.push(`👁 MARKS FOR TARGET: ${count}`);
  }
  return lines;
}

export async function executeProfanityCommand(ctx) {
  if (!ctx.isGroup) {
    throw new CommandError('This ward is configured inside a group.');
  }
  if (!ctx.isOwner && !ctx.isSudo && !ctx.isAdmin) {
    throw new CommandError('Only group admins may configure this ward.');
  }

  const args = ctx.args.map((arg) => String(arg).toLowerCase());
  const action = args[0] || '';

  if (action === 'help') {
    await ctx.reply(fullFrame('🩸 PROFANITY WARD', helpLines(ctx)));
    return;
  }

  if (action === 'reset') {
    const target = normalizeJid(ctx.targetJid || toUserJid(ctx.args[1]));
    if (!isUserJid(target)) {
      throw commandUsageError('Mention a soul to clear this ward only. Unscoped reset is refused.');
    }
    const ids = identityJids(ctx.groupMeta, target);
    const unique = ids.length ? ids : [target];
    let changes = 0;
    for (const id of unique) {
      changes += ctx.db.profanity.resetViolation(ctx.chatJid, id);
      ctx.db.profanity.releaseEvent(`mercy:${ctx.chatJid}:${id}`);
    }
    ctx.db.logAudit?.(ctx.senderJid, 'profanity-reset', target, ctx.chatJid);
    await ctx.reply(
      fullFrame('🩸 PROFANITY WARD', [
        `🩸 SOUL: @${target.split('@')[0]}`,
        `⛓ MARKS CLEARED: ${changes ? 'YES' : 'NONE WERE STORED'}`,
        'Only this ward, this soul, and this domain were touched.',
      ]),
      { mentions: [target] },
    );
    return;
  }

  if (!action) {
    const current = resolveProfanitySetting(ctx.db, ctx.chatJid);
    ctx.db.profanity.setSetting(ctx.chatJid, { enabled: !current.enabled });
    const setting = resolveProfanitySetting(ctx.db, ctx.chatJid);
    await ctx.reply(fullFrame('🩸 PROFANITY WARD', statusLines(ctx, setting)));
    return;
  }

  const patch = {};
  let recognized = action === 'status';
  const tokens = action === 'status' ? args.slice(1) : args;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (TOGGLE_ON.has(token)) {
      patch.enabled = true;
      recognized = true;
      continue;
    }
    if (TOGGLE_OFF.has(token)) {
      patch.enabled = false;
      recognized = true;
      continue;
    }
    if (token === 'status') {
      recognized = true;
      continue;
    }
    if (PROFANITY_MODE_SET.has(token)) {
      patch.mode = token;
      recognized = true;
      continue;
    }
    if (token === 'punish' || token === 'punishment') {
      const next = String(tokens[index + 1] || '').toLowerCase();
      if (next !== 'kick') throw commandUsageError('Supported punishment: kick.');
      patch.punishment = 'kick';
      recognized = true;
      index += 1;
      continue;
    }
    throw commandUsageError(`Unknown profanity argument "${token}". Use ${ctx.prefix || '!'}profanity help.`);
  }

  if (!recognized) {
    throw commandUsageError(`Use ${ctx.prefix || '!'}profanity help.`);
  }

  const hasPatch = Object.keys(patch).length > 0;
  if (hasPatch) {
    ctx.db.profanity.setSetting(ctx.chatJid, patch);
    ctx.db.logModeration?.(
      ctx.chatJid,
      'profanity-config',
      null,
      ctx.senderJid,
      JSON.stringify(patch),
    );
  }

  const setting = resolveProfanitySetting(ctx.db, ctx.chatJid);
  await ctx.reply(fullFrame('🩸 PROFANITY WARD', [
    ...statusLines(ctx, setting),
    '',
    `> ${ctx.prefix || '!'}profanity help`,
  ]));
  return { patched: hasPatch, patch, setting };
}
