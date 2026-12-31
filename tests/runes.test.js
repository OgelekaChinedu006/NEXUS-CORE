import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { proto } from '@whiskeysockets/baileys';
import { createHandler, parseCommand } from '../handler/handler.js';
import { NexusDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { CommandError } from '../lib/helpers.js';
import {
  clearStickerAudioRegistrations,
  installStickerAudioPatch,
  registerStickerAudio,
} from '../lib/sound-sticker-protobuf.js';
import {
  GLOBAL_RUNE_SCOPE,
  MEDIA_RUNE_CATEGORIES,
  RuneStore,
  describeRuneSetting,
  resolveRuneSetting,
} from '../lib/runes.js';
import {
  applyBotCrushZone,
  applyBotLockdown,
  canCrushRemove,
  classifyCall,
  createJoinTracker,
  createPrefixFloodTracker,
  CRUSH_REMOVAL_GUARD_TTL_MS,
  createSpamTracker,
  crushSignals,
  canDeleteIncomingContent,
  detectGroupMention,
  detectInvite,
  detectLink,
  detectMediaRuneCategory,
  enforceRuneViolation,
  extractGroupStatusPublication,
  handleCallRune,
  isExemptFromRunes,
  isStatusMentionOfTarget,
  mediaFingerprint,
  MERCY_WARNING_COOLDOWN_MS,
  normalizeSpamText,
  revokeGroupStatus,
  STATUS_DELETION_UNSUPPORTED,
} from '../lib/rune-engine.js';
import { executeRuneCommand } from '../lib/rune-commands.js';
import { loadCommands } from '../lib/registry.js';
import condemnCommand from '../commands/domain/condemn.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363111111111111@g.us';
const MEMBER = '111@s.whatsapp.net';
const OTHER = '444@s.whatsapp.net';
const ADMIN = '222@s.whatsapp.net';
const SUDO = '333@s.whatsapp.net';
const BOT = '999@s.whatsapp.net';
const OWNER = 'owner@s.whatsapp.net';
const ALLY = '555@s.whatsapp.net';
const CALLER = '666@s.whatsapp.net';
const logger = createLogger({ level: 'silent' });

function freshDb(t) {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function makeConfig(overrides = {}) {
  return {
    prefix: '!',
    ownerJid: OWNER,
    ownerDisplay: 'The Sovereign',
    botName: 'TEST CORE',
    footer: 'POWERED BY TEST CORE',
    version: '1.0.0',
    locale: 'en-GB',
    timezone: 'UTC',
    groupMetadataTtlMs: 1000,
    executionTimeoutMs: 1000,
    rateLimit: { windowMs: 10000, maxCommands: 8, noticeCooldownMs: 1000 },
    security: {
      spamWindowMs: 6000,
      spamThreshold: 7,
      profanityWords: ['badword'],
      actionCooldownMs: 1000,
      maxMentions: 120,
    },
    welcome: {
      defaultText: '{user} entered {group}.',
      defaultGoodbyeText: '{user} left {group}.',
    },
    ...overrides,
  };
}

function makeGroupMeta({ botAdmin = true, extra = [] } = {}) {
  return {
    subject: 'Test Domain',
    desc: 'Obey.',
    size: 4,
    owner: ADMIN,
    participants: [
      { id: MEMBER },
      { id: OTHER },
      { id: ALLY },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: botAdmin ? 'admin' : undefined },
      ...extra,
    ],
  };
}

function makeSocket(groupMeta = makeGroupMeta(), {
  failDelete = false,
  failNotice = false,
  failKick = false,
  failReject = false,
  failBlock = false,
} = {}) {
  const sent = [];
  const settings = [];
  const memberAdd = [];
  const removed = [];
  const rejected = [];
  const blocked = [];
  return {
    user: { id: BOT },
    sent,
    settings,
    memberAdd,
    removed,
    rejected,
    blocked,
    ev: { on() {}, off() {}, removeAllListeners() {} },
    async sendMessage(jid, content, options = {}) {
      if (content?.delete && failDelete) throw new Error('delete refused');
      if (content?.text && failNotice) throw new Error('notice refused');
      sent.push({ jid, content, options });
      return { key: { id: `sent-${sent.length}` } };
    },
    async groupMetadata() {
      return groupMeta;
    },
    async groupParticipantsUpdate(jid, targets, action) {
      if (action === 'remove' && failKick) throw new Error('kick refused');
      if (action === 'remove') removed.push(...targets);
      return [];
    },
    async groupSettingUpdate(jid, setting) {
      settings.push({ jid, setting });
    },
    async groupMemberAddMode(jid, mode) {
      memberAdd.push({ jid, mode });
    },
    async rejectCall(id, from) {
      if (failReject) throw new Error('reject refused');
      rejected.push({ id, from });
    },
    async updateBlockStatus(jid, action) {
      if (failBlock) throw new Error('block refused');
      blocked.push({ jid, action });
    },
  };
}

function makeMessage({
  id = 'MSG1',
  chat = GROUP,
  sender = MEMBER,
  text = 'hello',
  fromMe = false,
  message,
  participantAlt,
  participantPn,
  senderPn,
  messageTimestamp,
} = {}) {
  return {
    key: {
      id,
      remoteJid: chat,
      fromMe,
      ...(sender ? { participant: sender } : {}),
      ...(participantAlt ? { participantAlt } : {}),
      ...(participantPn ? { participantPn } : {}),
      ...(senderPn ? { senderPn } : {}),
    },
    message: message || { conversation: text },
    ...(messageTimestamp != null ? { messageTimestamp } : {}),
  };
}

function makeRegistry() {
  return {
    get: () => null,
    size: 0,
    all: () => [],
    categories: () => [],
  };
}

function createHarness(t, { config = {}, groupMeta, botAdmin = true, socketOptions } = {}) {
  const db = new NexusDatabase(':memory:');
  db.setSetting('access_mode', 'awaken');
  const meta = groupMeta || makeGroupMeta({ botAdmin });
  const socket = makeSocket(meta, socketOptions);
  const handler = createHandler({
    config: makeConfig(config),
    db,
    logger,
    registry: makeRegistry(),
    connection: { state: 'open' },
    services: {},
  });
  handler.attach(socket);
  t.after(() => {
    handler.shutdown();
    db.close();
  });
  return { db, socket, handler, meta };
}

async function sendBurst(handler, socket, {
  prefix,
  count,
  sender = MEMBER,
  chat = GROUP,
  textFor = (index) => `n${index}`,
  messageFor = null,
} = {}) {
  for (let index = 1; index <= count; index += 1) {
    const msg = messageFor
      ? messageFor(index)
      : makeMessage({
        id: `${prefix}${index}`,
        sender,
        chat,
        text: textFor(index),
      });
    await handler.processMessage(socket, msg);
  }
}

function runeCtx(db, overrides = {}) {
  const replies = [];
  const ctx = {
    prefix: '!',
    args: [],
    argsText: '',
    senderJid: ADMIN,
    botJid: BOT,
    targetJid: null,
    targetJids: [],
    isGroup: true,
    isOwner: false,
    isSudo: false,
    isAdmin: true,
    isBotAdmin: true,
    chatJid: GROUP,
    config: makeConfig(),
    db,
    groupMeta: makeGroupMeta(),
    group: db.ensureGroup(GROUP, 'Test Domain'),
    logger,
    sock: makeSocket(),
    reply: async (text, options = {}) => {
      replies.push({ text, options });
      return { ok: true };
    },
    ...overrides,
  };
  return { ctx, replies };
}

test('rune schema is created on fresh and existing databases without dropping columns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runes-'));
  const filePath = path.join(dir, 'nexus-core.db');
  const raw = new Database(filePath);
  raw.exec(`
    CREATE TABLE groups (
      jid TEXT PRIMARY KEY,
      name TEXT,
      antilink INTEGER NOT NULL DEFAULT 0,
      antispam INTEGER NOT NULL DEFAULT 0,
      profanity INTEGER NOT NULL DEFAULT 0,
      max_warnings INTEGER NOT NULL DEFAULT 3,
      member_add_mode TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE warnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid TEXT NOT NULL,
      user_jid TEXT NOT NULL,
      reason TEXT NOT NULL,
      issued_by TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  raw.prepare(
    'INSERT INTO groups (jid, name, antilink, antispam, profanity, max_warnings, created_at, updated_at) VALUES (?, ?, 1, 1, 1, 5, 1, 1)',
  ).run(GROUP, 'Legacy');
  raw.prepare(
    'INSERT INTO warnings (group_jid, user_jid, reason, issued_by, created_at) VALUES (?, ?, ?, ?, 1)',
  ).run(GROUP, MEMBER, 'legacy', ADMIN);
  raw.close();

  const db = new NexusDatabase(filePath);
  t.after(() => {
    db.close();
    fs.unlinkSync(filePath);
  });

  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  assert.ok(tables.includes('rune_settings'));
  assert.ok(tables.includes('rune_violations'));
  assert.ok(tables.includes('rune_events'));
  const groupColumns = db.db.prepare('PRAGMA table_info(groups)').all().map((column) => column.name);
  assert.ok(groupColumns.includes('antilink'));
  assert.ok(groupColumns.includes('antispam'));
  assert.ok(groupColumns.includes('profanity'));
  assert.ok(groupColumns.includes('max_warnings'));
  assert.ok(groupColumns.includes('member_add_mode'));
  assert.equal(db.getGroup(GROUP).antilink, 1);
  assert.equal(db.countWarnings(GROUP, MEMBER), 1);
  RuneStore.ensureSchema(db.db);
  assert.equal(db.getGroup(GROUP).antilink, 1);
  const runeColumns = db.db.prepare('PRAGMA table_info(rune_settings)').all().map((column) => column.name);
  for (const column of [
    'spam_flood_count',
    'spam_flood_window_ms',
    'spam_repeat_text_count',
    'spam_repeat_text_window_ms',
    'spam_repeat_media_count',
    'spam_repeat_media_window_ms',
  ]) {
    assert.ok(runeColumns.includes(column), column);
  }

  const memory = freshDb(t);
  const memoryTables = memory.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  assert.ok(memoryTables.includes('rune_settings'));
});

test('legacy dual-read maps antilink/antispam until an explicit rune setting exists', (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.updateGroup(GROUP, { antilink: 1, antispam: 0 });
  const link = resolveRuneSetting(db, GROUP, 'link');
  const spam = resolveRuneSetting(db, GROUP, 'spam');
  assert.equal(link.enabled, true);
  assert.equal(link.mode, 'grace');
  assert.equal(link.punishment, 'kick');
  assert.equal(link.source, 'legacy');
  assert.equal(spam.enabled, false);
  assert.equal(spam.source, 'legacy');

  db.runes.setSetting(GROUP, 'link', { enabled: false, mode: 'mercy' });
  const overridden = resolveRuneSetting(db, GROUP, 'link');
  assert.equal(overridden.enabled, false);
  assert.equal(overridden.mode, 'mercy');
  assert.equal(overridden.source, 'rune');
  assert.equal(db.getGroup(GROUP).antilink, 1);
  assert.equal(db.getGroup(GROUP).profanity, 0);
});

test('grace counts independently by rune, user and chat and resets only after successful punishment', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const meta = makeGroupMeta();
  const opts = {
    db,
    sock,
    logger,
    groupMeta: meta,
    botJid: BOT,
    deleteOffending: false,
  };

  for (let index = 1; index <= 3; index += 1) {
    const result = await enforceRuneViolation({
      ...opts,
      rune: 'link',
      scope: GROUP,
      chatJid: GROUP,
      userJid: MEMBER,
      mode: 'grace',
    });
    assert.equal(result.warned, true);
    assert.equal(result.punished, false);
    assert.equal(result.count, index);
  }
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 0);
  assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, 'link'), 0);

  const punished = await enforceRuneViolation({
    ...opts,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'grace',
  });
  assert.equal(punished.punished, true);
  assert.equal(punished.reset, true);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
});

test('failed grace punishment retains the count and reports the failure', async (t) => {
  const db = freshDb(t);
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  const sock = makeSocket(makeGroupMeta(), { failKick: true });
  const result = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'grace',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(result.punished, false);
  assert.equal(result.reset, false);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 4);
  assert.ok(result.failures.some((entry) => /kick refused|lacks admin/i.test(entry)));
  assert.ok(sock.sent.some((entry) => /FAILED/.test(entry.content.text || '')));
});

test('mercy warning cooldown suppresses repeat warnings but moderates every violation', async (t) => {
  const db = freshDb(t);
  let now = 1000;
  db.runes.now = () => now;
  const sock = makeSocket();
  const first = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    msg: makeMessage({ id: 'MERCY1' }),
  });
  assert.equal(first.warned, true);
  assert.equal(first.punished, false);

  now += MERCY_WARNING_COOLDOWN_MS / 1000 - 1;
  const second = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    msg: makeMessage({ id: 'MERCY2' }),
  });
  assert.equal(second.alreadyWarned, true);
  assert.equal(second.warned, false);
  assert.equal(second.punished, false);
  assert.equal(sock.sent.filter((entry) => entry.content.delete).length, 2);
  assert.equal(sock.sent.filter((entry) => entry.content.text).length, 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);

  now += 1;
  const afterCooldown = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    msg: makeMessage({ id: 'MERCY3' }),
  });
  assert.equal(afterCooldown.warned, true);
  assert.equal(afterCooldown.punished, false);
  assert.equal(sock.sent.filter((entry) => entry.content.delete).length, 3);
  assert.equal(sock.sent.filter((entry) => entry.content.text).length, 2);
});

test('Rune notices include the matching offender mention in text and metadata', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const mercy = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
    extraLines: ['Already tagged @111'],
  });
  assert.equal(mercy.warned, true);

  const mercyNotice = sock.sent.find((entry) => entry.content.text?.includes('a single warning'));
  assert.ok(mercyNotice.content.text.includes('@111'));
  assert.equal(mercyNotice.content.text.match(/@111/g)?.length, 1);
  assert.deepEqual(mercyNotice.content.mentions, [MEMBER]);
});

test('Grace and successful Exile notices visibly mention their offender', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  for (let count = 0; count < 3; count += 1) {
    await enforceRuneViolation({
      db,
      sock,
      logger,
      rune: 'link',
      scope: GROUP,
      chatJid: GROUP,
      userJid: MEMBER,
      mode: 'grace',
      groupMeta: makeGroupMeta(),
      botJid: BOT,
      deleteOffending: false,
    });
  }
  const graceNotice = sock.sent.find((entry) => entry.content.text?.includes('MARKS:'));
  assert.ok(graceNotice.content.text.includes('@111'));
  assert.deepEqual(graceNotice.content.mentions, [MEMBER]);

  const exileSock = makeSocket();
  await enforceRuneViolation({
    db,
    sock: exileSock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  const exileNotice = exileSock.sent.find((entry) => entry.content.text?.includes('VERDICT:'));
  assert.ok(exileNotice.content.text.includes('@111'));
  assert.deepEqual(exileNotice.content.mentions, [MEMBER]);
});

test('Rune failure notices visibly mention the offender', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket(makeGroupMeta(), { failKick: true });
  const result = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(result.punished, false);

  const failureNotice = sock.sent.find((entry) => entry.content.text?.includes('RUNE FAILED'));
  assert.ok(failureNotice.content.text.includes('@111'));
  assert.deepEqual(failureNotice.content.mentions, [MEMBER]);
});

test('LID Rune notices mention the supplied LID without inventing a phone identity', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const lidJid = '777@lid';
  await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: lidJid,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });

  const notice = sock.sent.find((entry) => entry.content.text?.includes('a single warning'));
  assert.ok(notice.content.text.includes('@777'));
  assert.ok(!notice.content.text.includes('@111'));
  assert.deepEqual(notice.content.mentions, [lidJid]);
});

test('mercy cooldown is independent for each Rune and group', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const enforce = (rune, scope) => enforceRuneViolation({
    db,
    sock,
    logger,
    rune,
    scope,
    chatJid: scope,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });

  assert.equal((await enforce('link', GROUP)).warned, true);
  assert.equal((await enforce('link', GROUP)).warned, false);
  assert.equal((await enforce('spam', GROUP)).warned, true);
  assert.equal((await enforce('link', OTHER_GROUP)).warned, true);
});

test('failed Mercy warning delivery does not start the cooldown', async (t) => {
  const db = freshDb(t);
  const options = {
    db,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  };
  const failed = await enforceRuneViolation({
    ...options,
    sock: makeSocket(makeGroupMeta(), { failNotice: true }),
  });
  assert.equal(failed.warned, false);
  assert.ok(failed.failures.some((entry) => /Warning failed: notice refused/.test(entry)));

  const retry = await enforceRuneViolation({ ...options, sock: makeSocket() });
  assert.equal(retry.warned, true);
});

test('Mercy cooldown reset allows a fresh warning', async (t) => {
  const db = freshDb(t);
  const options = {
    db,
    sock: makeSocket(),
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  };
  assert.equal((await enforceRuneViolation(options)).warned, true);

  const reset = runeCtx(db, { args: ['reset'], targetJid: MEMBER });
  await executeRuneCommand(reset.ctx, 'link');

  assert.equal((await enforceRuneViolation(options)).warned, true);
});

test('mercy warns without accumulating grace counts and exile punishes without warning', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const mercy = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'spam',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(mercy.warned, true);
  assert.equal(mercy.punished, false);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);

  const exileSock = makeSocket();
  const exile = await enforceRuneViolation({
    db,
    sock: exileSock,
    logger,
    rune: 'spam',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(exile.warned, false);
  assert.equal(exile.punished, true);
  assert.deepEqual(exileSock.removed, [MEMBER]);
  assert.ok(!exileSock.sent.some((entry) => /MARKS:/.test(entry.content.text || '')));
});

test('authorized reset is scoped to one rune, user and chat', (t) => {
  const db = freshDb(t);
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.runes.incrementViolation(GROUP, MEMBER, 'spam');
  db.runes.incrementViolation(GROUP, OTHER, 'link');
  db.runes.incrementViolation(OTHER_GROUP, MEMBER, 'link');
  assert.equal(db.runes.resetViolation(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 1);
  assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, 'link'), 1);
});

test('duplicate rune events are claimed once', (t) => {
  const db = freshDb(t);
  assert.equal(db.runes.claimEvent('call-1', 'call'), true);
  assert.equal(db.runes.claimEvent('call-1', 'call'), false);
  assert.equal(db.runes.claimEvent('call-1', 'mention'), true);
});

test('failed deletions are reported and never claimed as success', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket(makeGroupMeta(), { failDelete: true });
  const msg = makeMessage({ id: 'DEL1' });
  const result = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'mercy',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    msg,
  });
  assert.equal(result.deleted, false);
  assert.ok(result.failures.some((entry) => /Delete failed/.test(entry)));
  assert.ok(sock.sent.some((entry) => /Delete failed/.test(entry.content.text || '')));
});

test('owner, sudo, admin and ally are exempt from runes; allies have no moderation powers', () => {
  const meta = makeGroupMeta();
  assert.equal(isExemptFromRunes({ senderJid: OWNER, ownerJid: OWNER, isOwner: true }), true);
  assert.equal(isExemptFromRunes({ senderJid: SUDO, isSudo: true }), true);
  assert.equal(isExemptFromRunes({ senderJid: ADMIN, groupMeta: meta, isAdmin: true }), true);
  assert.equal(isExemptFromRunes({ senderJid: ALLY, isAlly: true }), true);
  assert.equal(isExemptFromRunes({ senderJid: MEMBER, groupMeta: meta }), false);
});

test('an ambiguous creator alias cannot grant a Rune exemption', () => {
  const creator = { id: 'creator@lid', lid: 'shared@lid', admin: 'superadmin' };
  const member = { id: 'member@lid', lid: 'shared@lid' };

  for (const participants of [[creator, member], [member, creator]]) {
    assert.equal(isExemptFromRunes({
      senderJid: 'shared@lid',
      ownerJid: OWNER,
      botJid: BOT,
      groupMeta: { owner: 'shared@lid', participants },
    }), false);
  }
});

test('protocol and nested status-mention wrappers still protect the owner', () => {
  const protocol = {
    key: { id: 'P1', remoteJid: GROUP, participant: MEMBER },
    message: {
      protocolMessage: {
        type: 'STATUS_MENTION_MESSAGE',
        key: { id: 'PROTO1' },
        contextInfo: {
          remoteJid: 'status@broadcast',
          mentionedJid: [OWNER],
          stanzaId: 'PROTO-STATUS',
        },
      },
    },
  };
  const hit = isStatusMentionOfTarget(protocol, { ownerJid: OWNER, botJid: BOT });
  assert.equal(hit.ok, true);
  assert.equal(hit.eventId, 'PROTO-STATUS');
});

test('status mentions of the owner are detected; ordinary @mentions are not', () => {
  const ordinary = {
    key: { id: 'M1', remoteJid: GROUP, participant: MEMBER },
    message: {
      extendedTextMessage: {
        text: 'hello',
        contextInfo: { mentionedJid: [OWNER] },
      },
    },
  };
  assert.equal(isStatusMentionOfTarget(ordinary, { ownerJid: OWNER, botJid: BOT }).ok, false);

  const statusMention = {
    key: { id: 'S1', remoteJid: GROUP, participant: MEMBER },
    message: {
      futureProofMessage: {
        message: {
          statusMentionMessage: {
            message: {
              extendedTextMessage: {
                text: 'status',
                contextInfo: {
                  remoteJid: 'status@broadcast',
                  mentionedJid: [OWNER],
                  stanzaId: 'STATUS1',
                },
              },
            },
          },
        },
      },
    },
  };
  const hit = isStatusMentionOfTarget(statusMention, { ownerJid: OWNER, botJid: BOT });
  assert.equal(hit.ok, true);
  assert.equal(hit.targetJid, OWNER);
  assert.equal(hit.eventId, 'STATUS1');
});

test('bot lockdown never removes members', async () => {
  const sock = makeSocket();
  const db = { updateGroup() {}, logModeration() {} };
  const result = await applyBotLockdown({ sock, groupJid: GROUP, db, actorJid: BOT, logger });
  assert.equal(result.removed, false);
  assert.deepEqual(sock.removed, []);
  assert.equal(sock.settings[0].setting, 'announcement');
  assert.equal(sock.memberAdd[0].mode, 'admin_add');
});

test('crush zone requires join window plus two signals and validates targets', async () => {
  const now = Date.now();
  const mentions = Array.from({ length: 10 }, (_, index) => `${100 + index}@s.whatsapp.net`);
  const signals = crushSignals({
    text: '!attack',
    mentions,
    message: { groupInviteMessage: { groupJid: GROUP } },
    prefixTimestamps: [now, now + 1, now + 2],
  });
  assert.ok(signals.matched >= 2);
  assert.equal(canCrushRemove({ joinedAt: now - 10_000, now, signals }), true);
  assert.equal(canCrushRemove({ joinedAt: now - 70_000, now, signals }), false);

  const sock = makeSocket();
  const db = {
    isOperator: () => false,
    isAlly: () => false,
    updateGroup() {},
    logModeration() {},
  };
  const protectedResult = await applyBotCrushZone({
    sock,
    db,
    logger,
    groupJid: GROUP,
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    ownerJid: OWNER,
    targetJid: ADMIN,
    actorJid: BOT,
    joinedAt: now,
    signals,
    now,
    removalGuard: new Set(),
  });
  assert.equal(protectedResult.removed, false);

  const removed = await applyBotCrushZone({
    sock,
    db,
    logger,
    groupJid: GROUP,
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    ownerJid: OWNER,
    targetJid: MEMBER,
    actorJid: BOT,
    joinedAt: now,
    signals,
    now,
    removalGuard: new Set(),
  });
  assert.equal(removed.removed, true);
  assert.deepEqual(sock.removed, [MEMBER]);
});

test('prefix flood pruning replaces buckets with only unexpired timestamps', () => {
  const tracker = createPrefixFloodTracker({ windowMs: 100 });
  tracker.record(GROUP, MEMBER, 1_000);
  tracker.record(GROUP, MEMBER, 1_050);
  tracker.record(GROUP, MEMBER, 1_200);
  tracker.prune(1_250);

  assert.equal(tracker.size, 1);
  assert.deepEqual(tracker.get(GROUP, MEMBER, 1_250), [1_200]);
  tracker.prune(1_301);
  assert.equal(tracker.size, 0);
});

test('Bot Rune clears prefix history when protection starts and ends', async (t) => {
  const { db, socket, handler, meta } = createHarness(t, { botAdmin: true });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'bot', { enabled: true, mode: 'crush' });
  const now = Date.now();
  handler.joinTracker.record(GROUP, MEMBER, now);
  const invoke = (at, id) => handler.applyBotRune({
    socket,
    msg: {
      key: { id, remoteJid: GROUP, participant: MEMBER },
      message: { groupInviteMessage: { groupJid: GROUP } },
    },
    chatJid: GROUP,
    senderJid: MEMBER,
    groupMeta: meta,
    botJid: BOT,
    text: '!bot',
    mentions: [],
    now: at,
  });

  await invoke(now, 'BOT-TRACK-1');
  assert.equal(handler.prefixFlood.get(GROUP, MEMBER, now).length, 1);
  db.protection.grantElevate({ targetJid: MEMBER, featureId: 'bot' });
  assert.deepEqual(handler.prefixFlood.get(GROUP, MEMBER, now), []);

  await invoke(now + 100, 'BOT-PROTECTED-1');
  await invoke(now + 200, 'BOT-PROTECTED-2');
  assert.deepEqual(handler.prefixFlood.get(GROUP, MEMBER, now + 200), []);
  assert.deepEqual(socket.removed, []);

  assert.equal(db.protection.stripElevate({
    targetJid: MEMBER,
    featureId: 'bot',
  }).removed, true);
  await invoke(now + 300, 'BOT-REVOKED-1');
  await invoke(now + 400, 'BOT-REVOKED-2');
  assert.deepEqual(socket.removed, []);
  await invoke(now + 500, 'BOT-REVOKED-3');
  assert.deepEqual(socket.removed, [MEMBER]);
});

test('crush removal guard expires so later eligible removal can proceed', async () => {
  const now = Date.now();
  const signals = crushSignals({
    text: '!attack',
    mentions: Array.from({ length: 10 }, (_, index) => `${100 + index}@s.whatsapp.net`),
    message: { groupInviteMessage: { groupJid: GROUP } },
    prefixTimestamps: [now, now + 1, now + 2],
  });
  const sock = makeSocket();
  const db = {
    isOperator: () => false,
    isAlly: () => false,
    updateGroup() {},
    logModeration() {},
  };
  const removalGuard = new Map();
  const args = {
    sock,
    db,
    logger,
    groupJid: GROUP,
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    ownerJid: OWNER,
    targetJid: MEMBER,
    actorJid: BOT,
    joinedAt: now,
    signals,
    removalGuard,
  };

  assert.equal((await applyBotCrushZone({ ...args, now })).removed, true);
  assert.equal((await applyBotCrushZone({
    ...args,
    now: now + CRUSH_REMOVAL_GUARD_TTL_MS - 1,
  })).reason, 'duplicate-removal');
  assert.equal((await applyBotCrushZone({
    ...args,
    now: now + CRUSH_REMOVAL_GUARD_TTL_MS,
  })).removed, true);
  assert.equal(sock.removed.length, 2);
});

test('call mercy rejects without blocking; grace blocks only on the fourth qualifying call', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'mercy' });
  const sock = makeSocket();
  const offer = { id: 'C1', from: CALLER, status: 'offer' };
  const mercy = await handleCallRune({ db, sock, logger, ownerJid: OWNER, botJid: BOT, callEvent: offer });
  assert.equal(mercy.rejected, true);
  assert.equal(mercy.blocked, false);
  assert.deepEqual(sock.blocked, []);
  const duplicate = await handleCallRune({ db, sock, logger, ownerJid: OWNER, botJid: BOT, callEvent: offer });
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.reason, 'duplicate');

  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  const graceSock = makeSocket();
  for (let index = 1; index <= 3; index += 1) {
    const result = await handleCallRune({
      db,
      sock: graceSock,
      logger,
      ownerJid: OWNER,
      botJid: BOT,
      callEvent: { id: `G${index}`, from: CALLER, status: 'offer' },
    });
    assert.equal(result.blocked, false);
    assert.equal(result.count, index);
  }
  const fourth = await handleCallRune({
    db,
    sock: graceSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'G4', from: CALLER, status: 'offer' },
  });
  assert.equal(fourth.blocked, true);
  assert.equal(fourth.warned, false);
  assert.equal(fourth.mode, 'grace');
  assert.deepEqual(graceSock.blocked, [{ jid: CALLER, action: 'block' }]);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 0);

  const texts = graceSock.sent.map((entry) => entry.content.text || '');
  assert.equal(texts.filter((text) => /First mark/.test(text)).length, 1);
  assert.equal(texts.filter((text) => /Second mark/.test(text)).length, 1);
  assert.equal(texts.filter((text) => /Third mark/.test(text)).length, 1);
  assert.ok(texts.some((text) => /fourth call is the last/i.test(text)));
});

test('call exile rejects and blocks on the first violation without a preliminary warning', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'exile' });
  const sock = makeSocket();
  const result = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'E1', from: CALLER, status: 'offer' },
  });
  assert.equal(result.skipped, false);
  assert.equal(result.rejected, true);
  assert.equal(result.blocked, true);
  assert.equal(result.warned, false);
  assert.equal(result.mode, 'exile');
  assert.deepEqual(sock.rejected, [{ id: 'E1', from: CALLER }]);
  assert.deepEqual(sock.blocked, [{ jid: CALLER, action: 'block' }]);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 0);
  assert.ok(!sock.sent.some((entry) => /MARKS:/.test(entry.content.text || '')));
  assert.ok(!sock.sent.some((entry) => /First mark/.test(entry.content.text || '')));
  assert.ok(sock.sent.some((entry) => /first call is the last/i.test(entry.content.text || '')));

  const duplicate = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'E1', from: CALLER, status: 'offer' },
  });
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(sock.blocked.length, 1);
});

test('Call Rune checks global bans before privileged and protection exemptions', async (t) => {
  const enabledCallRune = (db) => {
    db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  };
  const handleCall = (db, sock, id, from) => handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id, from, status: 'offer' },
  });

  const privilegedBannedDb = freshDb(t);
  enabledCallRune(privilegedBannedDb);
  privilegedBannedDb.addOperator(SUDO, OWNER);
  privilegedBannedDb.banGlobal(SUDO, 'explicit ban', OWNER);
  const privilegedBannedSocket = makeSocket();
  const privilegedBanned = await handleCall(
    privilegedBannedDb,
    privilegedBannedSocket,
    'BANNED-SUDO-CALL',
    SUDO,
  );
  assert.equal(privilegedBanned.skipped, false);
  assert.equal(privilegedBanned.rejected, true);
  assert.equal(privilegedBannedDb.runes.hasEvent('BANNED-SUDO-CALL', 'call'), true);
  assert.equal(privilegedBannedDb.runes.getViolationCount(GLOBAL_RUNE_SCOPE, SUDO, 'call'), 1);

  const privilegedDb = freshDb(t);
  enabledCallRune(privilegedDb);
  privilegedDb.addOperator(SUDO, OWNER);
  const privilegedSocket = makeSocket();
  const privileged = await handleCall(privilegedDb, privilegedSocket, 'SUDO-CALL', SUDO);
  assert.equal(privileged.skipped, true);
  assert.equal(privileged.reason, 'privileged-caller');
  assert.equal(privilegedDb.runes.hasEvent('SUDO-CALL', 'call'), false);
  assert.equal(privilegedDb.runes.getViolationCount(GLOBAL_RUNE_SCOPE, SUDO, 'call'), 0);
  assert.equal(privilegedSocket.rejected.length, 0);

  for (const [jid, protectionType] of [[CALLER, 'exalt'], [OTHER, 'elevate']]) {
    const db = freshDb(t);
    enabledCallRune(db);
    if (protectionType === 'exalt') {
      db.protection.grantExalt({ targetJid: jid });
    } else {
      db.protection.grantElevate({ targetJid: jid, featureId: 'call' });
    }
    db.banGlobal(jid, 'explicit ban', OWNER);
    const sock = makeSocket();
    const result = await handleCall(db, sock, `BANNED-${protectionType}`, jid);
    assert.equal(result.skipped, false, `${protectionType} must not override a global ban`);
    assert.equal(result.rejected, true);
    assert.equal(db.runes.hasEvent(`BANNED-${protectionType}`, 'call'), true);
    assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, jid, 'call'), 1);
  }

  const protectedDb = freshDb(t);
  enabledCallRune(protectedDb);
  protectedDb.protection.grantExalt({ targetJid: CALLER });
  protectedDb.protection.grantElevate({ targetJid: OTHER, featureId: 'call' });
  const protectedSocket = makeSocket();
  for (const [jid, id] of [[CALLER, 'EXALT-CALL'], [OTHER, 'ELEVATE-CALL']]) {
    const result = await handleCall(protectedDb, protectedSocket, id, jid);
    assert.equal(result.skipped, true);
    assert.equal(result.exempt, true);
    assert.equal(protectedDb.runes.hasEvent(id, 'call'), false);
    assert.equal(protectedDb.runes.getViolationCount(GLOBAL_RUNE_SCOPE, jid, 'call'), 0);
  }
  assert.equal(protectedSocket.rejected.length, 0);
  assert.equal(protectedSocket.blocked.length, 0);
  assert.equal(protectedSocket.sent.length, 0);
});

test('call rune counters are independent per caller and isolated from other runes', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });
  db.runes.incrementViolation(GROUP, CALLER, 'link');
  db.runes.incrementViolation(GROUP, CALLER, 'link');
  db.runes.incrementViolation(GROUP, CALLER, 'link');
  const sock = makeSocket();
  const first = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'I1', from: CALLER, status: 'offer' },
  });
  assert.equal(first.count, 1);
  assert.equal(first.blocked, false);
  const other = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'I2', from: OTHER, status: 'offer' },
  });
  assert.equal(other.count, 1);
  assert.equal(other.blocked, false);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 1);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, OTHER, 'call'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, CALLER, 'link'), 3);

  for (let index = 2; index <= 4; index += 1) {
    await handleCallRune({
      db,
      sock,
      logger,
      ownerJid: OWNER,
      botJid: BOT,
      callEvent: { id: `I1-${index}`, from: CALLER, status: 'offer' },
    });
  }
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 0);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, OTHER, 'call'), 1);
  assert.deepEqual(sock.blocked, [{ jid: CALLER, action: 'block' }]);
});

test('call rune uses callerPn for LID identity and does not block in mercy after repeats', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'mercy' });
  const sock = makeSocket();
  const lid = '777@lid';
  const first = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'PN1', from: lid, callerPn: CALLER, status: 'offer' },
  });
  assert.equal(first.rejected, true);
  assert.equal(first.blocked, false);
  assert.equal(first.warned, true);
  const second = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'PN2', from: lid, callerPn: CALLER, status: 'offer' },
  });
  assert.equal(second.rejected, true);
  assert.equal(second.blocked, false);
  assert.equal(second.warned, false);
  assert.deepEqual(sock.blocked, []);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 0);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, lid, 'call'), 0);

  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'exile' });
  const exileSock = makeSocket();
  const exile = await handleCallRune({
    db,
    sock: exileSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'PN3', from: lid, callerPn: CALLER, status: 'offer' },
  });
  assert.equal(exile.blocked, true);
  assert.equal(exile.warned, false);
  assert.deepEqual(exileSock.blocked, [{ jid: CALLER, action: 'block' }]);
});

test('call rune ignores group calls, owner/sudo callers, and failed reject/block APIs', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  db.addOperator(SUDO, OWNER);
  const sock = makeSocket();
  assert.equal(classifyCall({ id: 'X', from: CALLER, status: 'ringing' }).ok, false);
  const group = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'G', from: CALLER, status: 'offer', isGroup: true },
  });
  assert.equal(group.skipped, true);
  const ownerCall = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'O', from: OWNER, status: 'offer' },
  });
  assert.equal(ownerCall.skipped, true);
  const sudoCall = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'S', from: SUDO, status: 'offer' },
  });
  assert.equal(sudoCall.skipped, true);

  const failSock = makeSocket(makeGroupMeta(), { failReject: true, failBlock: true });
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, CALLER, 'call');
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, CALLER, 'call');
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, CALLER, 'call');
  const failed = await handleCallRune({
    db,
    sock: failSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'F4', from: CALLER, status: 'offer' },
  });
  assert.equal(failed.rejected, false);
  assert.equal(failed.blocked, false);
  assert.ok(failed.failures.length >= 2);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 4);

  const exileFailSock = makeSocket(makeGroupMeta(), { failReject: true, failBlock: true });
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'exile' });
  const exileFailed = await handleCallRune({
    db,
    sock: exileFailSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'EF1', from: OTHER, status: 'offer' },
  });
  assert.equal(exileFailed.rejected, false);
  assert.equal(exileFailed.blocked, false);
  assert.equal(exileFailed.warned, false);
  assert.ok(exileFailed.failures.some((entry) => /Reject failed/i.test(entry)));
  assert.ok(exileFailed.failures.some((entry) => /Block failed/i.test(entry)));
  assert.deepEqual(exileFailSock.blocked, []);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, OTHER, 'call'), 1);
});

test('spam rune fires once at threshold and does not write generic warnings', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await sendBurst(handler, socket, { prefix: 'SP', count: 15, textFor: (index) => String(index) });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'SP15'));
  assert.ok(!socket.sent.some((entry) => entry.content.delete?.id === 'SP1'));
  await handler.processMessage(socket, makeMessage({ id: 'SP15', text: 'repeat' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
});

test('spam rune counts LID and phone aliases of the same member together', async (t) => {
  const lid = '123456789012345@lid';
  const meta = makeGroupMeta({ extra: [{ id: lid, phoneNumber: MEMBER }] });
  meta.participants = meta.participants.filter(({ id }) => id !== MEMBER);
  const { db, socket, handler } = createHarness(t, { groupMeta: meta });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  for (let index = 1; index <= 8; index += 1) {
    await handler.processMessage(socket, makeMessage({ id: `LID${index}`, sender: lid, text: String(index) }));
  }
  for (let index = 9; index <= 15; index += 1) {
    await handler.processMessage(socket, makeMessage({ id: `PN${index}`, sender: MEMBER, text: String(index) }));
  }
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
});

function mediaMessage({ id, sender = MEMBER, sha, enc, mediaKey, directPath, mimetype = 'image/jpeg' } = {}) {
  return makeMessage({
    id,
    sender,
    text: '',
    message: {
      imageMessage: {
        mimetype,
        ...(sha ? { fileSha256: sha } : {}),
        ...(enc ? { fileEncSha256: enc } : {}),
        ...(mediaKey ? { mediaKey } : {}),
        ...(directPath ? { directPath } : {}),
      },
    },
  });
}

test('spam tracker normalizes text and fingerprints media without MIME-only matches', () => {
  assert.equal(normalizeSpamText('  Hello   WORLD  '), 'hello world');
  assert.equal(normalizeSpamText('HELLO WORLD'), 'hello world');
  const same = mediaFingerprint({ imageMessage: { mimetype: 'image/jpeg', fileSha256: 'abc' } });
  const otherMime = mediaFingerprint({ imageMessage: { mimetype: 'image/png', fileSha256: 'abc' } });
  const otherSha = mediaFingerprint({ imageMessage: { mimetype: 'image/jpeg', fileSha256: 'xyz' } });
  assert.equal(same, otherMime);
  assert.notEqual(same, otherSha);
  assert.equal(mediaFingerprint({ imageMessage: { mimetype: 'image/jpeg' } }), null);
  assert.ok(mediaFingerprint({ imageMessage: { fileEncSha256: 'enc1' } }));
  assert.ok(mediaFingerprint({ imageMessage: { mediaKey: 'k', directPath: '/p/1' } }));
  assert.equal(mediaFingerprint({ imageMessage: { mediaKey: 'k' } }), null);
});

test('spam tracker counts distinct messages, skips duplicates, and locks one incident', () => {
  const tracker = createSpamTracker();
  const limits = {
    floodCount: 15,
    floodWindowMs: 5000,
    repeatTextCount: 3,
    repeatTextWindowMs: 10000,
    repeatMediaCount: 3,
    repeatMediaWindowMs: 10000,
  };
  const base = Date.now();
  const observe = (id, text, at = base) => tracker.observe({
    groupJid: GROUP,
    senderJids: [MEMBER],
    msg: makeMessage({ id, text }),
    text,
    now: at,
    limits,
  });

  for (let index = 1; index <= 14; index += 1) {
    assert.equal(observe(`F${index}`, `t${index}`).hit, false);
  }
  const fifteenth = observe('F15', 't15');
  assert.equal(fifteenth.hit, true);
  assert.equal(fifteenth.enforce, true);
  assert.deepEqual(fifteenth.categories, ['flood']);
  assert.equal(fifteenth.extraDeletes.length, 0);

  const dup = observe('F15', 't15');
  assert.equal(dup.duplicate, true);
  assert.equal(dup.hit, false);

  const sixteenth = observe('F16', 't16');
  assert.equal(sixteenth.hit, true);
  assert.equal(sixteenth.enforce, false);

  const later = observe('F17', 't17', base + 6000);
  assert.equal(later.hit, false);

  for (let index = 18; index <= 30; index += 1) {
    assert.equal(observe(`F${index}`, `t${index}`, base + 6000).hit, false);
  }
  const renewed = observe('F31', 't31', base + 6000);
  assert.equal(renewed.hit, true);
  assert.equal(renewed.enforce, true);
});

test('spam rune flood waits until fifteen distinct messages then deletes only the triggering one', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await sendBurst(handler, socket, { prefix: 'FL', count: 14 });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.ok(!socket.sent.some((entry) => entry.content.delete));

  await handler.processMessage(socket, makeMessage({ id: 'FL15', text: 'n15' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'FL15'));
  assert.ok(!socket.sent.some((entry) => ['FL1', 'FL2', 'FL3', 'FL4'].includes(entry.content.delete?.id)));

  await handler.processMessage(socket, makeMessage({ id: 'FL16', text: 'n16' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'FL16'));
});

test('spam rune repeated text hits on the third copy and keeps the first', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await handler.processMessage(socket, makeMessage({ id: 'RT1', text: '  Hello   WORLD  ' }));
  await handler.processMessage(socket, makeMessage({ id: 'RT2', text: 'hello world' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  await handler.processMessage(socket, makeMessage({ id: 'RT3', text: 'HELLO WORLD' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'RT3'));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'RT2'));
  assert.ok(!socket.sent.some((entry) => entry.content.delete?.id === 'RT1'));

  await handler.processMessage(socket, makeMessage({ id: 'RT4', text: 'hello world' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'RT4'));
});

test('spam rune repeated media hits on the third matching fingerprint and ignores MIME-only sameness', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', {
    enabled: true,
    mode: 'grace',
    spamFloodCount: 50,
    spamFloodWindowMs: 5000,
  });
  await handler.processMessage(socket, mediaMessage({ id: 'MD1', sha: 'same-hash' }));
  await handler.processMessage(socket, mediaMessage({ id: 'MD2', sha: 'same-hash', mimetype: 'image/png' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  await handler.processMessage(socket, mediaMessage({ id: 'MD3', sha: 'same-hash' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'MD3'));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'MD2'));
  assert.ok(!socket.sent.some((entry) => entry.content.delete?.id === 'MD1'));

  await handler.processMessage(socket, mediaMessage({ id: 'MD4', sha: 'other-hash', mimetype: 'image/jpeg' }));
  await handler.processMessage(socket, mediaMessage({ id: 'MD5', sha: 'other-hash' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(!socket.sent.some((entry) => entry.content.delete?.id === 'MD4'));
});

test('spam rune flood and repeat together still count as one incident', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await sendBurst(handler, socket, { prefix: 'MX', count: 15, textFor: () => 'same burst' });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  const deletes = socket.sent.filter((entry) => entry.content.delete).map((entry) => entry.content.delete.id);
  assert.ok(deletes.includes('MX15'));
  assert.ok(!deletes.includes('MX1'));
});

test('spam rune counters stay independent per user, group and category', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.ensureGroup(OTHER_GROUP, 'Other Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  db.runes.setSetting(OTHER_GROUP, 'spam', { enabled: true, mode: 'grace' });
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });

  await sendBurst(handler, socket, { prefix: 'IND', count: 14, textFor: (index) => `m${index}` });
  await handler.processMessage(socket, makeMessage({ id: 'U2A', sender: OTHER, text: 'x' }));
  await handler.processMessage(socket, makeMessage({ id: 'OG1', chat: OTHER_GROUP, text: 'y' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, 'spam'), 0);

  await handler.processMessage(socket, makeMessage({ id: 'IND15', text: 'm15' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
});

test('spam rune exempts owner, admin, sudo, ally and does not count the bot', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'exile' });
  db.addOperator(SUDO, OWNER);
  db.addAlly(GROUP, ALLY, ADMIN);

  for (const sender of [OWNER, ADMIN, SUDO, ALLY, BOT]) {
    await sendBurst(handler, socket, { prefix: `${sender}-`, count: 16, sender });
  }
  assert.equal(db.runes.getViolationCount(GROUP, OWNER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, ADMIN, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, SUDO, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, ALLY, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, BOT, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.deepEqual(socket.removed, []);
});

test('spamrune still enforces for ordinary members under covenant and veil', async (t) => {
  for (const mode of ['covenant', 'veil']) {
    let executed = 0;
    const { db, socket, handler } = createHarness(t);
    const echo = {
      name: 'echo',
      aliases: [],
      permissions: ['public'],
      cooldownMs: 0,
      async execute() {
        executed += 1;
      },
    };
    handler.registry = {
      get: (name) => (name === 'echo' ? echo : null),
      size: 1,
      all: () => [echo],
      categories: () => [],
    };
    db.setSetting('access_mode', mode);
    db.ensureGroup(GROUP, 'Test Domain');
    db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
    for (let index = 1; index <= 15; index += 1) {
      await handler.handleUpsert(socket, {
        type: 'notify',
        messages: [makeMessage({ id: `SM-${mode}-${index}`, text: `n${index}` })],
      });
    }
    assert.ok(socket.sent.some((entry) => entry.content.delete?.id === `SM-${mode}-15`), mode);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1, mode);
    assert.equal(db.getUser(MEMBER), null, mode);

    const sentAfter = socket.sent.length;
    await handler.processMessage(socket, makeMessage({ id: `SCMD-${mode}`, text: '!echo hello' }));
    assert.equal(executed, 0, mode);
    assert.ok(
      !socket.sent.slice(sentAfter).some((entry) => typeof entry.content.text === 'string' && !entry.content.delete),
      mode,
    );
  }
});

test('spamrune mercy, grace and exile follow the shared mode contract', async (t) => {
  const mercy = createHarness(t);
  mercy.db.ensureGroup(GROUP, 'Test Domain');
  mercy.db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'mercy' });
  await sendBurst(mercy.handler, mercy.socket, { prefix: 'MY', count: 15 });
  assert.equal(mercy.db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.ok(mercy.socket.sent.some((entry) => entry.content.delete?.id === 'MY15'));
  assert.ok(mercy.socket.sent.some((entry) => /single warning/i.test(entry.content.text || '')));
  assert.deepEqual(mercy.socket.removed, []);

  const exile = createHarness(t);
  exile.db.ensureGroup(GROUP, 'Test Domain');
  exile.db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'exile', punishment: 'kick' });
  await sendBurst(exile.handler, exile.socket, { prefix: 'EX', count: 15 });
  assert.deepEqual(exile.socket.removed, [MEMBER]);
  assert.equal(exile.db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.ok(exile.socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('spam rune reports failed delete and failed punishment honestly', async (t) => {
  const failedDelete = createHarness(t, { socketOptions: { failDelete: true } });
  failedDelete.db.ensureGroup(GROUP, 'Test Domain');
  failedDelete.db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await sendBurst(failedDelete.handler, failedDelete.socket, { prefix: 'FD', count: 15 });
  assert.equal(failedDelete.db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.ok(failedDelete.socket.sent.some((entry) => /Delete failed/i.test(entry.content.text || '')));

  const failedKick = createHarness(t, { socketOptions: { failKick: true } });
  failedKick.db.ensureGroup(GROUP, 'Test Domain');
  failedKick.db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'exile' });
  await sendBurst(failedKick.handler, failedKick.socket, { prefix: 'FK', count: 15 });
  assert.deepEqual(failedKick.socket.removed, []);
  assert.ok(failedKick.socket.sent.some((entry) => /FAILED/.test(entry.content.text || '')));
  assert.ok(failedKick.socket.sent.some((entry) => /Punishment failed/i.test(entry.content.text || '')));
});

test('spam rune reports continued-burst delete failures without re-enforcing', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await sendBurst(handler, socket, { prefix: 'CB', count: 15 });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  const sentAfterFirst = socket.sent.length;
  const originalSend = socket.sendMessage;
  socket.sendMessage = async (jid, content, options = {}) => {
    if (content?.delete) throw new Error('delete refused');
    return originalSend.call(socket, jid, content, options);
  };

  await handler.processMessage(socket, makeMessage({ id: 'CB16', text: 'n16' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  assert.deepEqual(socket.removed, []);
  const continued = socket.sent.slice(sentAfterFirst);
  assert.ok(continued.some((entry) => /Delete failed/i.test(entry.content.text || '')));
  assert.ok(continued.some((entry) => /FAILED/.test(entry.content.text || '')));
  assert.ok(!continued.some((entry) => /MARKS:/i.test(entry.content.text || '')));
  assert.ok(!continued.some((entry) => /single warning/i.test(entry.content.text || '')));

  const sentAfterFlood = socket.sent.length;
  await handler.processMessage(socket, makeMessage({ id: 'CBR1', text: 'same continued' }));
  await handler.processMessage(socket, makeMessage({ id: 'CBR2', text: 'same continued' }));
  await handler.processMessage(socket, makeMessage({ id: 'CBR3', text: 'same continued' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 1);
  const repeatContinued = socket.sent.slice(sentAfterFlood);
  assert.ok(repeatContinued.some((entry) => /Repeat delete failed/i.test(entry.content.text || '')));
  assert.ok(repeatContinued.some((entry) => /Delete failed/i.test(entry.content.text || '')));
  assert.ok(!repeatContinued.some((entry) => /MARKS:/i.test(entry.content.text || '')));
});

test('spamrune command modes, thresholds, help and admin permission work', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const member = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(member.ctx, 'spam'), CommandError);

  for (const mode of ['mercy', 'grace', 'exile']) {
    const admin = runeCtx(db, { args: [mode] });
    await executeRuneCommand(admin.ctx, 'spam');
    const setting = resolveRuneSetting(db, GROUP, 'spam');
    assert.equal(setting.enabled, true);
    assert.equal(setting.mode, mode);
    assert.equal(setting.punishment, 'kick');
  }
  const defaults = resolveRuneSetting(db, GROUP, 'spam');
  assert.equal(defaults.spamLimits.floodCount, 15);
  assert.equal(defaults.spamLimits.floodWindowMs, 5000);
  assert.equal(defaults.spamLimits.repeatTextCount, 3);
  assert.equal(defaults.spamLimits.repeatTextWindowMs, 10000);
  assert.equal(defaults.spamLimits.repeatMediaCount, 3);
  assert.equal(defaults.spamLimits.repeatMediaWindowMs, 10000);

  const limits = runeCtx(db, { args: ['flood', '6', '8000', 'text', '4', '12000', 'media', '4', '9000'] });
  await executeRuneCommand(limits.ctx, 'spam');
  const configured = resolveRuneSetting(db, GROUP, 'spam');
  assert.equal(configured.spamLimits.floodCount, 6);
  assert.equal(configured.spamLimits.floodWindowMs, 8000);
  assert.equal(configured.spamLimits.repeatTextCount, 4);
  assert.equal(configured.spamLimits.repeatTextWindowMs, 12000);
  assert.equal(configured.spamLimits.repeatMediaCount, 4);
  assert.equal(configured.spamLimits.repeatMediaWindowMs, 9000);
  assert.match(limits.replies[0].text, /FLOOD: 6 \/ 8000ms/);

  const help = runeCtx(db, { args: ['help'] });
  await executeRuneCommand(help.ctx, 'spam');
  const helpText = help.replies[0].text;
  assert.match(helpText, /mercy\|grace\|exile/);
  assert.match(helpText, /Flood counts distinct incoming messages/);
  assert.match(helpText, /first copy is kept/);
  assert.match(helpText, /never downloads files/);

  const loaded = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);
  const command = loaded.get('spamrune');
  assert.equal(command.aliases.includes('floodrune'), true);
  assert.equal(loaded.get('floodrune'), command);
  assert.equal(command.permissions.includes('admin'), true);
});

test('handler uses rune path for legacy antilink without writing generic warnings', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { antilink: 1, max_warnings: 3 });
  await handler.processMessage(socket, makeMessage({ id: 'L1', text: 'https://example.com' }));
  assert.equal(socket.sent[0].content.delete?.id, 'L1');
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
});

test('admins and allies still bypass rune filters', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'exile' });
  db.runes.setSetting(GROUP, 'image', { enabled: true, mode: 'exile' });
  db.addAlly(GROUP, MEMBER, ADMIN);
  await handler.processMessage(socket, makeMessage({ id: 'L2', text: 'https://example.com' }));
  await handler.processMessage(socket, makeMessage({ id: 'IMG-ALLY', message: { imageMessage: {} } }));
  assert.equal(socket.sent.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'image'), 0);

  const creator = createHarness(t);
  creator.db.ensureGroup(GROUP, 'Test Domain');
  creator.meta.owner = MEMBER;
  creator.db.runes.setSetting(GROUP, 'image', { enabled: true, mode: 'exile' });
  await creator.handler.processMessage(
    creator.socket,
    makeMessage({ id: 'IMG-CREATOR', message: { imageMessage: {} } }),
  );
  assert.equal(creator.db.runes.getViolationCount(GROUP, MEMBER, 'image'), 0);
  assert.ok(!creator.socket.sent.some((entry) => entry.content.delete?.id === 'IMG-CREATOR'));

  const protectedUsers = createHarness(t);
  protectedUsers.db.ensureGroup(GROUP, 'Test Domain');
  protectedUsers.db.runes.setSetting(GROUP, 'image', { enabled: true, mode: 'exile' });
  protectedUsers.db.addOperator(SUDO, OWNER);
  protectedUsers.db.addAlly(GROUP, ALLY, ADMIN);
  for (const sender of [OWNER, ADMIN, SUDO, ALLY, BOT]) {
    await protectedUsers.handler.processMessage(
      protectedUsers.socket,
      makeMessage({ id: `IMG-PROTECTED-${sender}`, sender, message: { imageMessage: {} } }),
    );
  }
  for (const sender of [OWNER, ADMIN, SUDO, ALLY, BOT]) {
    assert.equal(protectedUsers.db.runes.getViolationCount(GROUP, sender, 'image'), 0, sender);
  }
  assert.ok(!protectedUsers.socket.sent.some((entry) => entry.content.delete));
  assert.deepEqual(protectedUsers.socket.removed, []);
});

function groupMentionMessage({
  id = 'GM1',
  chat = GROUP,
  sender = MEMBER,
  groupJid = GROUP,
  text = 'check this group',
  fromMe = false,
} = {}) {
  return {
    key: { id, remoteJid: chat, fromMe, participant: sender },
    message: {
      extendedTextMessage: {
        text,
        contextInfo: {
          groupMentions: [{ groupJid, groupSubject: 'Test Domain' }],
        },
      },
    },
  };
}

test('genuine group mentions are detected; individual mentions and group-name text are not', () => {
  const genuine = {
    extendedTextMessage: {
      text: 'see this',
      contextInfo: { groupMentions: [{ groupJid: GROUP, groupSubject: 'Test Domain' }] },
    },
  };
  const hit = detectGroupMention(genuine);
  assert.equal(hit.ok, true);
  assert.deepEqual(hit.groupJids, [GROUP]);

  const individual = {
    extendedTextMessage: {
      text: '@owner hello',
      contextInfo: { mentionedJid: [OWNER] },
    },
  };
  assert.equal(detectGroupMention(individual).ok, false);

  const nameOnly = { conversation: 'join Test Domain later' };
  assert.equal(detectGroupMention(nameOnly).ok, false);

  const invite = { conversation: 'https://chat.whatsapp.com/AbCdEfGhIjK' };
  assert.equal(detectGroupMention(invite).ok, false);

  const wrapped = {
    groupMentionedMessage: {
      message: {
        extendedTextMessage: {
          text: 'mentioned the group',
          contextInfo: { groupMentions: [{ groupJid: GROUP }] },
        },
      },
    },
  };
  const wrappedHit = detectGroupMention(wrapped);
  assert.equal(wrappedHit.ok, true);
  assert.equal(wrappedHit.viaWrapper, true);
  assert.deepEqual(wrappedHit.groupJids, [GROUP]);
});

test('status broadcast messages cannot be deleted for everyone', () => {
  const statusMsg = {
    key: { id: 'ST-DEL', remoteJid: 'status@broadcast', participant: MEMBER },
    message: { conversation: 'status' },
  };
  assert.equal(canDeleteIncomingContent(statusMsg), false);
  assert.match(STATUS_DELETION_UNSUPPORTED, /does not permit deleting another person's Status/i);
  assert.equal(canDeleteIncomingContent(makeMessage({ id: 'G1' })), true);
});

test('Group Status extraction recognizes text, image, video and audio publications and preserves LID authors', () => {
  const contents = [
    { conversation: 'status text' },
    { extendedTextMessage: { text: 'status text' } },
    { imageMessage: { caption: 'status image' } },
    { videoMessage: { caption: 'status video' } },
    { audioMessage: { ptt: true } },
  ];
  const expectedTypes = [
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
  ];
  for (let index = 0; index < contents.length; index += 1) {
    const result = extractGroupStatusPublication({
      key: {
        remoteJid: GROUP,
        id: `GS${index}`,
        fromMe: false,
        participant: '551199999999@lid',
        participantAlt: MEMBER,
      },
      message: { groupStatusMessageV2: { message: contents[index] } },
    });
    assert.equal(result.groupJid, GROUP);
    assert.equal(result.messageId, `GS${index}`);
    assert.equal(result.authorJid, '551199999999@lid');
    assert.equal(result.contentType, expectedTypes[index]);
  }
});

test('Group Status author falls back to the protobuf group-status attribution', () => {
  const result = extractGroupStatusPublication({
    key: { remoteJid: GROUP, id: 'GS-ATTR', fromMe: false },
    message: {
      groupStatusMessageV2: {
        message: {
          imageMessage: {
            contextInfo: {
              statusAttributions: [{
                groupStatus: { authorJid: '551199999999@lid' },
              }],
            },
          },
        },
      },
    },
  });
  assert.equal(result.authorJid, '551199999999@lid');
});

test('Group Status exemption uses fresh participant admin roles', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });

  let currentMeta = makeGroupMeta({ extra: [{ id: MEMBER, admin: 'admin' }] });
  socket.groupMetadata = async () => currentMeta;
  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-CURRENT-ADMIN' } },
    { groupJid: GROUP, messageId: 'GS-CURRENT-ADMIN', authorJid: MEMBER },
  );
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-CURRENT-ADMIN`, 'groupstatus'), false);

  currentMeta = makeGroupMeta();
  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-NORMAL-MEMBER' } },
    { groupJid: GROUP, messageId: 'GS-NORMAL-MEMBER', authorJid: MEMBER },
  );
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-NORMAL-MEMBER`, 'groupstatus'), true);
});

test('Group Status removes a former admin exemption after fresh metadata shows a normal rejoin', async (t) => {
  const formerAdminMeta = makeGroupMeta({ extra: [{ id: MEMBER, admin: 'admin' }] });
  const currentMemberMeta = makeGroupMeta();
  const { db, socket, handler } = createHarness(t, { groupMeta: formerAdminMeta });
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });

  await handler.getGroupMetadata(socket, GROUP);
  let refreshes = 0;
  socket.groupMetadata = async () => {
    refreshes += 1;
    return currentMemberMeta;
  };
  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-REJOINED-MEMBER' } },
    { groupJid: GROUP, messageId: 'GS-REJOINED-MEMBER', authorJid: MEMBER },
  );

  assert.equal(refreshes, 1);
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-REJOINED-MEMBER`, 'groupstatus'), true);
});

test('Group Status aborts safely when forced metadata refresh fails despite cached admin data', async (t) => {
  const staleAdminMeta = makeGroupMeta({ extra: [{ id: MEMBER, admin: 'admin' }] });
  const { db, socket, handler } = createHarness(t, { groupMeta: staleAdminMeta });
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'exile' });
  await handler.getGroupMetadata(socket, GROUP);

  const logged = [];
  handler.logger = {
    debug: (message) => logged.push(message),
    warn: (message) => logged.push(message),
  };
  socket.groupMetadata = async () => {
    throw new Error('metadata refresh refused');
  };
  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-REFRESH-FAILED' } },
    { groupJid: GROUP, messageId: 'GS-REFRESH-FAILED', authorJid: MEMBER },
  );

  assert.ok(logged.some((message) => /Group Status ignored because metadata .* is unavailable/.test(message)));
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-REFRESH-FAILED`, 'groupstatus'), false);
  assert.deepEqual(socket.removed, []);
  assert.equal(socket.sent.length, 0);
});

test('Group Status preserves owner, sudo, and ally exemptions', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });
  db.addOperator(SUDO, OWNER);
  db.addAlly(GROUP, ALLY, ADMIN);

  for (const [messageId, authorJid] of [
    ['GS-OWNER', OWNER],
    ['GS-SUDO', SUDO],
    ['GS-ALLY', ALLY],
  ]) {
    await handler.handleGroupStatus(
      socket,
      { key: { id: messageId } },
      { groupJid: GROUP, messageId, authorJid },
    );
    assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:${messageId}`, 'groupstatus'), false);
  }
});

test('Group Status resolves PN/LID aliases without exempting another participant', async (t) => {
  const memberLid = '777@lid';
  const adminLid = '888@lid';
  const groupMeta = {
    ...makeGroupMeta(),
    participants: [
      { id: MEMBER, lid: memberLid },
      { id: OTHER, lid: adminLid, admin: 'admin' },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: 'admin' },
    ],
  };
  const { db, socket, handler } = createHarness(t, { groupMeta });
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });

  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-MEMBER-LID' } },
    { groupJid: GROUP, messageId: 'GS-MEMBER-LID', authorJid: memberLid },
  );
  await handler.handleGroupStatus(
    socket,
    { key: { id: 'GS-ADMIN-LID' } },
    { groupJid: GROUP, messageId: 'GS-ADMIN-LID', authorJid: adminLid },
  );

  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-MEMBER-LID`, 'groupstatus'), true);
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:GS-ADMIN-LID`, 'groupstatus'), false);
});

test('Group Status still enforces text, photo, and video publications', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });
  const relays = [];
  socket.relayMessage = async (...args) => relays.push(args);

  const publications = [
    ['GS-TEXT-ENFORCE', { conversation: 'status text' }],
    ['GS-PHOTO-ENFORCE', { imageMessage: { caption: 'status photo' } }],
    ['GS-VIDEO-ENFORCE', { videoMessage: { caption: 'status video' } }],
  ];
  for (const [messageId, message] of publications) {
    await handler.handleUpsert(socket, {
      type: 'notify',
      messages: [{
        key: { id: messageId, remoteJid: GROUP, participant: MEMBER },
        message: { groupStatusMessageV2: { message } },
      }],
    });
    assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:${messageId}`, 'groupstatus'), true);
  }

  assert.equal(relays.length, 3);
});

test('Group Status revoke relays the exact protocol key, edit attribute and metadata without claiming deletion confirmation', async () => {
  const relays = [];
  const socket = {
    user: { id: BOT },
    async relayMessage(jid, message, options) {
      relays.push({ jid, message, options });
    },
  };
  const result = await revokeGroupStatus(socket, {
    groupJid: GROUP,
    messageId: 'GS-REVOKE',
    authorJid: '551199999999@lid',
    logger,
  });
  assert.equal(result.relaySucceeded, true);
  assert.equal(result.deletionConfirmed, false);
  assert.equal(relays.length, 1);
  assert.equal(relays[0].jid, GROUP);
  assert.equal(
    relays[0].message.protocolMessage.type,
    proto.Message.ProtocolMessage.Type.REVOKE,
  );
  assert.deepEqual(relays[0].message.protocolMessage.key, {
    remoteJid: GROUP,
    id: 'GS-REVOKE',
    fromMe: false,
    participant: '551199999999@lid',
  });
  assert.equal(typeof relays[0].options.messageId, 'string');
  assert.ok(relays[0].options.messageId.length > 0);
  assert.deepEqual(relays[0].options.additionalAttributes, { edit: '8' });
  assert.deepEqual(relays[0].options.additionalNodes, [{
    tag: 'meta',
    attrs: { is_group_status: 'true', origin: 'group_status' },
  }]);
});

test('Group Status revoke reports missing identity and relay errors explicitly', async () => {
  const missing = await revokeGroupStatus({}, {
    groupJid: GROUP,
    messageId: 'GS-MISSING',
    authorJid: null,
    logger,
  });
  assert.equal(missing.relaySucceeded, false);
  assert.equal(missing.deletionConfirmed, false);

  const failed = await revokeGroupStatus({
    user: { id: BOT },
    async relayMessage() {
      throw new Error('relay refused');
    },
  }, {
    groupJid: GROUP,
    messageId: 'GS-FAIL',
    authorJid: MEMBER,
    logger,
  });
  assert.equal(failed.relaySucceeded, false);
  assert.equal(failed.deletionConfirmed, false);
  assert.match(failed.reason, /relay refused/);
});

test('ordinary group mentions do not trigger mention rune; genuine group mentions do', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'mercy' });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [
      {
        key: { id: 'ORD1', remoteJid: GROUP, participant: MEMBER },
        message: {
          extendedTextMessage: {
            text: '@owner',
            contextInfo: { mentionedJid: [OWNER] },
          },
        },
      },
    ],
  });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.equal(socket.sent.length, 0);

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'GM1' })],
  });
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'GM1'));
  assert.ok(socket.sent.some((entry) => /MENTION RUNE/.test(entry.content.text || '')));
});

test('bot rune crush removes only when criteria match and never duplicates', async (t) => {
  const { db, socket, handler } = createHarness(t, { botAdmin: true });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'bot', { enabled: true, mode: 'crush' });
  handler.joinTracker.record(GROUP, MEMBER, Date.now());
  const mentions = Array.from({ length: 10 }, (_, index) => `${200 + index}@s.whatsapp.net`);
  const inviteText = 'join https://chat.whatsapp.com/AbCdEfGhIjK';
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'BOT1',
      text: inviteText,
      message: {
        extendedTextMessage: {
          text: inviteText,
          contextInfo: { mentionedJid: mentions },
        },
      },
    }),
  );
  assert.deepEqual(socket.removed, [MEMBER]);
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'BOT2',
      text: inviteText,
      message: {
        extendedTextMessage: {
          text: inviteText,
          contextInfo: { mentionedJid: mentions },
        },
      },
    }),
  );
  assert.deepEqual(socket.removed, [MEMBER]);
});

test('bot rune lockdown command never removes members', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Test Domain');
  const sock = makeSocket();
  const { ctx, replies } = runeCtx(db, { sock, args: ['lockdown'] });
  const botrune = (await import('../commands/atlas-rune/botrune.js')).default;
  await botrune.execute(ctx);
  assert.deepEqual(sock.removed, []);
  assert.equal(sock.settings[0].setting, 'announcement');
  assert.match(replies[0].text, /BOT RUNE/);
  assert.equal(describeRuneSetting(resolveRuneSetting(db, GROUP, 'bot')).includes('LOCKDOWN'), true);
});

test('call listener is attached once and mercy never blocks through the handler', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'mercy' });
  const events = [];
  const live = {
    ...socket,
    ev: {
      on(name, fn) {
        events.push(name);
        live[`_${name}`] = fn;
      },
      off() {},
    },
  };
  handler.attach(live);
  assert.equal(events.filter((name) => name === 'call').length, 1);
  await handler.handleCall(socket, { id: 'H1', from: CALLER, status: 'offer' });
  assert.deepEqual(socket.rejected, [{ id: 'H1', from: CALLER }]);
  assert.deepEqual(socket.blocked, []);
});

test('rune commands require admin in groups and sudo for call rune; reset is scoped', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const memberCtx = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(memberCtx.ctx, 'link'), CommandError);

  const adminCtx = runeCtx(db, { args: ['grace'] });
  await executeRuneCommand(adminCtx.ctx, 'link');
  assert.equal(resolveRuneSetting(db, GROUP, 'link').mode, 'grace');
  assert.equal(resolveRuneSetting(db, GROUP, 'link').enabled, true);

  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.runes.incrementViolation(GROUP, OTHER, 'link');
  const resetCtx = runeCtx(db, { args: ['reset'], targetJid: MEMBER });
  await executeRuneCommand(resetCtx.ctx, 'link');
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 1);

  const publicCall = runeCtx(db, { isAdmin: true, isSudo: false, isOwner: false, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(publicCall.ctx, 'call'), /Sovereign|operator/);
  const sudoCall = runeCtx(db, { isSudo: true, args: ['grace'] });
  await executeRuneCommand(sudoCall.ctx, 'call');
  assert.equal(resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'call').mode, 'grace');

  const exileCall = runeCtx(db, { isSudo: true, args: ['exile'] });
  await executeRuneCommand(exileCall.ctx, 'call');
  assert.equal(resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'call').mode, 'exile');
  assert.equal(resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'call').enabled, true);

  const helpCall = runeCtx(db, { isSudo: true, args: ['help'] });
  await executeRuneCommand(helpCall.ctx, 'call');
  const helpText = helpCall.replies[0].text;
  assert.match(helpText, /mercy\|grace\|exile/);
  assert.match(helpText, /Exile blocks immediately/);
  assert.doesNotMatch(helpText, /has no Exile mode/);
});

test('malformed rune configuration is usage and permission denial remains failure', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const invalidInputs = [
    { rune: 'bot', args: ['reset'] },
    { rune: 'link', args: ['reset'] },
    { rune: 'link', args: ['punish', 'ban'] },
    { rune: 'link', args: ['unsupported'] },
    { rune: 'spam', args: ['flood'] },
    { rune: 'spam', args: ['flood', '6abc'] },
    { rune: 'spam', args: ['flood', '6', '999'] },
  ];

  for (const { rune, args } of invalidInputs) {
    const { ctx } = runeCtx(db, { args });
    await assert.rejects(() => executeRuneCommand(ctx, rune), (error) => {
      assert.equal(error.code, 'COMMAND_USAGE', `${rune}: ${args.join(' ')}`);
      return true;
    });
  }

  const denied = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['unsupported'] });
  await assert.rejects(() => executeRuneCommand(denied.ctx, 'link'), (error) => {
    assert.equal(error.code, 'COMMAND_ERROR');
    assert.match(error.message, /group admins/);
    return true;
  });
});

test('rune reset rejects non-user JIDs as usage without clearing state', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  const resetViolation = db.runes.resetViolation.bind(db.runes);
  let resetCalls = 0;
  db.runes.resetViolation = (...args) => {
    resetCalls += 1;
    return resetViolation(...args);
  };
  const { ctx } = runeCtx(db, { args: ['reset', GROUP] });

  await assert.rejects(() => executeRuneCommand(ctx, 'link'), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
  assert.equal(resetCalls, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
});

test('generic profanity warnings and lockdown remain independent of runes', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { profanity: 1, max_warnings: 3 });
  await handler.processMessage(socket, makeMessage({ id: 'P1', text: 'this is a badword' }));
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.ok(socket.sent.some((entry) => /PROFANITY WARD/.test(entry.content.text || '')));
  assert.ok(!socket.sent.some((entry) => /JUDGMENT/.test(entry.content.text || '')));

  const lockdown = (await import('../commands/domain/lockdown.js')).default;
  const { ctx } = runeCtx(db, { sock: socket, args: [] });
  await lockdown.execute(ctx);
  assert.equal(socket.settings.at(-1).setting, 'announcement');
  assert.equal(db.getGroup(GROUP).member_add_mode, 'admin_add');
});

test('link detection covers bare hosts and nested invite payloads', () => {
  assert.equal(detectLink('see wa.me for chat'), true);
  assert.equal(detectLink('join chat.whatsapp.com now'), true);
  assert.equal(detectLink('https://example.com/path'), true);
  assert.equal(detectLink('http://evil.example/path'), true);
  assert.equal(detectLink('visit www.example.org/x now'), true);
  assert.equal(detectLink('no urls here'), false);
  assert.equal(detectLink('mmg.whatsapp.net is not a user link'), false);
  assert.equal(detectInvite({ groupInviteMessage: { groupJid: GROUP } }, ''), true);
  assert.equal(
    detectInvite(
      {
        ephemeralMessage: {
          message: {
            viewOnceMessage: {
              message: { groupInviteMessage: { inviteCode: 'AbCd' } },
            },
          },
        },
      },
      '',
    ),
    true,
  );
  assert.equal(detectLink('', { extendedTextMessage: { text: 'https://evil.example' } }), true);
  assert.equal(detectLink('', { imageMessage: { caption: 'see https://phish.example' } }), true);
  assert.equal(
    detectLink('', { imageMessage: { url: 'https://mmg.whatsapp.net/v/t62/media.jpg', caption: 'photo' } }),
    false,
  );
  assert.equal(
    detectLink('', { imageMessage: { url: 'https://pps.whatsapp.net/v/t61/avatar.jpg', mimetype: 'image/jpeg' } }),
    false,
  );
  assert.equal(detectInvite({}, 'hello'), false);
  assert.equal(
    detectLink('just a reply', {
      extendedTextMessage: {
        text: 'just a reply',
        contextInfo: {
          quotedMessage: { conversation: 'https://quoted.example/should-ignore' },
        },
      },
    }),
    false,
  );
  assert.equal(detectLink('https://mmg.whatsapp.net/v/t62/media.jpg'), false);
  assert.equal(detectLink('https://media.whatsapp.net/v/t62/file.bin'), false);
  assert.equal(detectLink('https://scontent.xx.cdn.whatsapp.net/v/t62/x.jpg'), false);
});

test('linkrune mercy deletes and warns once without escalating', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'mercy', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'LM1', text: 'https://example.com/one' }));
  assert.equal(socket.sent[0].content.delete?.id, 'LM1');
  assert.equal(socket.removed.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.ok(socket.sent.some((entry) => /single warning/i.test(entry.content.text || '')));

  await handler.processMessage(socket, makeMessage({ id: 'LM2', text: 'https://example.com/two' }));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'LM2'));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.equal(socket.sent.filter((entry) => /single warning/i.test(entry.content.text || '')).length, 1);
});

test('linkrune grace warns three times then applies the configured punishment on the fourth', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace', punishment: 'kick' });
  const marks = [];
  for (let index = 1; index <= 3; index += 1) {
    await handler.processMessage(socket, makeMessage({ id: `LG${index}`, text: `https://example.com/${index}` }));
    assert.equal(socket.removed.length, 0);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), index);
    marks.push(socket.sent.at(-1).content.text || '');
  }
  assert.match(marks[0], /First mark/);
  assert.match(marks[1], /Second mark/);
  assert.match(marks[2], /Third mark/);
  assert.equal(marks.filter((text) => /MARKS: 1\/3/.test(text)).length, 1);
  assert.equal(marks.filter((text) => /MARKS: 2\/3/.test(text)).length, 1);
  assert.equal(marks.filter((text) => /MARKS: 3\/3/.test(text)).length, 1);

  await handler.processMessage(socket, makeMessage({ id: 'LG4', text: 'https://example.com/4' }));
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
  assert.ok(!socket.sent.some((entry) => /VERDICT: BAN/.test(entry.content.text || '')));
});

test('linkrune exile deletes and applies the configured punishment immediately', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'exile', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'LE1', text: 'www.evil.example/join' }));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'LE1'));
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.ok(!socket.sent.some((entry) => /First mark|single warning|MARKS:/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('linkrune counters stay independent per user and per rune', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'grace' });
  await handler.processMessage(socket, makeMessage({ id: 'LI1', text: 'https://example.com/a' }));
  await handler.processMessage(socket, makeMessage({ id: 'LI2', sender: OTHER, text: 'https://example.com/b' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, 'link'), 0);
});

test('linkrune identity resolution merges LID and phone aliases of the same member', async (t) => {
  const lid = '123456789012345@lid';
  const meta = makeGroupMeta({ extra: [{ id: lid, phoneNumber: MEMBER }] });
  meta.participants = meta.participants.filter(({ id }) => id !== MEMBER);
  const { db, socket, handler } = createHarness(t, { groupMeta: meta });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });
  await handler.processMessage(socket, makeMessage({ id: 'ID1', sender: lid, text: 'https://example.com/lid' }));
  await handler.processMessage(socket, makeMessage({ id: 'ID2', sender: MEMBER, text: 'https://example.com/pn' }));
  const lidCount = db.runes.getViolationCount(GROUP, lid, 'link');
  const phoneCount = db.runes.getViolationCount(GROUP, MEMBER, 'link');
  assert.equal(lidCount + phoneCount, 2);
  assert.ok(lidCount === 0 || phoneCount === 0);
});

test('linkrune reports failed deletion and failed punishment without claiming success', async (t) => {
  const { db, socket, handler } = createHarness(t, { socketOptions: { failDelete: true, failKick: true } });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'exile', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'LF1', text: 'https://example.com/fail' }));
  assert.deepEqual(socket.removed, []);
  assert.ok(socket.sent.some((entry) => /FAILED/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /Delete failed/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /Punishment failed/.test(entry.content.text || '')));
  assert.ok(!socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('linkrune enforcement uses the configured punishment and refuses unknown kinds', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket();
  const unknown = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    punishment: 'ban',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(unknown.punished, false);
  assert.deepEqual(sock.removed, []);
  assert.ok(unknown.failures.some((entry) => /Unsupported punishment "ban"/.test(entry)));
  assert.ok(sock.sent.some((entry) => /FAILED/.test(entry.content.text || '')));

  const kicked = await enforceRuneViolation({
    db,
    sock,
    logger,
    rune: 'link',
    scope: GROUP,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    punishment: 'kick',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    deleteOffending: false,
  });
  assert.equal(kicked.punished, true);
  assert.deepEqual(sock.removed, [MEMBER]);
});

test('linkrune still enforces for ordinary members under covenant and veil', async (t) => {
  for (const mode of ['covenant', 'veil']) {
    let executed = 0;
    const { db, socket, handler } = createHarness(t);
    const echo = {
      name: 'echo',
      aliases: [],
      permissions: ['public'],
      cooldownMs: 0,
      async execute() {
        executed += 1;
      },
    };
    handler.registry = {
      get: (name) => (name === 'echo' ? echo : null),
      size: 1,
      all: () => [echo],
      categories: () => [],
    };
    db.setSetting('access_mode', mode);
    db.ensureGroup(GROUP, 'Test Domain');
    db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });
    await handler.handleUpsert(socket, {
      type: 'notify',
      messages: [makeMessage({ id: `AM-${mode}`, text: 'https://example.com/restricted' })],
    });
    assert.ok(socket.sent.some((entry) => entry.content.delete?.id === `AM-${mode}`), mode);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1, mode);
    assert.equal(db.getUser(MEMBER), null, mode);

    const sentAfterLink = socket.sent.length;
    await handler.processMessage(socket, makeMessage({ id: `CMD-${mode}`, text: '!echo hello' }));
    assert.equal(executed, 0, mode);
    assert.equal(socket.sent.length, sentAfterLink, mode);
    assert.equal(db.getUser(MEMBER), null, mode);
  }
});

test('linkrune resolves participantAlt, LID and phone identity fields', async (t) => {
  const lid = '123456789012345@lid';
  const meta = makeGroupMeta({ extra: [{ id: lid, phoneNumber: MEMBER }] });
  const { db, socket, handler } = createHarness(t, { groupMeta: meta });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'ALT1',
      sender: undefined,
      participantAlt: lid,
      text: 'https://example.com/alt',
    }),
  );
  assert.equal(db.runes.getViolationCount(GROUP, lid, 'link') + db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'ALT1'));
});

test('linkrune detects command-prefixed URLs, captions, edits and recent appends', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });

  await handler.processMessage(socket, makeMessage({ id: 'CMDURL', text: '!echo https://example.com/cmd' }));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'CMDURL'));

  await handler.processMessage(
    socket,
    makeMessage({
      id: 'CAP1',
      sender: OTHER,
      text: '',
      message: { imageMessage: { caption: 'see https://phish.example/x', url: 'https://mmg.whatsapp.net/v/t62/a.jpg' } },
    }),
  );
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 1);

  const originalId = 'EDIT-ORIG';
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [{
      key: { id: 'EDIT1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
      message: {
        protocolMessage: {
          type: 'MESSAGE_EDIT',
          key: { id: originalId, remoteJid: GROUP, participant: MEMBER, fromMe: false },
          editedMessage: { conversation: 'https://edited.example/now' },
        },
      },
    }],
  });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 2);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === originalId));

  await handler.handleUpsert(socket, {
    type: 'append',
    messages: [makeMessage({
      id: 'APP1',
      sender: OTHER,
      text: 'https://example.com/append',
      messageTimestamp: Math.floor(Date.now() / 1000),
    })],
  });
  assert.equal(db.runes.getViolationCount(GROUP, OTHER, 'link'), 2);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'APP1'));
});

test('linkrune ignores quoted-only links, WhatsApp media URLs, history and duplicate events', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'grace' });

  await handler.processMessage(
    socket,
    makeMessage({
      id: 'Q1',
      text: 'replying',
      message: {
        extendedTextMessage: {
          text: 'replying',
          contextInfo: { quotedMessage: { conversation: 'https://quoted.example/nope' } },
        },
      },
    }),
  );
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);

  await handler.processMessage(
    socket,
    makeMessage({
      id: 'CDN1',
      text: '',
      message: { imageMessage: { url: 'https://pps.whatsapp.net/v/t61/avatar.jpg', mimetype: 'image/jpeg' } },
    }),
  );
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);

  await handler.handleUpsert(socket, {
    type: 'append',
    messages: [makeMessage({ id: 'OLD1', text: 'https://example.com/old', messageTimestamp: 1_000 })],
  });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);

  const live = makeMessage({ id: 'DUP-LIVE', text: 'https://example.com/dup' });
  await handler.processMessage(socket, live);
  const afterFirst = db.runes.getViolationCount(GROUP, MEMBER, 'link');
  await handler.processMessage(socket, live);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), afterFirst);
});

test('linkrune command modes, alias, help and admin permission work', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const member = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(member.ctx, 'link'), CommandError);

  for (const mode of ['mercy', 'grace', 'exile']) {
    const admin = runeCtx(db, { args: [mode] });
    await executeRuneCommand(admin.ctx, 'link');
    const setting = resolveRuneSetting(db, GROUP, 'link');
    assert.equal(setting.enabled, true);
    assert.equal(setting.mode, mode);
    assert.equal(setting.punishment, 'kick');
  }

  const help = runeCtx(db, { args: ['help'] });
  await executeRuneCommand(help.ctx, 'link');
  const helpText = help.replies[0].text;
  assert.match(helpText, /mercy\|grace\|exile/);
  assert.match(helpText, /Mercy deletes the link and warns once every two minutes/);
  assert.match(helpText, /Grace warns on violations 1, 2 and 3/);
  assert.match(helpText, /Exile deletes the link and applies the configured punishment immediately/);

  const loaded = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);
  const command = loaded.get('linkrune');
  assert.equal(command.aliases.includes('linkward'), true);
  assert.equal(loaded.get('linkward'), command);
  assert.equal(command.permissions.includes('admin'), true);
});

test('call rune does not pretend a LID block succeeded without phone mapping', async (t) => {
  const db = freshDb(t);
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, '777@lid', 'call');
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, '777@lid', 'call');
  db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, '777@lid', 'call');
  const sock = makeSocket();
  const failed = await handleCallRune({
    db,
    sock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'LID4', from: '777@lid', status: 'offer' },
  });
  assert.equal(failed.blocked, false);
  assert.deepEqual(sock.blocked, []);
  assert.ok(failed.failures.some((entry) => /LID-to-phone mapping is unavailable/i.test(entry)));
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, '777@lid', 'call'), 4);

  const mappedSock = makeSocket();
  mappedSock.signalRepository = {
    lidMapping: {
      async getPNForLID(lid) {
        assert.equal(this, mappedSock.signalRepository.lidMapping);
        assert.equal(lid, '777@lid');
        return '666@s.whatsapp.net';
      },
    },
  };
  const mapped = await handleCallRune({
    db,
    sock: mappedSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'LID5', from: '777@lid', status: 'offer' },
  });
  assert.equal(mapped.blocked, true);
  assert.deepEqual(mappedSock.blocked, [{ jid: '666@s.whatsapp.net', action: 'block' }]);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, '777@lid', 'call'), 0);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, '666@s.whatsapp.net', 'call'), 0);

  const mergeDb = freshDb(t);
  mergeDb.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'grace' });
  const unmappedSock = makeSocket();
  for (let index = 1; index <= 3; index += 1) {
    const result = await handleCallRune({
      db: mergeDb,
      sock: unmappedSock,
      logger,
      ownerJid: OWNER,
      botJid: BOT,
      callEvent: { id: `M${index}`, from: '777@lid', status: 'offer' },
    });
    assert.equal(result.blocked, false);
    assert.equal(result.count, index);
  }
  const mergeSock = makeSocket();
  mergeSock.signalRepository = {
    lidMapping: {
      async getPNForLID() {
        return '666@s.whatsapp.net';
      },
    },
  };
  const merged = await handleCallRune({
    db: mergeDb,
    sock: mergeSock,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'M4', from: '777@lid', status: 'offer' },
  });
  assert.equal(merged.blocked, true);
  assert.deepEqual(mergeSock.blocked, [{ jid: '666@s.whatsapp.net', action: 'block' }]);
  assert.equal(mergeDb.runes.getViolationCount(GLOBAL_RUNE_SCOPE, '777@lid', 'call'), 0);
  assert.equal(mergeDb.runes.getViolationCount(GLOBAL_RUNE_SCOPE, '666@s.whatsapp.net', 'call'), 0);
});

test('crush zone skips LID aliases of protected identities', async () => {
  const now = Date.now();
  const signals = crushSignals({
    text: '!attack https://chat.whatsapp.com/AbCdEfGhIjK',
    mentions: Array.from({ length: 10 }, (_, index) => `${100 + index}@s.whatsapp.net`),
    message: { groupInviteMessage: { groupJid: GROUP } },
    prefixTimestamps: [now, now + 1, now + 2],
  });
  const lidOwner = '888888888888888@lid';
  const sock = makeSocket(makeGroupMeta({ extra: [{ id: lidOwner, phoneNumber: OWNER }] }));
  const db = {
    isOperator: () => false,
    isAlly: () => false,
    updateGroup() {},
    logModeration() {},
  };
  const result = await applyBotCrushZone({
    sock,
    db,
    logger,
    groupJid: GROUP,
    groupMeta: makeGroupMeta({ extra: [{ id: lidOwner, phoneNumber: OWNER }] }),
    botJid: BOT,
    ownerJid: OWNER,
    targetJid: lidOwner,
    actorJid: BOT,
    joinedAt: now,
    signals,
    now,
    removalGuard: new Set(),
  });
  assert.equal(result.removed, false);
  assert.deepEqual(sock.removed, []);
});

test('crush zone never removes members during lockdown-only mode', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'bot', { enabled: true, mode: 'lockdown' });
  handler.joinTracker.record(GROUP, MEMBER, Date.now());
  const mentions = Array.from({ length: 10 }, (_, index) => `${300 + index}@s.whatsapp.net`);
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'LOCK1',
      text: 'join https://chat.whatsapp.com/AbCdEfGhIjK',
      message: {
        extendedTextMessage: {
          text: 'join https://chat.whatsapp.com/AbCdEfGhIjK',
          contextInfo: { mentionedJid: mentions },
        },
      },
    }),
  );
  assert.deepEqual(socket.removed, []);
});

test('rune commands load uniquely through the registry', async () => {
  const loaded = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);
  const names = loaded.all().map((command) => command.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ['linkrune', 'mentionrune', 'spamrune', 'botrune', 'callrune', 'mediarune']) {
    assert.ok(loaded.get(name), `missing ${name}`);
  }
  assert.equal(loaded.get('linkrune').permissions.includes('admin'), true);
  assert.equal(loaded.get('callrune').permissions.includes('sudo'), true);
  assert.equal(loaded.get('anti-media'), loaded.get('mediarune'));
  assert.deepEqual(loaded.get('mediarune').aliases, ['anti-media']);
});

test('mediarune configures independent category state and preserves modes in global toggles', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.ensureGroup(OTHER_GROUP, 'Other Domain');
  const command = (await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger))
    .get('mediarune');

  const modes = {
    sticker: 'exile',
    image: 'mercy',
    video: 'grace',
    audio: 'exile',
    document: 'mercy',
  };
  for (const category of MEDIA_RUNE_CATEGORIES) {
    const modeCtx = runeCtx(db, { args: [category, 'exile'] });
    await command.execute(modeCtx.ctx);
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, false);
    assert.equal(resolveRuneSetting(db, GROUP, category).mode, 'exile');
  }
  for (const category of MEDIA_RUNE_CATEGORIES) {
    await command.execute(runeCtx(db, { args: [category, modes[category]] }).ctx);
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, false, category);
    assert.equal(resolveRuneSetting(db, GROUP, category).mode, modes[category], category);
  }
  for (const category of MEDIA_RUNE_CATEGORIES) {
    await command.execute(runeCtx(db, { args: [category, 'on'] }).ctx);
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, true, category);
    await command.execute(runeCtx(db, { args: [category, 'off'] }).ctx);
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, false, category);
  }
  await command.execute(runeCtx(db, { args: ['image', 'on'] }).ctx);
  await command.execute(runeCtx(db, { args: ['video', 'grace'] }).ctx);
  assert.equal(resolveRuneSetting(db, GROUP, 'image').enabled, true);
  assert.equal(resolveRuneSetting(db, GROUP, 'image').mode, 'mercy');
  assert.equal(resolveRuneSetting(db, GROUP, 'video').enabled, false);
  assert.equal(resolveRuneSetting(db, GROUP, 'video').mode, 'grace');
  assert.equal(resolveRuneSetting(db, OTHER_GROUP, 'image').enabled, false);

  await command.execute(runeCtx(db, { args: ['all', 'on'] }).ctx);
  for (const category of MEDIA_RUNE_CATEGORIES) {
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, true, category);
    assert.equal(resolveRuneSetting(db, GROUP, category).mode, modes[category], category);
  }
  await command.execute(runeCtx(db, { args: ['all', 'off'] }).ctx);
  for (const category of MEDIA_RUNE_CATEGORIES) {
    assert.equal(resolveRuneSetting(db, GROUP, category).enabled, false, category);
    assert.equal(resolveRuneSetting(db, GROUP, category).mode, modes[category], category);
  }

  const help = runeCtx(db, { args: ['help'] });
  await command.execute(help.ctx);
  for (const category of MEDIA_RUNE_CATEGORIES) assert.match(help.replies[0].text, new RegExp(`mediarune ${category}`));
  for (const action of ['on', 'off', 'mercy', 'grace', 'exile']) {
    assert.match(help.replies[0].text, new RegExp(`<type> ${action}`));
  }
  assert.match(help.replies[0].text, /mediarune reset @user/);
  assert.match(help.replies[0].text, /mediarune all on/);
  assert.match(help.replies[0].text, /mediarune all off/);
  const defaultListing = runeCtx(db, { args: [] });
  await command.execute(defaultListing.ctx);
  for (const category of MEDIA_RUNE_CATEGORIES) {
    assert.match(defaultListing.replies[0].text, new RegExp(`├── ${category}`));
  }
  assert.match(defaultListing.replies[0].text, /├── all — supports all on and all off/);
  assert.match(defaultListing.replies[0].text, /reset @user — clear one participant’s Media Room history/);
  assert.match(defaultListing.replies[0].text, /├── status — show current settings/);
  assert.match(defaultListing.replies[0].text, /└── help — display usage instructions/);
  const status = runeCtx(db, { args: ['status'] });
  await command.execute(status.ctx);
  assert.match(status.replies[0].text, /DISABLED/);
  assert.match(status.replies[0].text, /MODE GRACE/);

  const member = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['image', 'on'] });
  await assert.rejects(() => command.execute(member.ctx), /Only group admins/);

  for (const args of [['picture', 'on'], ['sticker', 'activate'], ['unknown'], ['sticker']]) {
    await assert.rejects(() => command.execute(runeCtx(db, { args }).ctx), CommandError);
  }

  const dispatch = createHarness(t);
  dispatch.db.ensureGroup(GROUP, 'Test Domain');
  dispatch.handler.registry = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);
  const parsed = parseCommand('!anti-media sticker mercy', '!');
  assert.deepEqual(parsed, {
    name: 'anti-media',
    args: ['sticker', 'mercy'],
    argsText: 'sticker mercy',
  });
  await dispatch.handler.processMessage(
    dispatch.socket,
    makeMessage({ id: 'MEDIA-ALIAS-COMMAND', sender: ADMIN, text: '!anti-media sticker mercy' }),
  );
  assert.equal(resolveRuneSetting(dispatch.db, GROUP, 'sticker').enabled, false);
  assert.equal(resolveRuneSetting(dispatch.db, GROUP, 'sticker').mode, 'mercy');
});

test('mediarune reset clears only one tagged participant’s Media Room state', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.ensureGroup(OTHER_GROUP, 'Other Domain');
  const command = (await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger))
    .get('mediarune');
  const memberLid = '123456789012345@lid';
  const groupMeta = makeGroupMeta();
  groupMeta.participants[0] = { id: MEMBER, lid: memberLid, phoneNumber: '111' };
  const modes = ['mercy', 'grace', 'exile', 'grace', 'mercy'];

  for (const [index, category] of MEDIA_RUNE_CATEGORIES.entries()) {
    db.runes.setSetting(GROUP, category, { enabled: true, mode: modes[index] });
    for (const id of [MEMBER, memberLid]) {
      db.runes.incrementViolation(GROUP, id, category);
      db.runes.recordEvent(`mercy:${GROUP}:${id}`, category, 10);
    }
    db.runes.incrementViolation(GROUP, OTHER, category);
    db.runes.recordEvent(`mercy:${GROUP}:${OTHER}`, category, 10);
    db.runes.incrementViolation(OTHER_GROUP, MEMBER, category);
    db.runes.recordEvent(`mercy:${OTHER_GROUP}:${MEMBER}`, category, 10);
  }
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.runes.recordEvent(`mercy:${GROUP}:${MEMBER}`, 'link', 10);
  db.runes.claimEvent(`media:${GROUP}:dedupe`, 'sticker', 10);
  const settingsBefore = MEDIA_RUNE_CATEGORIES.map((category) => {
    const setting = resolveRuneSetting(db, GROUP, category);
    return [category, setting.enabled, setting.mode];
  });

  const ctx = runeCtx(db, {
    args: ['reset', '@member'],
    mentions: [memberLid],
    targetJid: memberLid,
    targetJids: [memberLid],
    groupMeta,
  });
  const result = await command.execute(ctx.ctx);

  assert.deepEqual(result, { reset: true, targetJid: MEMBER, changes: MEDIA_RUNE_CATEGORIES.length * 2 });
  for (const category of MEDIA_RUNE_CATEGORIES) {
    for (const id of [MEMBER, memberLid]) {
      assert.equal(db.runes.getViolationCount(GROUP, id, category), 0);
      assert.equal(db.runes.hasEvent(`mercy:${GROUP}:${id}`, category), false);
    }
    assert.equal(db.runes.getViolationCount(GROUP, OTHER, category), 1);
    assert.equal(db.runes.hasEvent(`mercy:${GROUP}:${OTHER}`, category), true);
    assert.equal(db.runes.getViolationCount(OTHER_GROUP, MEMBER, category), 1);
    assert.equal(db.runes.hasEvent(`mercy:${OTHER_GROUP}:${MEMBER}`, category), true);
  }
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.runes.hasEvent(`mercy:${GROUP}:${MEMBER}`, 'link'), true);
  assert.equal(db.runes.hasEvent(`media:${GROUP}:dedupe`, 'sticker'), true);
  assert.deepEqual(
    MEDIA_RUNE_CATEGORIES.map((category) => {
      const setting = resolveRuneSetting(db, GROUP, category);
      return [category, setting.enabled, setting.mode];
    }),
    settingsBefore,
  );
  assert.deepEqual(ctx.replies[0].options, { mentions: [MEMBER] });
});

test('mediarune reset requires exactly one tagged current group participant', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const command = (await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger))
    .get('mediarune');
  const invalidTargets = [
    { mentions: [] },
    { mentions: [MEMBER, OTHER] },
    { mentions: ['777@s.whatsapp.net'] },
  ];

  for (const overrides of invalidTargets) {
    const ctx = runeCtx(db, {
      args: ['reset', '@member'],
      groupMeta: makeGroupMeta(),
      ...overrides,
    });
    await assert.rejects(() => command.execute(ctx.ctx), /current group participant/);
  }
  await assert.rejects(
    () => command.execute(runeCtx(db, {
      args: ['reset', '@member', '@other'],
      mentions: [MEMBER, OTHER],
    }).ctx),
    /Use !mediarune reset @user/,
  );
  await assert.rejects(
    () => command.execute(runeCtx(db, {
      args: ['reset', '@member'],
      mentions: [MEMBER],
      isAdmin: false,
    }).ctx),
    /Only group admins/,
  );
});

test('mediarune reset is dispatched from a tagged group command', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.incrementViolation(GROUP, MEMBER, 'sticker');
  handler.registry = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);

  await handler.processMessage(socket, makeMessage({
    id: 'MEDIA-RESET-COMMAND',
    sender: ADMIN,
    text: '!mediarune reset @111',
    message: {
      extendedTextMessage: {
        text: '!mediarune reset @111',
        contextInfo: { mentionedJid: [MEMBER] },
      },
    },
  }));

  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'sticker'), 0);
  assert.ok(socket.sent.some((entry) => entry.content.text?.includes('CATEGORY RECORDS CLEARED: 1')));
});

test('changing a Media Room mode preserves accumulated violation history', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const command = (await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger))
    .get('mediarune');
  db.runes.setSetting(GROUP, 'sticker', { enabled: true, mode: 'grace' });
  db.runes.incrementViolation(GROUP, MEMBER, 'sticker');
  db.runes.incrementViolation(GROUP, MEMBER, 'sticker');

  for (const mode of ['mercy', 'exile', 'grace']) {
    await command.execute(runeCtx(db, { args: ['sticker', mode] }).ctx);
    assert.equal(resolveRuneSetting(db, GROUP, 'sticker').mode, mode);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'sticker'), 2);
  }
});

test('Media Rune settings persist across database reopen and remain group-scoped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-media-rune-'));
  const filePath = path.join(dir, 'nexus-core.db');
  const first = new NexusDatabase(filePath);
  first.runes.setSetting(GROUP, 'sticker', { enabled: true, mode: 'exile' });
  first.runes.setSetting(OTHER_GROUP, 'sticker', { enabled: false, mode: 'mercy' });
  first.close();
  const reopened = new NexusDatabase(filePath);
  t.after(() => {
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(
    [resolveRuneSetting(reopened, GROUP, 'sticker').enabled, resolveRuneSetting(reopened, GROUP, 'sticker').mode],
    [true, 'exile'],
  );
  assert.deepEqual(
    [resolveRuneSetting(reopened, OTHER_GROUP, 'sticker').enabled, resolveRuneSetting(reopened, OTHER_GROUP, 'sticker').mode],
    [false, 'mercy'],
  );
});

test('Media Rune detects nested media variants and enforces only enabled categories', async (t) => {
  const variants = [
    ['sticker', { stickerMessage: {} }],
    ['image', { ephemeralMessage: { message: { imageMessage: {} } } }],
    ['video', { viewOnceMessageV2: { message: { videoMessage: {} } } }],
    ['audio', { viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true } } } }],
    ['document', { ephemeralMessage: { message: { documentWithCaptionMessage: { message: { documentMessage: {} } } } } }],
  ];
  for (const [category, message] of variants) {
    assert.equal(detectMediaRuneCategory(message), category);
  }
  assert.equal(detectMediaRuneCategory({ conversation: 'ordinary text' }), null);

  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  for (const [category] of variants) db.runes.setSetting(GROUP, category, { enabled: true, mode: 'grace' });
  for (let index = 0; index < variants.length; index += 1) {
    const [category, message] = variants[index];
    await handler.processMessage(socket, makeMessage({ id: `MEDIA-${index}`, message }));
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, category), 1, category);
    assert.ok(socket.sent.some((entry) => entry.content.delete?.id === `MEDIA-${index}`), category);
  }
  const duplicate = makeMessage({ id: 'MEDIA-DUP', message: { imageMessage: {} } });
  await handler.processMessage(socket, duplicate);
  await handler.processMessage(socket, duplicate);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'image'), 2);

  const disabled = createHarness(t);
  disabled.db.ensureGroup(GROUP, 'Test Domain');
  disabled.db.runes.setSetting(GROUP, 'image', { enabled: true, mode: 'mercy' });
  await disabled.handler.processMessage(disabled.socket, makeMessage({ id: 'DISABLED-VIDEO', message: { videoMessage: {} } }));
  await disabled.handler.processMessage(disabled.socket, makeMessage({ id: 'ENABLED-IMAGE', message: { imageMessage: {} } }));
  await disabled.handler.processMessage(disabled.socket, makeMessage({ id: 'PLAIN-TEXT', text: 'plain text' }));
  assert.ok(!disabled.socket.sent.some((entry) => entry.content.delete?.id === 'DISABLED-VIDEO'));
  assert.ok(disabled.socket.sent.some((entry) => entry.content.delete?.id === 'ENABLED-IMAGE'));
  assert.ok(!disabled.socket.sent.some((entry) => entry.content.delete?.id === 'PLAIN-TEXT'));
  assert.equal(disabled.db.runes.getViolationCount(GROUP, MEMBER, 'image'), 0);
  assert.ok(disabled.socket.sent.some((entry) => entry.content.text?.includes('MODE: MERCY')));
  disabled.db.runes.setSetting(GROUP, 'video', { enabled: true, mode: 'exile' });
  await disabled.handler.processMessage(
    disabled.socket,
    makeMessage({ id: 'EXILE-VIDEO', message: { ptvMessage: {} } }),
  );
  assert.deepEqual(disabled.socket.removed, [MEMBER]);
  assert.ok(disabled.socket.sent.some((entry) => entry.content.delete?.id === 'EXILE-VIDEO'));
});

test('Media Rune retains normal sticker handling and recognizes Baileys-decoded sound stickers', async (t) => {
  clearStickerAudioRegistrations();
  t.after(() => clearStickerAudioRegistrations());
  installStickerAudioPatch();
  const stickerHash = Buffer.alloc(32, 7);
  const audio = Buffer.from(proto.Message.AudioMessage.encode(
    proto.Message.AudioMessage.create({
      mimetype: 'audio/ogg; codecs=opus',
      seconds: 2,
      ptt: true,
    }),
  ).finish());
  registerStickerAudio(stickerHash, audio);
  const encoded = proto.Message.encode(proto.Message.create({
    stickerMessage: { fileSha256: stickerHash, isAnimated: true, width: 512, height: 512 },
  })).finish();
  const soundSticker = proto.Message.decode(encoded);
  clearStickerAudioRegistrations();

  assert.deepEqual(Object.keys(soundSticker), ['stickerMessage']);
  assert.equal(soundSticker.audioMessage, null);
  assert.equal(detectMediaRuneCategory(soundSticker), 'sticker');

  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'sticker', { enabled: true, mode: 'grace' });
  const messages = [
    ['NORMAL-STICKER', { stickerMessage: {} }],
    ['SOUND-STICKER', soundSticker],
  ];
  for (const [id, message] of messages) {
    await handler.processMessage(socket, makeMessage({ id, message }));
    assert.ok(socket.sent.some((entry) => entry.content.delete?.id === id), id);
  }
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'sticker'), 2);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'audio'), 0);
});

test('mercy events survive prune and reset clears the mercy mark', (t) => {
  const db = freshDb(t);
  const mercyKey = `mercy:${GROUP}:${MEMBER}`;
  assert.equal(db.runes.claimEvent(mercyKey, 'link', 1), true);
  assert.equal(db.runes.claimEvent('link:ephemeral', 'link', 1), true);
  assert.equal(db.runes.pruneEvents(1, 100), 1);
  assert.equal(db.runes.hasEvent(mercyKey, 'link'), true);
  assert.equal(db.runes.hasEvent('link:ephemeral', 'link'), false);
  assert.equal(db.runes.releaseEvent(mercyKey, 'link'), 1);
  assert.equal(db.runes.hasEvent(mercyKey, 'link'), false);
});

test('join tracker matches LID and phone aliases of the same joiner', () => {
  const tracker = createJoinTracker();
  const now = Date.now();
  const lid = '123456789012345@lid';
  tracker.record(GROUP, [lid, MEMBER], now);
  assert.equal(tracker.get(GROUP, MEMBER), now);
  assert.equal(tracker.get(GROUP, lid), now);
  assert.equal(tracker.get(GROUP, OTHER), null);
});

test('mentionrune mercy deletes a genuine group mention and warns once', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'mercy' });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'MM1' })],
  });
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'MM1'));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.ok(socket.sent.some((entry) => /single warning/i.test(entry.content.text || '')));

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'MM2' })],
  });
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'MM2'));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.equal(socket.sent.filter((entry) => /single warning/i.test(entry.content.text || '')).length, 1);
});

test('mentionrune grace warns three times then kicks on the fourth group mention', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'grace' });
  for (let index = 1; index <= 3; index += 1) {
    await handler.handleUpsert(socket, {
      type: 'notify',
      messages: [groupMentionMessage({ id: `MG${index}` })],
    });
    assert.equal(socket.removed.length, 0);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), index);
  }
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'MG4' })],
  });
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('mentionrune exile deletes and kicks immediately', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'exile' });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'ME1' })],
  });
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'ME1'));
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('mentionrune ignores group-name text, individual mentions and invite links', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'exile' });
  db.runes.setSetting(GROUP, 'link', { enabled: false });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [makeMessage({ id: 'NAME1', text: 'Test Domain is great' })],
  });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [{
      key: { id: 'IND1', remoteJid: GROUP, participant: MEMBER },
      message: {
        extendedTextMessage: {
          text: `@${OWNER.split('@')[0]}`,
          contextInfo: { mentionedJid: [OWNER] },
        },
      },
    }],
  });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [makeMessage({ id: 'INV1', text: 'https://chat.whatsapp.com/AbCdEfGhIjK' })],
  });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.deepEqual(socket.removed, []);
  assert.ok(!socket.sent.some((entry) => entry.content.delete));
});

test('mentionrune duplicate events are claimed once', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'grace' });
  const live = groupMentionMessage({ id: 'DUP-M' });
  await handler.handleUpsert(socket, { type: 'notify', messages: [live] });
  const afterFirst = db.runes.getViolationCount(GROUP, MEMBER, 'mention');
  await handler.handleUpsert(socket, { type: 'notify', messages: [live] });
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), afterFirst);
});

test('mentionrune identifies sender and mentioned group, including LID aliases', async (t) => {
  const lid = '123456789012345@lid';
  const meta = makeGroupMeta({ extra: [{ id: lid, phoneNumber: MEMBER }] });
  const { db, socket, handler } = createHarness(t, { groupMeta: meta });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'grace' });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'MID1', sender: lid, groupJid: GROUP })],
  });
  const lidCount = db.runes.getViolationCount(GROUP, lid, 'mention');
  const phoneCount = db.runes.getViolationCount(GROUP, MEMBER, 'mention');
  assert.equal(lidCount + phoneCount, 1);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'MID1'));
});

test('mentionrune still enforces for ordinary members under covenant and veil', async (t) => {
  for (const mode of ['covenant', 'veil']) {
    let executed = 0;
    const { db, socket, handler } = createHarness(t);
    const echo = {
      name: 'echo',
      aliases: [],
      permissions: ['public'],
      cooldownMs: 0,
      async execute() {
        executed += 1;
      },
    };
    handler.registry = {
      get: (name) => (name === 'echo' ? echo : null),
      size: 1,
      all: () => [echo],
      categories: () => [],
    };
    db.setSetting('access_mode', mode);
    db.ensureGroup(GROUP, 'Test Domain');
    db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'grace' });
    await handler.handleUpsert(socket, {
      type: 'notify',
      messages: [groupMentionMessage({ id: `MM-${mode}` })],
    });
    assert.ok(socket.sent.some((entry) => entry.content.delete?.id === `MM-${mode}`), mode);
    assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 1, mode);
    assert.equal(db.getUser(MEMBER), null, mode);

    const sentAfter = socket.sent.length;
    await handler.processMessage(socket, makeMessage({ id: `MCMD-${mode}`, text: '!echo hello' }));
    assert.equal(executed, 0, mode);
    assert.equal(socket.sent.length, sentAfter, mode);
  }
});

test('mentionrune reports failed deletion and failed punishment without claiming success', async (t) => {
  const { db, socket, handler } = createHarness(t, { socketOptions: { failDelete: true, failKick: true } });
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'exile' });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupMentionMessage({ id: 'MF1' })],
  });
  assert.deepEqual(socket.removed, []);
  assert.ok(socket.sent.some((entry) => /FAILED/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /Delete failed/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /Punishment failed/.test(entry.content.text || '')));
  assert.ok(!socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('mentionrune detects Status group mentions but does not claim Status deletion', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'mercy' });
  await handler.handleUpsert(socket, {
    type: 'append',
    messages: [{
      key: { id: 'STG1', remoteJid: 'status@broadcast', participant: MEMBER, fromMe: false },
      message: {
        extendedTextMessage: {
          text: 'status mention of group',
          contextInfo: {
            groupMentions: [{ groupJid: GROUP, groupSubject: 'Test Domain' }],
          },
        },
      },
    }],
  });
  assert.ok(!socket.sent.some((entry) => entry.content.delete));
  assert.ok(socket.sent.some((entry) => /does not permit deleting another person's Status/i.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /MENTION RUNE/.test(entry.content.text || '')));
  assert.equal(socket.removed.length, 0);
});

test('mentionrune command modes, alias, help and admin permission work', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const member = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(member.ctx, 'mention'), CommandError);

  for (const mode of ['mercy', 'grace', 'exile']) {
    const admin = runeCtx(db, { args: [mode] });
    await executeRuneCommand(admin.ctx, 'mention');
    const setting = resolveRuneSetting(db, GROUP, 'mention');
    assert.equal(setting.enabled, true);
    assert.equal(setting.mode, mode);
  }

  const help = runeCtx(db, { args: ['help'] });
  await executeRuneCommand(help.ctx, 'mention');
  const helpText = help.replies[0].text;
  assert.match(helpText, /mercy\|grace\|exile/);
  assert.match(helpText, /Genuine WhatsApp group mentions/);
  assert.match(helpText, /does not permit deleting another person's Status/);

  const loaded = await loadCommands(path.join(path.resolve(import.meta.dirname, '..'), 'commands'), logger);
  const command = loaded.get('mentionrune');
  assert.equal(command.aliases.includes('statusrune'), true);
  assert.equal(loaded.get('statusrune'), command);
  assert.equal(command.permissions.includes('admin'), true);
});

test('unauthorized users cannot alter mention rune; owner may configure it in DM', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const member = runeCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeRuneCommand(member.ctx, 'mention'), CommandError);
  assert.equal(resolveRuneSetting(db, GROUP, 'mention').enabled, false);

  const ownerDm = runeCtx(db, {
    isGroup: false,
    isOwner: true,
    isAdmin: false,
    senderJid: OWNER,
    chatJid: OWNER,
    args: ['mercy'],
  });
  await executeRuneCommand(ownerDm.ctx, 'mention');
  const globalSetting = resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'mention');
  assert.equal(globalSetting.enabled, true);
  assert.equal(globalSetting.mode, 'mercy');
  assert.equal(resolveRuneSetting(db, GROUP, 'mention').enabled, false);
});

test('vigil reports rune settings alongside legacy wards', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.updateGroup(GROUP, { antilink: 1, antispam: 0, profanity: 1 });
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'mercy' });
  const vigil = (await import('../commands/security/vigil.js')).default;
  const { ctx, replies } = runeCtx(db);
  await vigil.execute(ctx);
  const text = replies[0].text;
  assert.match(text, /ANTI-LINK: ACTIVE/);
  assert.match(text, /LINK RUNE:/);
  assert.match(text, /SPAM RUNE:/);
  assert.match(text, /MENTION RUNE: ACTIVE \(MERCY \/ KICK\)/);
  assert.match(text, /BOT RUNE: DORMANT/);
  assert.match(text, /PROFANITY WARD: ACTIVE/);
});

test('ELEVATE bypasses link, mention, media, and profanity enforcement paths', async (t) => {
  const { db, socket, handler, meta } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  const cases = [
    {
      feature: 'link',
      setting: () => db.runes.setSetting(GROUP, 'link', { enabled: true, mode: 'exile' }),
      msg: makeMessage({ id: 'PROTECTED-LINK', text: 'https://example.com' }),
      text: 'https://example.com',
    },
    {
      feature: 'mention',
      setting: () => db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'exile' }),
      msg: groupMentionMessage({ id: 'PROTECTED-MENTION' }),
      text: 'check this group',
    },
    ...MEDIA_RUNE_CATEGORIES.map((category) => ({
      feature: `media:${category}`,
      setting: () => db.runes.setSetting(GROUP, category, { enabled: true, mode: 'exile' }),
      msg: makeMessage({
        id: `PROTECTED-MEDIA-${category}`,
        message: ({
          sticker: { stickerMessage: {} },
          image: { imageMessage: {} },
          video: { videoMessage: {} },
          audio: { audioMessage: {} },
          document: { documentMessage: {} },
        })[category],
      }),
      text: '',
    })),
    {
      feature: 'profanity',
      setting: () => db.profanity.setSetting(GROUP, {
        enabled: true,
        mode: 'exile',
        punishment: 'kick',
      }),
      msg: makeMessage({ id: 'PROTECTED-PROFANITY', text: 'badword' }),
      text: 'badword',
    },
  ];

  for (const entry of cases) {
    entry.setting();
    db.protection.grantElevate({
      groupMeta: meta,
      targetJid: MEMBER,
      aliases: [MEMBER],
      featureId: entry.feature,
    });
    assert.equal(
      db.protection.isElevated(entry.feature, meta, MEMBER, [MEMBER]),
      true,
      `${entry.feature} grant should be active`,
    );
    const handled = await handler.applySecurityFilters({
      socket,
      msg: entry.msg,
      chatJid: GROUP,
      senderJid: MEMBER,
      group: db.ensureGroup(GROUP, 'Test Domain'),
      groupMeta: meta,
      botJid: BOT,
      text: entry.text,
      isCommand: false,
    });
    assert.equal(handled, false, `${entry.feature} should let protected messages continue`);
    const eventId = `${entry.feature === 'profanity' ? 'profanity' : entry.feature.startsWith('media:') ? 'media' : entry.feature}:${GROUP}:${entry.msg.key.id}`;
    if (entry.feature === 'profanity') {
      assert.equal(db.profanity.hasEvent(eventId), false);
      assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
    } else {
      const rune = entry.feature.startsWith('media:') ? entry.feature.slice('media:'.length) : entry.feature;
      assert.equal(db.runes.hasEvent(eventId, rune), false);
      assert.equal(db.runes.getViolationCount(GROUP, MEMBER, rune), 0);
    }
  }

  assert.equal(socket.sent.length, 0);
  assert.equal(socket.removed.length, 0);
});

test('EXALT stops Spam Rune continued-burst deletes after protection is granted', async (t) => {
  const { db, socket, handler, meta } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'mercy' });
  handler.spamTracker = {
    observe() {
      db.protection.grantExalt({
        groupMeta: meta,
        targetJid: MEMBER,
        aliases: [MEMBER],
      });
      return {
        duplicate: false,
        hit: true,
        enforce: false,
        extraDeletes: [makeMessage({ id: 'OLD-SPAM-COPY' })],
      };
    },
  };

  const handled = await handler.applySpamRune({
    socket,
    msg: makeMessage({ id: 'SPAM-CURRENT' }),
    chatJid: GROUP,
    senderJid: MEMBER,
    senderKeys: [MEMBER],
    groupMeta: meta,
    botJid: BOT,
    text: 'repeated message',
    now: Date.now(),
    setting: resolveRuneSetting(db, GROUP, 'spam'),
  });

  assert.equal(handled, false);
  assert.equal(socket.sent.length, 0);
});

test('protected Spam Rune detections skip tracker state and event claims', async (t) => {
  const { db, socket, handler, meta } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'spam', { enabled: true, mode: 'mercy' });
  db.protection.grantExalt({ groupMeta: meta, targetJid: MEMBER });
  let observed = 0;
  handler.spamTracker = {
    observe() {
      observed += 1;
      return {
        duplicate: false,
        hit: true,
        enforce: false,
        extraDeletes: [makeMessage({ id: 'PROTECTED-OLD-SPAM' })],
      };
    },
  };
  const message = makeMessage({ id: 'PROTECTED-SPAM' });

  const handled = await handler.applySpamRune({
    socket,
    msg: message,
    chatJid: GROUP,
    senderJid: MEMBER,
    senderKeys: [MEMBER],
    groupMeta: meta,
    botJid: BOT,
    text: 'repeated message',
    now: Date.now(),
    setting: resolveRuneSetting(db, GROUP, 'spam'),
  });

  assert.equal(handled, false);
  assert.equal(observed, 0);
  assert.equal(db.runes.hasEvent(`spam:${GROUP}:${message.key.id}`, 'spam'), false);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.equal(socket.sent.length, 0);
});

test('ELEVATE bypasses Bot Rune removal, Call Rune rejection and blocking, and Group Status revocation', async (t) => {
  const { db, socket, handler, meta } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.setSetting(GROUP, 'bot', { enabled: true, mode: 'crush' });
  handler.joinTracker.record(GROUP, MEMBER, Date.now());
  db.protection.grantElevate({
    groupMeta: meta,
    targetJid: MEMBER,
    aliases: [MEMBER],
    featureId: 'bot',
  });
  const mentions = Array.from({ length: 10 }, (_, index) => `${200 + index}@s.whatsapp.net`);
  const inviteText = 'join https://chat.whatsapp.com/AbCdEfGhIjK';
  const botHandled = await handler.applyBotRune({
    socket,
    msg: makeMessage({
      id: 'PROTECTED-BOT-CRUSH',
      text: inviteText,
      message: {
        extendedTextMessage: {
          text: inviteText,
          contextInfo: { mentionedJid: mentions },
        },
      },
    }),
    chatJid: GROUP,
    senderJid: MEMBER,
    groupMeta: meta,
    botJid: BOT,
    text: inviteText,
    mentions,
    now: Date.now(),
  });
  assert.equal(botHandled, false);
  assert.equal(socket.removed.length, 0);

  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'exile' });
  db.protection.grantElevate({
    targetJid: CALLER,
    aliases: [CALLER],
    featureId: 'call',
  });
  const callResult = await handleCallRune({
    db,
    sock: socket,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: { id: 'PROTECTED-CALL', from: CALLER, status: 'offer' },
  });
  assert.equal(callResult.exempt, true);
  assert.equal(socket.rejected.length, 0);
  assert.equal(socket.blocked.length, 0);
  assert.equal(db.runes.hasEvent('PROTECTED-CALL', 'call'), false);
  assert.equal(db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, CALLER, 'call'), 0);

  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'exile' });
  db.protection.grantExalt({
    groupMeta: meta,
    targetJid: MEMBER,
    aliases: [MEMBER],
  });
  await handler.handleGroupStatus(socket, makeMessage({ id: 'STATUS-EVENT' }), {
    groupJid: GROUP,
    messageId: 'PROTECTED-STATUS',
    authorJid: MEMBER,
  });
  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:PROTECTED-STATUS`, 'groupstatus'), false);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 0);
});

test('verified call JID mappings combine split EXALT and ELEVATE records safely', async (t) => {
  const db = freshDb(t);
  const socket = makeSocket();
  const lid = '123456789012345@lid';
  const phone = '123456789012345@s.whatsapp.net';
  db.runes.setSetting(GLOBAL_RUNE_SCOPE, 'call', { enabled: true, mode: 'exile' });
  db.protection.grantExalt({ targetJid: lid });
  db.protection.grantElevate({ targetJid: phone, featureId: 'link' });

  const result = await handleCallRune({
    db,
    sock: socket,
    logger,
    ownerJid: OWNER,
    botJid: BOT,
    callEvent: {
      id: 'CALL-SPLIT-IDENTITY',
      from: lid,
      callerPn: phone,
      status: 'offer',
    },
  });

  assert.equal(result.exempt, true);
  assert.equal(socket.rejected.length, 0);
  assert.equal(socket.blocked.length, 0);
  assert.equal(db.protection.isExalted(null, phone), true);
  assert.equal(db.protection.listExalt().length, 1);
});

test('manual condemn warning thresholds remain deliberate for EXALT and ELEVATE targets', async (t) => {
  const { db, socket, meta } = createHarness(t);
  const group = { ...db.ensureGroup(GROUP, 'Test Domain'), max_warnings: 1 };
  db.protection.grantExalt({ groupMeta: meta, targetJid: OTHER });
  const exaltContext = runeCtx(db, {
    sock: socket,
    group,
    groupMeta: meta,
    targetJid: OTHER,
  }).ctx;

  await condemnCommand.execute(exaltContext);
  assert.equal(db.countWarnings(GROUP, OTHER), 0);
  assert.deepEqual(socket.removed, [OTHER]);

  db.protection.grantElevate({
    groupMeta: meta,
    targetJid: MEMBER,
    featureId: 'profanity',
  });
  const elevateContext = runeCtx(db, {
    sock: socket,
    group,
    groupMeta: meta,
    targetJid: MEMBER,
  }).ctx;
  await condemnCommand.execute(elevateContext);

  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
  assert.deepEqual(socket.removed, [OTHER, MEMBER]);
});

test('automated feature-specific warnings stop before violation accounting for ELEVATE', async (t) => {
  const { db, socket, handler, meta } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, {
    enabled: true,
    mode: 'grace',
    punishment: 'kick',
  });
  db.protection.grantElevate({
    groupMeta: meta,
    targetJid: MEMBER,
    featureId: 'profanity',
  });

  const message = makeMessage({ id: 'AUTOMATED-PROFANITY-ELEVATE', text: 'badword' });
  const handled = await handler.applySecurityFilters({
    socket,
    msg: message,
    chatJid: GROUP,
    senderJid: MEMBER,
    group: db.ensureGroup(GROUP, 'Test Domain'),
    groupMeta: meta,
    botJid: BOT,
    text: 'badword',
    isCommand: false,
  });

  assert.equal(handled, false);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.equal(db.profanity.hasEvent(`profanity:${GROUP}:${message.key.id}`), false);
  assert.deepEqual(socket.removed, []);
  assert.equal(socket.sent.length, 0);
});
