import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createHandler } from '../handler/handler.js';
import { NexusDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { CommandError } from '../lib/helpers.js';
import {
  PROFANITY_GRACE_PUNISH_AT,
  containsProfanity,
  describeProfanitySetting,
  enforceProfanityViolation,
  executeProfanityCommand,
  ProfanityStore,
  resolveProfanitySetting,
} from '../lib/profanity.js';
import { loadCommands } from '../lib/registry.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363111111111111@g.us';
const MEMBER = '111@s.whatsapp.net';
const OTHER = '444@s.whatsapp.net';
const ADMIN = '222@s.whatsapp.net';
const SUDO = '333@s.whatsapp.net';
const BOT = '999@s.whatsapp.net';
const OWNER = 'owner@s.whatsapp.net';
const ALLY = '555@s.whatsapp.net';
const logger = createLogger({ level: 'silent' });
const ROOT = path.resolve(import.meta.dirname, '..');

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
      profanityWords: ['badword', 'fuck', 'asshole'],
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

function makeSocket(groupMeta = makeGroupMeta(), { failDelete = false, failKick = false } = {}) {
  const sent = [];
  const removed = [];
  return {
    user: { id: BOT },
    sent,
    removed,
    ev: { on() {}, off() {}, removeAllListeners() {} },
    async sendMessage(jid, content, options = {}) {
      if (content?.delete && failDelete) throw new Error('delete refused');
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
  };
}

function makeMessage({
  id = 'MSG1',
  chat = GROUP,
  sender = MEMBER,
  text = 'hello',
  fromMe = false,
  message,
} = {}) {
  return {
    key: {
      id,
      remoteJid: chat,
      fromMe,
      ...(sender ? { participant: sender } : {}),
    },
    message: message || { conversation: text },
  };
}

function makeRegistry(commands = []) {
  const byName = new Map(commands.map((command) => [command.name, command]));
  const byAlias = new Map();
  for (const command of commands) {
    for (const alias of command.aliases || []) byAlias.set(alias, command);
  }
  return {
    get: (name) => byName.get(name) || byAlias.get(name) || null,
    size: byName.size,
    all: () => [...byName.values()],
    categories: () => [],
  };
}

function createHarness(t, { config = {}, groupMeta, botAdmin = true, socketOptions, commands = [] } = {}) {
  const db = new NexusDatabase(':memory:');
  db.setSetting('access_mode', 'awaken');
  const meta = groupMeta || makeGroupMeta({ botAdmin });
  const socket = makeSocket(meta, socketOptions);
  const handler = createHandler({
    config: makeConfig(config),
    db,
    logger,
    registry: makeRegistry(commands),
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

function commandCtx(db, overrides = {}) {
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

test('containsProfanity matches whole words case-insensitively and rejects substrings', () => {
  const words = ['badword', 'ass', 'fuck'];
  assert.equal(containsProfanity('this is a BADWORD', words), true);
  assert.equal(containsProfanity('BadWord!', words), true);
  assert.equal(containsProfanity('say badword please', words), true);
  assert.equal(containsProfanity('classic', words), false);
  assert.equal(containsProfanity('badwording', words), false);
  assert.equal(containsProfanity('pass', words), false);
  assert.equal(containsProfanity('assemble', words), false);
  assert.equal(containsProfanity('what the fuck', words), true);
  assert.equal(containsProfanity('no foul speech here', words), false);
  assert.equal(containsProfanity('', words), false);
});

test('profanity schema is additive and preserves legacy group rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-profanity-'));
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
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  raw.prepare(
    'INSERT INTO groups (jid, name, antilink, antispam, profanity, max_warnings, created_at, updated_at) VALUES (?, ?, 1, 0, 1, 5, 1, 1)',
  ).run(GROUP, 'Legacy');
  raw.close();

  const db = new NexusDatabase(filePath);
  t.after(() => {
    db.close();
    fs.unlinkSync(filePath);
  });

  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  assert.ok(tables.includes('profanity_violations'));
  assert.ok(tables.includes('profanity_events'));
  const groupColumns = db.db.prepare('PRAGMA table_info(groups)').all().map((column) => column.name);
  assert.ok(groupColumns.includes('profanity'));
  assert.ok(groupColumns.includes('profanity_mode'));
  assert.ok(groupColumns.includes('profanity_punishment'));
  assert.equal(db.getGroup(GROUP).profanity, 1);
  assert.equal(db.getGroup(GROUP).antilink, 1);
  const setting = resolveProfanitySetting(db, GROUP);
  assert.equal(setting.enabled, true);
  assert.equal(setting.mode, 'grace');
  assert.equal(setting.punishment, 'kick');
  ProfanityStore.ensureSchema(db.db);
  assert.equal(db.getGroup(GROUP).profanity, 1);
});

test('profanity settings persist per group across reopen', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-profanity-persist-'));
  const filePath = path.join(dir, 'nexus-core.db');
  const first = new NexusDatabase(filePath);
  first.ensureGroup(GROUP, 'Domain');
  first.ensureGroup(OTHER_GROUP, 'Other');
  first.profanity.setSetting(GROUP, { enabled: true, mode: 'exile', punishment: 'kick' });
  first.profanity.incrementViolation(GROUP, MEMBER);
  first.profanity.incrementViolation(GROUP, MEMBER);
  first.close();

  const second = new NexusDatabase(filePath);
  t.after(() => {
    second.close();
    fs.unlinkSync(filePath);
  });
  const setting = resolveProfanitySetting(second, GROUP);
  assert.equal(setting.enabled, true);
  assert.equal(setting.mode, 'exile');
  assert.equal(setting.punishment, 'kick');
  assert.equal(resolveProfanitySetting(second, OTHER_GROUP).enabled, false);
  assert.equal(second.profanity.getViolationCount(GROUP, MEMBER), 2);
  assert.equal(second.profanity.getViolationCount(OTHER_GROUP, MEMBER), 0);
});

test('enable, disable, mode and punish are stored independently per group', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.ensureGroup(OTHER_GROUP, 'Other');
  const { ctx, replies } = commandCtx(db, { args: ['on'] });
  await executeProfanityCommand(ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).enabled, true);
  assert.match(replies.at(-1).text, /STATUS: ACTIVE/);

  ctx.args = ['mercy'];
  await executeProfanityCommand(ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).mode, 'mercy');
  assert.equal(resolveProfanitySetting(db, GROUP).enabled, true);

  ctx.args = ['punish', 'kick'];
  await executeProfanityCommand(ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).punishment, 'kick');

  ctx.args = ['off'];
  await executeProfanityCommand(ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).enabled, false);
  assert.equal(resolveProfanitySetting(db, GROUP).mode, 'mercy');
  assert.equal(resolveProfanitySetting(db, OTHER_GROUP).enabled, false);
});

test('status and help use the Sukuna-inspired ward presentation', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace', punishment: 'kick' });
  const help = commandCtx(db, { args: ['help'] });
  await executeProfanityCommand(help.ctx);
  assert.match(help.replies[0].text, /PROFANITY WARD/);
  assert.match(help.replies[0].text, /!profanity mercy\|grace\|exile/);
  assert.doesNotMatch(help.replies[0].text, /!profanity mode /);
  assert.match(help.replies[0].text, /punish kick/);

  const status = commandCtx(db, { args: ['status'] });
  await executeProfanityCommand(status.ctx);
  const text = status.replies[0].text;
  assert.match(text, /STATUS: ACTIVE \(GRACE \/ KICK\)/);
  assert.match(text, /MODE: GRACE/);
  assert.match(text, /PUNISHMENT: KICK/);
});

test('invalid arguments and missing reset target are refused', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const badMode = commandCtx(db, { args: ['banish'] });
  await assert.rejects(() => executeProfanityCommand(badMode.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /Unknown profanity argument "banish"/);
    return true;
  });
  const leftoverMode = commandCtx(db, { args: ['mode', 'grace'] });
  await assert.rejects(() => executeProfanityCommand(leftoverMode.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /Unknown profanity argument "mode"/);
    return true;
  });
  const badPunish = commandCtx(db, { args: ['punish', 'ban'] });
  await assert.rejects(() => executeProfanityCommand(badPunish.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /kick/);
    return true;
  });
  const unknown = commandCtx(db, { args: ['explode'] });
  await assert.rejects(() => executeProfanityCommand(unknown.ctx), (error) => {
    assert.equal(error instanceof CommandError, true);
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
  const reset = commandCtx(db, { args: ['reset'] });
  await assert.rejects(() => executeProfanityCommand(reset.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /Mention a soul/);
    return true;
  });
});

test('configuration is admin-only and group-only', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const member = commandCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['on'] });
  await assert.rejects(() => executeProfanityCommand(member.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_ERROR');
    assert.match(error.message, /group admins/);
    return true;
  });
  const memberMode = commandCtx(db, { isAdmin: false, senderJid: MEMBER, args: ['grace'] });
  await assert.rejects(() => executeProfanityCommand(memberMode.ctx), /group admins/);
  const dm = commandCtx(db, { isGroup: false, isOwner: true, args: ['on'] });
  await assert.rejects(() => executeProfanityCommand(dm.ctx), /inside a group/);
  const dmMode = commandCtx(db, { isGroup: false, isOwner: true, args: ['exile'] });
  await assert.rejects(() => executeProfanityCommand(dmMode.ctx), /inside a group/);
});

test('profanity database failures remain operational failures', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  const { ctx } = commandCtx(db, { args: ['on'] });
  db.profanity.setSetting = () => {
    throw new Error('injected database failure');
  };

  await assert.rejects(() => executeProfanityCommand(ctx), (error) => {
    assert.notEqual(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /injected database failure/);
    return true;
  });
});

test('profanity reset rejects non-user JIDs as usage without clearing state', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.profanity.incrementViolation(GROUP, MEMBER);
  const resetViolation = db.profanity.resetViolation.bind(db.profanity);
  let resetCalls = 0;
  db.profanity.resetViolation = (...args) => {
    resetCalls += 1;
    return resetViolation(...args);
  };
  const { ctx } = commandCtx(db, { args: ['reset', GROUP] });

  await assert.rejects(() => executeProfanityCommand(ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
  assert.equal(resetCalls, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
});

test('direct mode tokens set mercy, grace and exile without a mode keyword', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.ensureGroup(OTHER_GROUP, 'Other');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace', punishment: 'kick' });
  db.profanity.setSetting(OTHER_GROUP, { enabled: true, mode: 'grace', punishment: 'kick' });

  const grace = commandCtx(db, { args: ['grace'] });
  await executeProfanityCommand(grace.ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).mode, 'grace');
  assert.equal(resolveProfanitySetting(db, GROUP).enabled, true);
  assert.match(grace.replies.at(-1).text, /MODE: GRACE/);

  const mercy = commandCtx(db, { args: ['mercy'] });
  await executeProfanityCommand(mercy.ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).mode, 'mercy');
  assert.equal(resolveProfanitySetting(db, GROUP).enabled, true);
  assert.equal(resolveProfanitySetting(db, GROUP).punishment, 'kick');
  assert.match(mercy.replies.at(-1).text, /MODE: MERCY/);

  const exile = commandCtx(db, { args: ['exile'] });
  await executeProfanityCommand(exile.ctx);
  assert.equal(resolveProfanitySetting(db, GROUP).mode, 'exile');
  assert.equal(resolveProfanitySetting(db, OTHER_GROUP).mode, 'grace');
  assert.match(exile.replies.at(-1).text, /MODE: EXILE/);
});

test('profanity command stays under security with the cleanse alias', async () => {
  const loaded = await loadCommands(path.join(ROOT, 'commands'), logger);
  const command = loaded.get('profanity');
  assert.equal(command, loaded.get('cleanse'));
  assert.equal(command.category, 'security');
  assert.match(command.source, /commands[\\/]security[\\/]profanity\.js$/);
  assert.doesNotMatch(command.source, /atlas-rune/);
  assert.deepEqual(command.permissions, ['admin']);
  assert.match(command.usage, /mercy\|grace\|exile/);
  assert.doesNotMatch(command.usage, /mode mercy/);
});

test('handler skips command messages even when they contain a listed word', async (t) => {
  const echo = {
    name: 'echo',
    aliases: [],
    description: 'Echo.',
    category: 'general',
    usage: 'echo',
    permissions: ['public'],
    cooldownMs: 0,
    async execute(ctx) {
      await ctx.reply('echoed');
    },
  };
  const { db, socket, handler } = createHarness(t, { commands: [echo] });
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'exile', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'CMD1', text: '!echo badword' }));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.ok(socket.sent.some((entry) => entry.content.text === 'echoed'));
});

test('owner, sudo, admin and ally are exempt from profanity enforcement', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.addOperator(SUDO, OWNER);
  db.addAlly(GROUP, ALLY, ADMIN);
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'exile', punishment: 'kick' });

  await handler.processMessage(socket, makeMessage({ id: 'E1', sender: OWNER, text: 'badword' }));
  await handler.processMessage(socket, makeMessage({ id: 'E2', sender: SUDO, text: 'badword' }));
  await handler.processMessage(socket, makeMessage({ id: 'E3', sender: ADMIN, text: 'badword' }));
  await handler.processMessage(socket, makeMessage({ id: 'E4', sender: ALLY, text: 'badword' }));
  assert.deepEqual(socket.removed, []);
  assert.equal(db.profanity.getViolationCount(GROUP, OWNER), 0);
  assert.equal(db.profanity.getViolationCount(GROUP, SUDO), 0);
  assert.equal(db.profanity.getViolationCount(GROUP, ADMIN), 0);
  assert.equal(db.profanity.getViolationCount(GROUP, ALLY), 0);
});

test('disabled ward ignores foul speech', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: false, mode: 'exile' });
  await handler.processMessage(socket, makeMessage({ id: 'OFF1', text: 'badword' }));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.ok(!socket.sent.some((entry) => entry.content.delete));
});

test('mercy deletes and warns once without escalating', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'mercy', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'PM1', text: 'this is a badword' }));
  assert.equal(socket.sent[0].content.delete?.id, 'PM1');
  assert.equal(socket.removed.length, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.ok(socket.sent.some((entry) => /single warning/i.test(entry.content.text || '')));

  await handler.processMessage(socket, makeMessage({ id: 'PM2', text: 'another badword' }));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'PM2'));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.equal(socket.sent.filter((entry) => /single warning/i.test(entry.content.text || '')).length, 1);
});

test('grace warns three times then applies the configured punishment on the fourth', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace', punishment: 'kick' });
  const marks = [];
  for (let index = 1; index <= 3; index += 1) {
    await handler.processMessage(socket, makeMessage({ id: `PG${index}`, text: `badword ${index}` }));
    assert.equal(socket.removed.length, 0);
    assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), index);
    marks.push(socket.sent.at(-1).content.text || '');
  }
  assert.match(marks[0], /First mark/);
  assert.match(marks[1], /Second mark/);
  assert.match(marks[2], /Third mark/);
  assert.equal(PROFANITY_GRACE_PUNISH_AT, 4);

  await handler.processMessage(socket, makeMessage({ id: 'PG4', text: 'badword 4' }));
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
  assert.ok(!socket.sent.some((entry) => /JUDGMENT/.test(entry.content.text || '')));
});

test('exile deletes and applies the configured punishment immediately', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'exile', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'PE1', text: 'badword now' }));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'PE1'));
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.ok(!socket.sent.some((entry) => /First mark|single warning|MARKS:/.test(entry.content.text || '')));
  assert.ok(socket.sent.some((entry) => /VERDICT: KICK/.test(entry.content.text || '')));
});

test('duplicate incoming events are claimed once', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace' });
  const msg = makeMessage({ id: 'DUP1', text: 'badword' });
  await handler.processMessage(socket, msg);
  const firstCount = db.profanity.getViolationCount(GROUP, MEMBER);
  const notices = socket.sent.filter((entry) => /MARKS:/.test(entry.content.text || '')).length;
  await handler.processMessage(socket, msg);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), firstCount);
  assert.equal(socket.sent.filter((entry) => /MARKS:/.test(entry.content.text || '')).length, notices);
});

test('failed deletions and punishments are reported honestly', async (t) => {
  const db = freshDb(t);
  const sock = makeSocket(makeGroupMeta(), { failDelete: true, failKick: true });
  const msg = makeMessage({ id: 'FAIL1', text: 'badword' });
  const result = await enforceProfanityViolation({
    db,
    sock,
    logger,
    chatJid: GROUP,
    userJid: MEMBER,
    mode: 'exile',
    punishment: 'kick',
    groupMeta: makeGroupMeta(),
    botJid: BOT,
    msg,
  });
  assert.equal(result.deleted, false);
  assert.equal(result.punished, false);
  assert.ok(result.failures.some((entry) => /Delete failed/.test(entry)));
  assert.ok(result.failures.some((entry) => /Punishment failed/.test(entry)));
  assert.ok(sock.sent.some((entry) => /PROFANITY WARD FAILED/.test(entry.content.text || '')));
});

test('kick is refused when the vessel is not a group admin', async (t) => {
  const { db, socket, handler } = createHarness(t, { botAdmin: false });
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'exile', punishment: 'kick' });
  await handler.processMessage(socket, makeMessage({ id: 'NA1', text: 'badword' }));
  assert.equal(socket.removed.length, 0);
  assert.ok(socket.sent.some((entry) => /lacks admin power|PROFANITY WARD FAILED/.test(entry.content.text || '')));
});

test('reset clears only that user in the current group, including mercy marks', async (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.ensureGroup(OTHER_GROUP, 'Other');
  db.profanity.incrementViolation(GROUP, MEMBER);
  db.profanity.incrementViolation(GROUP, OTHER);
  db.profanity.incrementViolation(OTHER_GROUP, MEMBER);
  db.profanity.claimEvent(`mercy:${GROUP}:${MEMBER}`);
  const { ctx, replies } = commandCtx(db, { args: ['reset'], targetJid: MEMBER });
  await executeProfanityCommand(ctx);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);
  assert.equal(db.profanity.getViolationCount(GROUP, OTHER), 1);
  assert.equal(db.profanity.getViolationCount(OTHER_GROUP, MEMBER), 1);
  assert.equal(db.profanity.hasEvent(`mercy:${GROUP}:${MEMBER}`), false);
  assert.match(replies[0].text, /MARKS CLEARED: YES/);
});

test('grace warnings reset after a successful kick so a later return starts clean', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace', punishment: 'kick' });
  for (let index = 1; index <= 4; index += 1) {
    await handler.processMessage(socket, makeMessage({ id: `RST${index}`, text: `badword ${index}` }));
  }
  assert.deepEqual(socket.removed, [MEMBER]);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 0);

  socket.removed.length = 0;
  await handler.processMessage(socket, makeMessage({ id: 'RST5', text: 'badword again' }));
  assert.equal(socket.removed.length, 0);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.ok(socket.sent.some((entry) => /First mark/.test(entry.content.text || '')));
});

test('counters stay independent per user and per group', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.ensureGroup(OTHER_GROUP, 'Other');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace' });
  db.profanity.setSetting(OTHER_GROUP, { enabled: true, mode: 'grace' });
  await handler.processMessage(socket, makeMessage({ id: 'I1', text: 'badword' }));
  await handler.processMessage(socket, makeMessage({ id: 'I2', sender: OTHER, text: 'badword' }));
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.equal(db.profanity.getViolationCount(GROUP, OTHER), 1);
  assert.equal(db.profanity.getViolationCount(OTHER_GROUP, MEMBER), 0);
});

test('wrapped captions are still scanned and rune counters are untouched', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.profanity.setSetting(GROUP, { enabled: true, mode: 'grace' });
  await handler.processMessage(socket, makeMessage({
    id: 'WRAP1',
    message: {
      ephemeralMessage: {
        message: {
          imageMessage: { caption: 'what a badword' },
        },
      },
    },
  }));
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'WRAP1'));
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'spam'), 0);
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
});

test('describeProfanitySetting reports dormant versus active mode and punishment', () => {
  assert.equal(describeProfanitySetting({ enabled: false, mode: 'grace', punishment: 'kick' }), 'DORMANT');
  assert.equal(
    describeProfanitySetting({ enabled: true, mode: 'exile', punishment: 'kick' }),
    'ACTIVE (EXILE / KICK)',
  );
});
