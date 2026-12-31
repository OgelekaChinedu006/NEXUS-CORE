import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandler } from '../handler/handler.js';
import akashaCommand from '../commands/ai/akasha.js';
import profanityCommand from '../commands/security/profanity.js';
import spamruneCommand from '../commands/atlas-rune/spamrune.js';
import bankCommand from '../commands/economy/bank.js';
import exileCommand from '../commands/domain/exile.js';
import convergeCommand from '../commands/domain/converge.js';
import summonCommand from '../commands/domain/summon.js';
import silenceCommand from '../commands/domain/silence.js';
import unsilenceCommand from '../commands/domain/unsilence.js';
import maliceCommand from '../commands/sovereign/malice.js';
import modeCommand from '../commands/sovereign/mode.js';
import exaltCommand from '../commands/domain/exalt.js';
import revokeCommand from '../commands/domain/revoke.js';
import elevateCommand from '../commands/domain/elevate.js';
import stripCommand from '../commands/domain/strip.js';
import { MALICE_SETTING_KEY, NexusDatabase } from '../lib/database.js';
import { CommandError } from '../lib/helpers.js';
import { createLogger } from '../lib/logger.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000001@g.us';
const MEMBER = '111@s.whatsapp.net';
const OTHER = '444@s.whatsapp.net';
const ADMIN = '222@s.whatsapp.net';
const SUDO = '333@s.whatsapp.net';
const BOT = '999@s.whatsapp.net';
const OWNER = 'owner@s.whatsapp.net';
const logger = createLogger({ level: 'silent' });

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

function makeGroupMeta(botAdmin = false) {
  return {
    subject: 'Test Domain',
    desc: 'Obey.',
    size: 3,
    owner: ADMIN,
    participants: [
      { id: MEMBER },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: botAdmin ? 'admin' : undefined },
    ],
  };
}

function makeSocket(groupMeta = makeGroupMeta(), user = { id: BOT }) {
  const sent = [];
  const removed = [];
  return {
    user,
    sent,
    removed,
    ev: {
      on() {},
      off() {},
      removeAllListeners() {},
    },
    async sendMessage(jid, content, options = {}) {
      sent.push({ jid, content, options });
      return { key: { id: `sent-${sent.length}` } };
    },
    async groupMetadata() {
      return groupMeta;
    },
    async groupParticipantsUpdate(jid, targets, action) {
      if (action === 'remove') removed.push(...targets);
      return [];
    },
  };
}

function makeCommand(overrides = {}) {
  return {
    name: 'echo',
    aliases: [],
    description: 'Echo a message.',
    category: 'general',
    usage: 'echo <text>',
    permissions: ['public'],
    cooldownMs: 0,
    async execute(ctx) {
      await ctx.reply(`echo:${ctx.argsText}`);
    },
    ...overrides,
  };
}

function makeRegistry(commands) {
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

function makeMessage({
  id = 'MSG1',
  chat = MEMBER,
  sender = undefined,
  text = '!echo hello',
  fromMe = false,
} = {}) {
  return {
    key: {
      id,
      remoteJid: chat,
      fromMe,
      ...(sender ? { participant: sender } : {}),
    },
    message: { conversation: text },
  };
}

function createHarness(t, { commands = [makeCommand()], config = {}, groupMeta, accessMode = 'awaken', user } = {}) {
  const db = new NexusDatabase(':memory:');
  if (accessMode) db.setSetting('access_mode', accessMode);
  const socket = makeSocket(groupMeta, user);
  const connection = { state: 'open', uptimeMs: 1000 };
  const handler = createHandler({
    config: makeConfig(config),
    db,
    logger,
    registry: makeRegistry(commands),
    connection,
    services: {},
  });
  handler.attach(socket);
  t.after(async () => {
    await handler.shutdown();
    await db.close();
  });
  return { db, socket, handler, games: handler.games };
}

test('central cleanup expires temporary runtime state and isolates cleanup failures', (t) => {
  const { db, handler } = createHarness(t);
  const now = Date.now();
  const timer = handler.pruneTimer;
  handler.attach(makeSocket());
  assert.equal(handler.pruneTimer, timer);

  handler.metadataCache.set('expired', { expiresAt: now - 1 });
  handler.cooldowns.set('expired', now - 1);
  handler.noticeBuckets.set('expired', now - 1);
  handler.rateBuckets.set('expired', [now - 20_000]);
  handler.rateBuckets.set('active', [now - 20_000, now]);
  handler.sweepConfirmations.set('expired', { expiresAt: now - 1 });
  handler.sweepConfirmations.set('active', { expiresAt: now + 60_000 });
  handler.crushRemovals.set('expired', now - 1);
  handler.crushRemovals.set('active', now + 60_000);
  for (let index = 0; index < 1100; index += 1) {
    handler.metadataCache.set(`burst-${index}`, { expiresAt: now + 60_000 });
  }
  handler.metadataCache.set('active', { expiresAt: now + 60_000 });

  const cleanups = [];
  const logs = [];
  db.runMaintenanceAsync = async () => ({
    ok: false,
    error: { code: 'TEST_CLEANUP_FAILURE', message: 'test cleanup failure' },
  });
  handler.logger = { debug: (message) => logs.push(message) };

  handler.pruneCaches();

  assert.equal(handler.metadataCache.size, 1000);
  assert.equal(handler.metadataCache.has('active'), true);
  assert.equal(handler.cooldowns.size, 0);
  assert.equal(handler.noticeBuckets.size, 0);
  assert.deepEqual([...handler.rateBuckets.keys()], ['active']);
  assert.deepEqual([...handler.rateBuckets.get('active')], [now]);
  assert.deepEqual([...handler.sweepConfirmations.keys()], ['active']);
  assert.deepEqual([...handler.crushRemovals.keys()], ['active']);
  assert.deepEqual(cleanups, []);
  assert.equal(handler.pruning, false);
});

test('routine cleanup preserves persistent moderation data and mercy markers', (t) => {
  const { db, handler } = createHarness(t);
  const now = Math.floor(Date.now() / 1000);
  db.ensureGroup(GROUP, 'Test Domain');
  db.addWarning(GROUP, MEMBER, 'persistent warning', ADMIN);
  db.logModeration(GROUP, 'kick', MEMBER, ADMIN, 'persistent moderation record');
  db.banFromGroup(GROUP, MEMBER, 'persistent group ban', ADMIN);
  db.banGlobal(OTHER, 'persistent global ban', ADMIN);
  db.addOperator(SUDO, OWNER);
  db.runes.incrementViolation(GROUP, MEMBER, 'link', now - 100_000);
  db.profanity.incrementViolation(GROUP, MEMBER, now - 100_000);
  db.profanity.claimEvent(`mercy:${GROUP}:${MEMBER}`, now - 100_000);
  db.runes.recordEvent(`mercy:global:${MEMBER}`, 'call', now - 100_000);
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  db.individualSilences.set(GROUP, OTHER, {
    expiresAt: now + 60,
    moderatorJid: ADMIN,
  });
  db.individualSilences.set(OTHER_GROUP, OTHER, {
    expiresAt: now - 1,
    moderatorJid: ADMIN,
  });

  handler.pruneCaches();

  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM warnings').get().count, 1);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM moderation').get().count, 1);
  assert.equal(db.isBannedFromGroup(GROUP, MEMBER), true);
  assert.equal(db.isGloballyBanned(OTHER), true);
  assert.equal(db.isOperator(SUDO), true);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.equal(db.profanity.hasEvent(`mercy:${GROUP}:${MEMBER}`), true);
  assert.equal(db.runes.hasEvent(`mercy:global:${MEMBER}`, 'call'), true);
  assert.equal(db.individualSilences.getActive(GROUP, [MEMBER]).expires_at, null);
  assert.equal(db.individualSilences.getActive(GROUP, [OTHER]).expires_at, now + 60);
  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM individual_silences WHERE group_jid = ?',
  ).get(OTHER_GROUP).count, 1);
});

test('scheduled maintenance preserves moderation data across shutdown and database reopen', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase5-db-'));
  const databasePath = path.join(tempDir, 'isolated.db');
  let db = new NexusDatabase(databasePath);
  let handler;
  t.after(async () => {
    await handler?.shutdown();
    db?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  db.ensureGroup(GROUP, 'Persistent Test Group');
  db.addWarning(GROUP, MEMBER, 'persistent warning', ADMIN);
  db.logModeration(GROUP, 'kick', MEMBER, ADMIN, 'persistent moderation');
  db.banFromGroup(GROUP, MEMBER, 'persistent group ban', ADMIN);
  db.banGlobal(OTHER, 'persistent global ban', ADMIN);
  db.addOperator(SUDO, OWNER);
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.profanity.incrementViolation(GROUP, MEMBER);
  db.runes.recordEvent(`mercy:global:${MEMBER}`, 'call');
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  db.individualSilences.set(GROUP, OTHER, {
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    moderatorJid: ADMIN,
  });

  handler = createHandler({
    config: makeConfig(),
    db,
    logger,
    registry: makeRegistry([]),
    connection: null,
  });
  for (const field of [
    'maintenanceLastIntegrity',
    'maintenanceLastCheckpoint',
    'maintenanceLastDiagnostics',
    'maintenanceLastTempCleanup',
    'maintenanceLastRuntimeDiagnostics',
    'maintenanceLastCleanup',
  ]) {
    handler[field] = 0;
  }
  handler.runMaintenance(Date.now());
  await handler.maintenanceTempCleanupPromise;
  handler.pruneCaches();
  await handler.shutdown();
  handler = null;
  db.close();

  db = await NexusDatabase.open(databasePath);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM warnings').get().count, 1);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM moderation').get().count, 1);
  assert.equal(db.isBannedFromGroup(GROUP, MEMBER), true);
  assert.equal(db.isGloballyBanned(OTHER), true);
  assert.equal(db.isOperator(SUDO), true);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);
  assert.equal(db.runes.hasEvent(`mercy:global:${MEMBER}`, 'call'), true);
  assert.equal(db.individualSilences.getActive(GROUP, [MEMBER]).expires_at, null);
  assert.ok(db.individualSilences.getActive(GROUP, [OTHER]).expires_at);
  assert.equal(db.integrityCheck.ok, true);
});

test('worker maintenance and temporary cleanup failures are isolated and cannot overlap', async (t) => {
  const { db, handler } = createHarness(t);
  const now = Date.now();
  const logs = [];
  handler.logger = {
    debug: () => {},
    warn: (message) => logs.push(message),
    error: (message) => logs.push(message),
  };

  db.runMaintenanceAsync = async () => ({
    ok: false,
    error: { code: 'WORKER_TEST_FAILURE', message: 'maintenance worker failure' },
  });
  handler.services = {
    soundSticker: {
      cleanupOrphanedWorkDirs: async () => {
        throw new Error('temp-cleanup failure');
      },
    },
  };
  handler.maintenanceLastIntegrity = 0;
  handler.maintenanceLastCheckpoint = 0;
  handler.maintenanceLastDiagnostics = 0;
  handler.maintenanceLastTempCleanup = 0;

  await handler.runMaintenance(now);
  await handler.maintenanceTempCleanupPromise;

  assert.ok(logs.some((line) => line.includes('SQLite quick_check failed: maintenance worker failure')));
  assert.ok(logs.some((line) => line.includes('SQLite passive WAL checkpoint failed: maintenance worker failure')));
  assert.ok(logs.some((line) => line.includes('SQLite storage diagnostics failed: maintenance worker failure')));
  assert.ok(logs.some((line) => line.includes('Orphaned sound-sticker cleanup failed')));
  assert.equal(handler.maintenanceLastIntegrity, now);
  assert.equal(handler.maintenanceLastCheckpoint, now);
  assert.equal(handler.maintenanceLastDiagnostics, now);
  assert.equal(handler.maintenanceLastTempCleanup, now);

  let overlapCalls = 0;
  handler.maintenanceRunning = true;
  db.runMaintenanceAsync = async () => { overlapCalls += 1; return { ok: true }; };
  handler.maintenanceLastIntegrity = 0;
  await handler.runMaintenance(now + 24 * 60 * 60 * 1000);
  assert.equal(overlapCalls, 0);
});

test('cleanup worker failure is isolated and overlapping cleanup is rejected', async (t) => {
  const { db, handler } = createHarness(t);
  const now = Date.now();
  const logs = [];
  handler.logger = {
    debug: () => {},
    warn: (message) => logs.push(message),
    error: (message) => logs.push(message),
  };
  handler.maintenanceLastCleanup = 0;
  db.runMaintenanceAsync = async (tasks) => {
    assert.equal(tasks.cleanup, true);
    assert.equal(tasks.cleanupNowSeconds, Math.floor(now / 1000));
    return {
      ok: true,
      results: {
        cleanup: {
          ok: false,
          status: 'failed',
          error: { code: 'CLEANUP_LOCKED', message: 'cleanup worker could not obtain lock' },
        },
      },
    };
  };

  await handler.runMaintenance(now);
  assert.ok(logs.some((line) => line.includes('SQLite database cleanup failed: cleanup worker could not obtain lock')));
  assert.equal(handler.maintenanceRunning, false);

  let overlapCalls = 0;
  handler.maintenanceRunning = true;
  db.runMaintenanceAsync = async () => { overlapCalls += 1; return { ok: true }; };
  await handler.runMaintenance(now + 60_000);
  assert.equal(overlapCalls, 0);
});

test('runtime diagnostics report memory and collection sizes once maintenance is due', async (t) => {
  const { handler } = createHarness(t);
  const debugLines = [];
  handler.logger = {
    debug: (line) => debugLines.push(line),
    warn: () => {},
    error: () => {},
  };
  handler.maintenanceLastRuntimeDiagnostics = 0;

  await handler.runMaintenance(Date.now());

  assert.ok(debugLines.some((line) => line.startsWith('Runtime:') && line.includes('collections=')));
  assert.equal(handler.maintenanceRunning, false);
});

test('shutdown clears scheduler and caches and bounds Horus waiting', async (t) => {
  const { db, handler } = createHarness(t);
  handler.statusCache.put({ id: 'status', message: { conversation: 'status' } });
  handler.horus.cache.set('horus', { expiresAt: Date.now() + 60000 });
  handler.horus.vanishSeen.set('seen', Date.now() + 60000);
  assert.equal(db.protection.listeners.size, 1);

  await handler.shutdown();
  assert.equal(db.protection.listeners.size, 0);
  let quickChecks = 0;
  handler.db.quickCheck = () => { quickChecks += 1; return { ok: true, messages: ['ok'] }; };
  await handler.runMaintenance(Date.now() + 24 * 60 * 60 * 1000);

  assert.equal(handler.pruneTimer, null);
  assert.equal(quickChecks, 0);
  assert.equal(handler.statusCache.size, 0);
  assert.equal(handler.horus.cache.size, 0);
  assert.equal(handler.horus.vanishSeen.size, 0);
});

test('failed startup integrity logging cannot abort handler initialization', async (t) => {
  const db = new NexusDatabase(':memory:');
  db.integrityCheck = {
    ok: false,
    status: 'unavailable',
    verified: false,
    messages: [],
    error: { code: 'SQLITE_BUSY', message: 'temporary lock' },
  };
  const throwingLogger = {
    debug() { throw new Error('logger failure'); },
    warn() { throw new Error('logger failure'); },
    error() { throw new Error('logger failure'); },
  };
  const handler = createHandler({
    config: makeConfig(),
    db,
    logger: throwingLogger,
    registry: makeRegistry([makeCommand()]),
    connection: { state: 'open', uptimeMs: 1000 },
    services: {},
  });
  t.after(async () => {
    await handler.shutdown();
    await db.close();
  });

  assert.equal(handler.integrityWarningActive, true);
});

test('handler shutdown stops and awaits in-progress database maintenance', async (t) => {
  const { db, handler } = createHarness(t);
  let resolveMaintenance;
  let stopCalls = 0;
  db.runMaintenanceAsync = () => new Promise((resolve) => {
    resolveMaintenance = resolve;
  });
  db.stopMaintenance = async () => {
    stopCalls += 1;
    resolveMaintenance({
      ok: false,
      cancelled: true,
      error: { code: 'MAINTENANCE_CANCELLED', message: 'stopped' },
    });
  };
  handler.maintenanceLastIntegrity = 0;
  handler.maintenanceLastCheckpoint = 0;
  handler.maintenanceLastDiagnostics = 0;

  const maintenance = handler.runMaintenance(Date.now());
  assert.equal(handler.maintenanceRunning, true);
  await handler.shutdown();
  await maintenance;

  assert.equal(stopCalls, 1);
  assert.equal(handler.maintenanceRunning, false);
  assert.equal(handler.maintenancePromise, null);
});

test('command context preserves the cached fromMe key for private quoted messages', async (t) => {
  for (const fromMe of [true, false]) {
    let receivedKey;
    const command = makeCommand({
      name: 'quote-key',
      usage: 'quote-key',
      permissions: ['owner'],
      async execute(ctx) {
        receivedKey = ctx.quoted.key;
      },
    });

    const { handler, socket } = createHarness(t, { commands: [command] });
    const originalKey = {
      id: `quoted-private-${fromMe}`,
      remoteJid: OWNER,
      fromMe,
    };
    const messageKeys = new Map();
    handler.connection.rememberMessageKey = (key) => {
      messageKeys.set(`${key.remoteJid}:${key.id}`, key);
    };
    handler.connection.getMessageKey = (key) => {
      return messageKeys.get(`${key.remoteJid}:${key.id}`);
    };
    await handler.handleUpsert(socket, {
      messages: [{ key: originalKey, message: { conversation: 'previous message' } }],
      type: 'append',
    });

    await handler.processMessage(socket, {
      key: {
        id: `quote-command-${fromMe}`,
        remoteJid: OWNER,
        fromMe: false,
      },
      message: {
        extendedTextMessage: {
          text: '!quote-key',
          contextInfo: {
            stanzaId: originalKey.id,
            remoteJid: OWNER,
            quotedMessage: { imageMessage: { viewOnce: true } },
          },
        },
      },
    });
    assert.deepEqual(receivedKey, originalKey);
  }
});

test('ciphertext stubs do not claim deduplication and later recovered content can execute', async (t) => {
  const { handler, socket } = createHarness(t);
  const stub = makeMessage({
    id: 'RECOVERABLE-CIPHERTEXT',
    text: '!echo recovered',
  });
  stub.messageStubType = 2;
  stub.messageStubParameters = ['Bad MAC'];
  await handler.processMessage(socket, stub);

  await handler.processMessage(socket, makeMessage({
    id: 'RECOVERABLE-CIPHERTEXT',
    text: '!echo recovered',
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'RECOVERABLE-CIPHERTEXT',
    text: '!echo recovered',
  }));
  assert.deepEqual(
    socket.sent.map(({ content }) => content.text),
    ['echo:recovered'],
  );
});

test('empty unsupported messages do not corrupt duplicate protection', async (t) => {
  const { db, handler, socket } = createHarness(t);
  const unsupported = makeMessage({
    id: 'EMPTY-OR-UNSUPPORTED',
    text: '',
  });
  unsupported.message = { reactionMessage: {} };
  await handler.processMessage(socket, unsupported);
  assert.equal(db.claimMessage('EMPTY-OR-UNSUPPORTED', MEMBER), false);
});

test('category selectors route exact commands and preserve conflicting command aliases', async (t) => {
  const arise = makeCommand({
    name: 'arise',
    aliases: ['menu', 'commands'],
    async execute(ctx) {
      await ctx.reply(`category:${ctx.args[0]}`);
    },
  });
  const vigil = makeCommand({
    name: 'vigil',
    aliases: ['security', 'security-status'],
    async execute(ctx) {
      await ctx.reply('command:vigil');
    },
  });
  const wealth = makeCommand({
    name: 'wealth',
    aliases: ['economy', 'economy-status'],
    async execute(ctx) {
      await ctx.reply('command:wealth');
    },
  });
  const sovereign = makeCommand({
    name: 'sovereign',
    aliases: ['owner', 'sovereign-info'],
    async execute(ctx) {
      await ctx.reply('command:sovereign');
    },
  });
  const oracle = makeCommand({
    name: 'oracle',
    aliases: ['oracle-info'],
    async execute(ctx) {
      await ctx.reply('command:oracle');
    },
  });
  const { handler, socket } = createHarness(t, {
    commands: [arise, vigil, wealth, sovereign, oracle],
    config: {
      prefix: '?',
      rateLimit: { windowMs: 10000, maxCommands: 20, noticeCooldownMs: 1000 },
    },
  });
  const selectors = [
    ['THE SHRINE', 'general'],
    ['domain', 'domain'],
    ['security', 'security'],
    ['sovereign', 'sovereign'],
    ['ATLAS-RUNES', 'atlas-rune'],
    ['economy', 'economy'],
    ['chaos', 'fun'],
    ['oracle', 'ai'],
    ['relic', 'media'],
    ['utilities', 'utility'],
  ];

  for (const [index, [selector]] of selectors.entries()) {
    await handler.processMessage(socket, makeMessage({
      id: `CATEGORY-${index}`,
      text: `?${selector}`,
    }));
  }
  assert.deepEqual(
    socket.sent.slice(0, selectors.length).map(({ content }) => content.text),
    selectors.map(([, categoryId]) => `category:${categoryId}`),
  );

  for (const [index, [alias, expected]] of [
    ['security-status', 'command:vigil'],
    ['economy-status', 'command:wealth'],
    ['sovereign-info', 'command:sovereign'],
    ['oracle-info', 'command:oracle'],
  ].entries()) {
    await handler.processMessage(socket, makeMessage({
      id: `ALIAS-${index}`,
      text: `?${alias}`,
    }));
    assert.equal(socket.sent.at(-1).content.text, expected);
  }
});

test('group quote lookup includes the quoted participant when message IDs collide', async (t) => {
  let receivedKey;
  const command = makeCommand({
    name: 'group-quote-key',
    usage: 'group-quote-key',
    async execute(ctx) {
      receivedKey = ctx.quoted.key;
    },
  });
  const { handler, socket } = createHarness(t, { commands: [command] });
  const messageKeys = new Map();
  const cacheId = (key) => JSON.stringify([
    key.remoteJid,
    key.participant || '',
    key.id,
  ]);
  handler.connection.rememberMessageKey = (key) => {
    messageKeys.set(cacheId(key), key);
  };
  handler.connection.getMessageKey = (key) => messageKeys.get(cacheId(key));
  const quotedId = 'same-group-stanza';
  const firstKey = {
    id: quotedId,
    remoteJid: GROUP,
    participant: MEMBER,
    fromMe: false,
  };
  const secondKey = {
    id: quotedId,
    remoteJid: GROUP,
    participant: ADMIN,
    fromMe: false,
  };
  await handler.handleUpsert(socket, {
    messages: [
      { key: firstKey, message: { conversation: 'first message' } },
      { key: secondKey, message: { conversation: 'second message' } },
    ],
    type: 'append',
  });

  await handler.processMessage(socket, {
    key: { id: 'group-quote-command', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: {
      extendedTextMessage: {
        text: '!group-quote-key',
        contextInfo: {
          stanzaId: quotedId,
          remoteJid: GROUP,
          participant: ADMIN,
          quotedMessage: { imageMessage: { viewOnce: true } },
        },
      },
    },
  });

  assert.deepEqual(receivedKey, secondKey);
});

test('bot messages, status broadcasts and newsletters are ignored', async (t) => {
  const { socket, handler } = createHarness(t);
  await handler.processMessage(socket, makeMessage({ fromMe: true }));
  await handler.processMessage(socket, makeMessage({ chat: 'status@broadcast', id: 'S1' }));
  await handler.processMessage(socket, makeMessage({ chat: '123@broadcast', id: 'S2' }));
  await handler.processMessage(socket, makeMessage({ chat: '123@newsletter', id: 'S3' }));
  assert.equal(socket.sent.length, 0);
});

test('messages from the bot itself are ignored after claiming deduplication', async (t) => {
  const { socket, handler } = createHarness(t);
  await handler.processMessage(
    socket,
    makeMessage({ chat: GROUP, sender: BOT, text: '!echo hello' }),
  );
  assert.equal(socket.sent.length, 0);
});

test('duplicate message IDs and duplicate unknown-command notices are throttled', async (t) => {
  const { socket, handler } = createHarness(t);
  const message = makeMessage({ id: 'DUP1', text: '!unknown' });
  await handler.processMessage(socket, message);
  await handler.processMessage(socket, message);
  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /UNKNOWN CURSE/);

  await handler.processMessage(socket, makeMessage({ id: 'DUP2', text: '!unknown' }));
  assert.equal(socket.sent.length, 1);
});

function groupStatusMessage({
  id = 'GS1',
  author = MEMBER,
  participantAlt,
  content = { conversation: 'group status' },
} = {}) {
  return {
    key: {
      id,
      remoteJid: GROUP,
      participant: author,
      ...(participantAlt ? { participantAlt } : {}),
      fromMe: false,
    },
    message: {
      groupStatusMessageV2: { message: content },
    },
  };
}

test('Group Status publications use the revoke relay and never enter ordinary message handling', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  const relays = [];
  socket.relayMessage = async (jid, message, options) => {
    relays.push({ jid, message, options });
  };
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });

  const types = [
    { conversation: 'text status' },
    { extendedTextMessage: { text: 'extended text status' } },
    { imageMessage: { caption: 'image status' } },
    { videoMessage: { caption: 'video status' } },
    { audioMessage: { ptt: true } },
  ];
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: types.map((content, index) => groupStatusMessage({
      id: `GSTYPE${index}`,
      content,
    })),
  });
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [makeMessage({ id: 'ORDINARY-WITH-RUNE', text: 'ordinary text' })],
  });

  assert.equal(relays.length, types.length);
  assert.ok(relays.every(({ jid }) => jid === GROUP));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 0);
  assert.ok(!socket.sent.some(({ content }) => content?.delete));
});

test('Group Status admin and superadmin authors are exempt', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  const relays = [];
  socket.relayMessage = async (...args) => relays.push(args);
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'exile' });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupStatusMessage({ id: 'GS-ADMIN', author: ADMIN })],
  });

  assert.equal(relays.length, 0);
  assert.equal(db.runes.getViolationCount(GROUP, ADMIN, 'groupstatus'), 0);
  assert.deepEqual(socket.removed, []);
});

test('explicit global ban overrides Group Status admin and EXALT exemptions', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  const relays = [];
  socket.relayMessage = async (jid, message, options) => {
    relays.push({ jid, message, options });
  };
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'exile' });
  db.protection.grantExalt({ groupMeta: makeGroupMeta(true), targetJid: ADMIN });
  db.banGlobal(ADMIN, 'explicit global ban', OWNER);

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupStatusMessage({ id: 'BANNED-EXALT-STATUS', author: ADMIN })],
  });

  assert.equal(db.runes.hasEvent(`groupstatus:${GROUP}:BANNED-EXALT-STATUS`, 'groupstatus'), true);
  assert.equal(relays.length, 1);
});

test('Group Status preserves the author LID in revoke payloads and Rune accounting', async (t) => {
  const meta = makeGroupMeta(true);
  const authorLid = '551199999999@lid';
  meta.participants[0] = { id: MEMBER, lid: authorLid };
  const { db, socket, handler } = createHarness(t, { groupMeta: meta });
  const relays = [];
  socket.relayMessage = async (jid, message, options) => {
    relays.push({ jid, message, options });
  };
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'grace' });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupStatusMessage({
      id: 'GS-LID',
      author: authorLid,
      participantAlt: MEMBER,
    })],
  });

  assert.equal(relays[0].message.protocolMessage.key.participant, authorLid);
  assert.equal(db.runes.getViolationCount(GROUP, authorLid, 'groupstatus'), 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 0);
});

test('Group Status does not claim revocation when the bot is not an admin', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(false) });
  let relayCount = 0;
  socket.relayMessage = async () => { relayCount += 1; };
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [groupStatusMessage({ id: 'GS-NO-ADMIN' })],
  });

  assert.equal(relayCount, 0);
  assert.ok(socket.sent.some(({ content }) => /not a group admin/i.test(content?.text || '')));
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 0);
});

test('Group Status modes reuse Mercy, Grace and Exile enforcement', async (t) => {
  const mercy = createHarness(t, { groupMeta: makeGroupMeta(true) });
  mercy.db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });
  const mercyRelays = [];
  mercy.socket.relayMessage = async (...args) => mercyRelays.push(args);
  await mercy.handler.handleUpsert(mercy.socket, {
    type: 'notify',
    messages: [
      groupStatusMessage({ id: 'GS-MERCY-1' }),
      groupStatusMessage({ id: 'GS-MERCY-2' }),
    ],
  });
  assert.equal(mercyRelays.length, 2);
  assert.equal(mercy.socket.removed.length, 0);
  assert.equal(mercy.socket.sent.filter(({ content }) => /MERCY/.test(content?.text || '')).length, 1);

  const grace = createHarness(t, { groupMeta: makeGroupMeta(true) });
  grace.db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'grace' });
  grace.socket.relayMessage = async () => {};
  for (let index = 1; index <= 4; index += 1) {
    await grace.handler.handleUpsert(grace.socket, {
      type: 'notify',
      messages: [groupStatusMessage({ id: `GS-GRACE-${index}` })],
    });
  }
  assert.deepEqual(grace.socket.removed, [MEMBER]);
  assert.equal(grace.db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 0);

  const exile = createHarness(t, { groupMeta: makeGroupMeta(true) });
  exile.db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'exile' });
  exile.socket.relayMessage = async () => {};
  await exile.handler.handleUpsert(exile.socket, {
    type: 'notify',
    messages: [groupStatusMessage({ id: 'GS-EXILE' })],
  });
  assert.deepEqual(exile.socket.removed, [MEMBER]);
});

test('duplicate Group Status events are revoked and enforced only once', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'grace' });
  let relayCount = 0;
  socket.relayMessage = async () => {
    relayCount += 1;
    throw new Error('relay refused');
  };
  const duplicate = groupStatusMessage({ id: 'GS-DUPLICATE' });

  await handler.handleUpsert(socket, { type: 'notify', messages: [duplicate, duplicate] });

  assert.equal(relayCount, 1);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'groupstatus'), 1);
});

test('Group Status metadata and author failures fail closed; personal Status Mention Rune remains active', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  db.runes.setSetting(GROUP, 'groupstatus', { enabled: true, mode: 'mercy' });
  socket.groupMetadata = async () => {
    throw new Error('metadata unavailable');
  };
  let relayCount = 0;
  socket.relayMessage = async () => { relayCount += 1; };

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [
      groupStatusMessage({ id: 'GS-NO-META' }),
      groupStatusMessage({ id: 'GS-NO-AUTHOR', author: null }),
      {
        key: { id: 'GS-NO-GROUP', remoteJid: MEMBER, fromMe: false },
        message: { groupStatusMessageV2: { message: { conversation: '!echo must-not-run' } } },
      },
    ],
  });
  assert.equal(relayCount, 0);
  assert.ok(!socket.sent.some(({ content }) => /echo:must-not-run/.test(content?.text || '')));

  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'mercy' });
  socket.groupMetadata = async () => makeGroupMeta(true);
  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [{
      key: { id: 'PERSONAL-STATUS-MENTION', remoteJid: 'status@broadcast', participant: MEMBER },
      message: {
        extendedTextMessage: {
          text: 'status mention of group',
          contextInfo: { groupMentions: [{ groupJid: GROUP, groupSubject: 'Test Domain' }] },
        },
      },
    }],
  });
  assert.ok(socket.sent.some(({ content }) => /MENTION RUNE/.test(content?.text || '')));
  assert.equal(relayCount, 0);
});

test('ELEVATE bypasses Status group-mention enforcement before event claims', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  db.runes.setSetting(GROUP, 'mention', { enabled: true, mode: 'exile' });
  db.protection.grantElevate({
    groupMeta: makeGroupMeta(true),
    targetJid: MEMBER,
    featureId: 'mention',
  });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [{
      key: { id: 'PROTECTED-STATUS-MENTION', remoteJid: 'status@broadcast', participant: MEMBER },
      message: {
        extendedTextMessage: {
          text: 'status mention of group',
          contextInfo: { groupMentions: [{ groupJid: GROUP, groupSubject: 'Test Domain' }] },
        },
      },
    }],
  });

  assert.equal(db.runes.hasEvent('mention:status:PROTECTED-STATUS-MENTION', 'mention'), false);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'mention'), 0);
  assert.equal(socket.sent.length, 0);
});

test('commands receive parsed arguments and a complete context', async (t) => {
  let captured = null;
  const command = makeCommand({
    async execute(ctx) {
      captured = ctx;
      await ctx.reply(`echo:${ctx.args.join('|')}`);
    },
  });
  const { socket, handler } = createHarness(t, { commands: [command] });
  await handler.processMessage(
    socket,
    makeMessage({ chat: GROUP, sender: MEMBER, text: '!echo one two' }),
  );
  assert.equal(captured.chatJid, GROUP);
  assert.equal(captured.senderJid, MEMBER);
  assert.equal(captured.isGroup, true);
  assert.equal(captured.isAdmin, false);
  assert.deepEqual(captured.args, ['one', 'two']);
  assert.equal(captured.argsText, 'one two');
  assert.match(socket.sent[0].content.text, /echo:one\|two/);
});

test('a false Horus admission is not treated as message-processing success or failure', async (t) => {
  const { socket, handler } = createHarness(t);
  let admissions = 0;
  handler.horus.observeUpsert = () => {
    admissions += 1;
    return false;
  };

  await assert.doesNotReject(() => handler.processMessage(
    socket,
    makeMessage({ id: 'HORUS-REJECTED', text: '!echo still-works' }),
  ));
  assert.equal(admissions, 1);
  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /echo:still-works/);
});

test('MALICE off preserves ctx.reply and ctx.replyContent delivery', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
      await ctx.reply('plain reply', { mentions: [ctx.senderJid] });
      await ctx.replyContent(
        { image: { url: 'https://example.test/image.png' }, caption: 'rich reply' },
        { ephemeralExpiration: 60 },
      );
    },
  });
  const { socket, handler } = createHarness(t, { commands: [command] });
  const message = makeMessage({ id: 'MALICE-OFF', text: '!echo hello' });

  await handler.processMessage(socket, message);

  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[0].jid, MEMBER);
  assert.deepEqual(socket.sent[0].content, { text: 'plain reply', mentions: [MEMBER] });
  assert.equal(socket.sent[0].options.quoted, message);
  assert.equal(socket.sent[1].jid, MEMBER);
  assert.deepEqual(socket.sent[1].content, {
    image: { url: 'https://example.test/image.png' },
    caption: 'rich reply',
  });
  assert.equal(socket.sent[1].options.quoted, message);
  assert.equal(socket.sent[1].options.ephemeralExpiration, 60);
  assert.equal(socket.sent.filter(({ content }) => content.react).length, 0);
});

test('MALICE on buffers public replies, suppresses success and leaves direct sends alone', async (t) => {
  let continueExecution;
  const executionPaused = new Promise((resolve) => {
    continueExecution = resolve;
  });
  let replyReturned;
  const replyCaptured = new Promise((resolve) => {
    replyReturned = resolve;
  });
  const command = makeCommand({
    async execute(ctx) {
      await ctx.reply('captured text');
      await ctx.replyContent({ image: { url: 'https://example.test/image.png' } });
      await ctx.sock.sendMessage('side-effect@s.whatsapp.net', { text: 'private side effect' });
      replyReturned();
      await executionPaused;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  const processing = handler.processMessage(socket, makeMessage({ id: 'MALICE-ON' }));
  await replyCaptured;
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].jid, 'side-effect@s.whatsapp.net');

  continueExecution();
  await processing;
  assert.equal(socket.sent.filter(({ jid }) => jid === 'side-effect@s.whatsapp.net').length, 1);
  const reactions = socket.sent.filter(({ content }) => content.react);
  assert.equal(reactions.length, 1);
  assert.deepEqual(reactions[0], {
    jid: MEMBER,
    content: { react: { text: '✅', key: { id: 'MALICE-ON', remoteJid: MEMBER, fromMe: false } } },
    options: {},
  });
});

test('MALICE usage forwarding preserves ordered text and rich responses with origin context', async (t) => {
  let receivedMessage;
  let receivedSender;
  const command = makeCommand({
    async execute(ctx) {
      receivedMessage = ctx.message;
      receivedSender = ctx.senderJid;
      ctx.markUsage();
      await ctx.reply('Use !echo <text>', { mentions: [ctx.senderJid] });
      await ctx.replyContent(
        { image: { url: 'https://example.test/usage.png' }, caption: 'Additional instructions' },
        { ephemeralExpiration: 60 },
      );
    },
  });
  const { db, socket, handler } = createHarness(t, {
    commands: [command],
    groupMeta: makeGroupMeta(),
  });
  db.setSetting(MALICE_SETTING_KEY, true);
  const message = makeMessage({
    id: 'MALICE-USAGE',
    chat: GROUP,
    sender: MEMBER,
    text: '!echo',
  });

  await handler.processMessage(socket, message);

  const reactions = socket.sent.filter(({ content }) => content.react);
  assert.equal(reactions.length, 1);
  assert.deepEqual(reactions[0], {
    jid: GROUP,
    content: { react: { text: '⚠️', key: message.key } },
    options: {},
  });
  const ownerPayloads = socket.sent.filter(({ jid, content }) => jid === OWNER && !content.react);
  assert.equal(ownerPayloads.length, 3);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.match(ownerPayloads[0].content.text, /Test Domain/);
  assert.match(ownerPayloads[0].content.text, new RegExp(GROUP));
  assert.match(ownerPayloads[0].content.text, new RegExp(MEMBER));
  assert.match(ownerPayloads[0].content.text, /MESSAGE ID: MALICE-USAGE/);
  assert.match(ownerPayloads[0].content.text, /!echo/);
  assert.equal(ownerPayloads[1].content.text, 'Use !echo <text>');
  assert.deepEqual(ownerPayloads[1].content.mentions, [MEMBER]);
  assert.equal(ownerPayloads[1].options.quoted, undefined);
  assert.deepEqual(ownerPayloads[2].content, {
    image: { url: 'https://example.test/usage.png' },
    caption: 'Additional instructions',
  });
  assert.equal(ownerPayloads[2].options.ephemeralExpiration, 60);
  assert.equal(ownerPayloads[2].options.quoted, undefined);
  assert.equal(receivedMessage, message);
  assert.equal(receivedSender, MEMBER);
  assert.equal(message.key.id, 'MALICE-USAGE');
});

test('MALICE forwards existing failure responses and does not infer usage from CommandError text', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
      await ctx.reply('Earlier response');
      throw new CommandError('Use !echo <text> to continue.');
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-FAILURE' }));

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['❌'],
  );
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 3);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: FAILURE/);
  assert.equal(ownerPayloads[1].content.text, 'Earlier response');
  assert.match(ownerPayloads[2].content.text, /Use !echo <text> to continue/);
});

test('MALICE classifies only explicitly marked CommandErrors as usage', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
        throw new CommandError('Use !echo <text> to continue.', { code: 'COMMAND_USAGE' });
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-MARKED-USAGE' }));

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️'],
  );
  const ownerPayloads = socket.sent.filter(({ jid, content }) => jid === OWNER && !content.react);
  assert.equal(ownerPayloads.length, 2);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.match(ownerPayloads[1].content.text, /Use !echo <text> to continue/);
});

test('MALICE maps corrected command usage to warning and operational failure to failure', async (t) => {
  const { db, socket, handler } = createHarness(t, { commands: [bankCommand] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-BANK-USAGE', chat: GROUP, sender: MEMBER, text: '!bank deposit abc' }),
  );
  db.ensureEconomy = () => {
    throw new Error('injected economy database failure');
  };
  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-BANK-FAILURE', chat: GROUP, sender: ADMIN, text: '!bank deposit 100' }),
  );

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️', '❌'],
  );
  const ownerPayloads = socket.sent.filter(({ jid, content }) => jid === OWNER && !content.react);
  assert.equal(ownerPayloads.filter(({ content }) => /OUTCOME: USAGE/.test(content.text)).length, 1);
  assert.equal(ownerPayloads.filter(({ content }) => /OUTCOME: FAILURE/.test(content.text)).length, 1);
  assert.ok(ownerPayloads.some(({ content }) => /Name an amount between 1 and 1,000,000/.test(content.text)));
  assert.ok(ownerPayloads.some(({ content }) => /curse collapsed before completion/.test(content.text)));
});

test('MALICE classifies shared AI prompt usage and provider failures without changing OFF replies', async (t) => {
  const command = { ...akashaCommand, cooldownMs: 0 };
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  handler.services.ai = {
    async chat({ prompt }) {
      if (prompt === 'provider outage') throw new CommandError('AI provider unavailable');
      return 'unexpected answer';
    },
  };
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-AKASHA-USAGE', text: '!akasha' }));
  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-AKASHA-FAILURE', text: '!akasha provider outage' }),
  );

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️', '❌'],
  );
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 4);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.match(ownerPayloads[1].content.text, /Akasha/i);
  assert.match(ownerPayloads[2].content.text, /OUTCOME: FAILURE/);
  assert.match(ownerPayloads[3].content.text, /AI provider unavailable/);

  db.setSetting(MALICE_SETTING_KEY, false);
  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-AKASHA-OFF', text: '!akasha' }),
  );
  assert.equal(socket.sent.filter(({ content }) => content.react).length, 2);
  assert.equal(socket.sent.at(-1).jid, MEMBER);
  assert.match(socket.sent.at(-1).content.text, /Akasha/i);
});

test('MALICE classifies a missing moderation target as usage through shared validation', async (t) => {
  const { db, socket, handler } = createHarness(t, {
    commands: [exileCommand],
    groupMeta: makeGroupMeta(true),
  });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-EXILE-MISSING', chat: GROUP, sender: ADMIN, text: '!exile' }),
  );

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️'],
  );
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 2);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.match(ownerPayloads[1].content.text, /Mention the target/);
});

test('MALICE classifies non-user reset targets as usage and reset database errors as failures', async (t) => {
  const commands = [
    { ...spamruneCommand, cooldownMs: 0 },
    { ...profanityCommand, cooldownMs: 0 },
  ];
  const { db, socket, handler } = createHarness(t, {
    commands,
    groupMeta: makeGroupMeta(true),
  });
  db.setSetting(MALICE_SETTING_KEY, true);
  db.ensureGroup(GROUP, 'Test Domain');
  db.runes.incrementViolation(GROUP, MEMBER, 'link');
  db.profanity.incrementViolation(GROUP, MEMBER);

  await handler.processMessage(
    socket,
    makeMessage({
      id: 'MALICE-RUNE-GROUP-RESET',
      chat: GROUP,
      sender: ADMIN,
      text: `!spamrune reset ${GROUP}`,
    }),
  );
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'MALICE-PROFANITY-GROUP-RESET',
      chat: GROUP,
      sender: ADMIN,
      text: `!profanity reset ${GROUP}`,
    }),
  );

  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.equal(db.profanity.getViolationCount(GROUP, MEMBER), 1);

  db.runes.resetViolation = () => {
    throw new Error('injected reset database failure');
  };
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'MALICE-RUNE-RESET-DB-FAILURE',
      chat: GROUP,
      sender: ADMIN,
      text: `!spamrune reset ${MEMBER}`,
    }),
  );

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️', '⚠️', '❌'],
  );
  const ownerPayloads = socket.sent.filter(({ jid, content }) => jid === OWNER && !content.react);
  assert.equal(ownerPayloads.filter(({ content }) => /OUTCOME: USAGE/.test(content.text)).length, 2);
  assert.equal(ownerPayloads.filter(({ content }) => /OUTCOME: FAILURE/.test(content.text)).length, 1);
});

test('MALICE classifies the existing invalid mode instruction as usage', async (t) => {
  const { db, socket, handler } = createHarness(t, { commands: [modeCommand] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-MODE-USAGE', chat: OWNER, text: '!mode invalid' }),
  );

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️'],
  );
  const ownerPayloads = socket.sent.filter(({ jid, content }) => jid === OWNER && !content.react);
  assert.equal(ownerPayloads.length, 2);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.match(ownerPayloads[1].content.text, /not a known mode/);
});

test('MALICE forwards the existing generic execution failure response to the owner', async (t) => {
  const command = makeCommand({
    async execute() {
      throw new Error('internal failure');
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-GENERIC-FAILURE' }));

  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['❌'],
  );
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 2);
  assert.equal(ownerPayloads[0].jid, OWNER);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: FAILURE/);
  assert.equal(ownerPayloads[1].jid, OWNER);
  assert.match(
    ownerPayloads[1].content.text,
    /The curse collapsed before completion\. Nothing was silently accepted\./,
  );
  assert.doesNotMatch(socket.sent[1].content.text, /internal failure/);
});

test('MALICE reacts to a successful command with no captured response', async (t) => {
  const command = makeCommand({ async execute() {} });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);
  const message = makeMessage({ id: 'MALICE-EMPTY-SUCCESS' });

  await handler.processMessage(socket, message);

  assert.equal(socket.sent.length, 1);
  assert.deepEqual(socket.sent[0], {
    jid: MEMBER,
    content: { react: { text: '✅', key: message.key } },
    options: {},
  });
});

test('MALICE usage markers cannot change a finalized outcome', async (t) => {
  let invocationContext;
  const command = makeCommand({
    async execute(ctx) {
      invocationContext = ctx;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-FINAL-OUTCOME' }));

  const feedback = handler.commandFeedback.get(invocationContext);
  assert.equal(feedback.outcome, 'success');
  invocationContext.markUsage();
  assert.equal(feedback.outcome, 'success');
  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['✅'],
  );
});

test('MALICE drops late ctx.reply calls after finalization', async (t) => {
  let invocationContext;
  const command = makeCommand({
    async execute(ctx) {
      invocationContext = ctx;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-LATE-REPLY' }));
  const sentBeforeLateReply = socket.sent.length;

  invocationContext.markUsage();
  await invocationContext.reply('late response');

  assert.equal(socket.sent.length, sentBeforeLateReply);
  assert.equal(socket.sent.some(({ jid }) => jid === OWNER), false);
});

test('MALICE drops late ctx.replyContent calls after finalization', async (t) => {
  let invocationContext;
  const command = makeCommand({
    async execute(ctx) {
      invocationContext = ctx;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-LATE-RICH-REPLY' }));
  const sentBeforeLateReply = socket.sent.length;

  invocationContext.markUsage();
  await invocationContext.replyContent({
    image: { url: 'https://example.test/late.png' },
    caption: 'late rich response',
  });

  assert.equal(socket.sent.length, sentBeforeLateReply);
  assert.equal(socket.sent.some(({ jid }) => jid === OWNER), false);
});

test('MALICE keeps the enabled state captured when a command invocation starts', async (t) => {
  for (const { initial, changed, expectedReaction, expectedPublicReply } of [
    { initial: true, changed: false, expectedReaction: true, expectedPublicReply: false },
    { initial: false, changed: true, expectedReaction: false, expectedPublicReply: true },
  ]) {
    let release;
    let started;
    const executionStarted = new Promise((resolve) => {
      started = resolve;
    });
    const executionGate = new Promise((resolve) => {
      release = resolve;
    });
    const command = makeCommand({
      async execute(ctx) {
        await ctx.reply('state-bound response');
        started();
        await executionGate;
      },
    });
    const { db, socket, handler } = createHarness(t, { commands: [command] });
    db.setSetting(MALICE_SETTING_KEY, initial);
    const processing = handler.processMessage(
      socket,
      makeMessage({ id: `MALICE-SETTING-${initial}` }),
    );
    await executionStarted;
    db.setSetting(MALICE_SETTING_KEY, changed);
    release();
    await processing;

    assert.equal(
      socket.sent.filter(({ content }) => content.react).length,
      expectedReaction ? 1 : 0,
    );
    assert.equal(
      socket.sent.some(({ content }) => content.text === 'state-bound response'),
      expectedPublicReply,
    );
  }
});

test('MALICE does not react to ordinary messages or unknown commands', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.setSetting(MALICE_SETTING_KEY, true);

  await handler.processMessage(socket, makeMessage({ id: 'MALICE-ORDINARY', text: 'hello there' }));
  await handler.processMessage(socket, makeMessage({ id: 'MALICE-UNKNOWN', text: '!notRegistered' }));

  assert.equal(socket.sent.filter(({ content }) => content.react).length, 0);
});

test('MALICE timeout reacts as failure once and ignores late command completion', async (t) => {
  let started;
  const executionStarted = new Promise((resolve) => {
    started = resolve;
  });
  const command = makeCommand({
    async execute(ctx) {
      started();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await ctx.reply('late completion');
    },
  });
  const { db, socket, handler } = createHarness(t, {
    commands: [command],
    config: { executionTimeoutMs: 10 },
  });
  db.setSetting(MALICE_SETTING_KEY, true);
  const message = makeMessage({ id: 'MALICE-TIMEOUT' });
  const processing = handler.processMessage(socket, message);
  await executionStarted;
  await processing;
  await new Promise((resolve) => setTimeout(resolve, 60));

  const reactions = socket.sent.filter(({ content }) => content.react);
  assert.equal(reactions.length, 1);
  assert.deepEqual(reactions[0], {
    jid: MEMBER,
    content: { react: { text: '❌', key: message.key } },
    options: {},
  });
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 2);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: FAILURE/);
  assert.match(ownerPayloads[1].content.text, /execution limit/);
  assert.equal(socket.sent.some(({ content }) => content.text === 'late completion'), false);
});

test('MALICE reaction failure is logged without preventing owner feedback', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
      ctx.markUsage();
      await ctx.reply('Existing instruction');
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);
  const sendMessage = socket.sendMessage.bind(socket);
  let reactionAttempts = 0;
  socket.sendMessage = async (jid, content, options = {}) => {
    if (content.react) {
      reactionAttempts += 1;
      throw new Error('reaction delivery unavailable');
    }
    return sendMessage(jid, content, options);
  };

  await assert.doesNotReject(
    handler.processMessage(socket, makeMessage({ id: 'MALICE-REACTION-FAILURE' })),
  );
  assert.equal(reactionAttempts, 1);
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 2);
  assert.match(ownerPayloads[0].content.text, /OUTCOME: USAGE/);
  assert.equal(ownerPayloads[1].content.text, 'Existing instruction');
});

test('MALICE delayed usage responses retain each invocation context', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
      ctx.markUsage();
      await new Promise((resolve) => setTimeout(resolve, ctx.senderJid === MEMBER ? 15 : 1));
      await ctx.reply(`response:${ctx.message.key.id}:${ctx.senderJid}`);
    },
  });
  const { db, socket, handler } = createHarness(t, {
    commands: [command],
    groupMeta: makeGroupMeta(),
  });
  db.setSetting(MALICE_SETTING_KEY, true);

  await Promise.all([
    handler.processMessage(
      socket,
      makeMessage({ id: 'DELAY-MEMBER', chat: GROUP, sender: MEMBER, text: '!echo wait' }),
    ),
    handler.processMessage(
      socket,
      makeMessage({ id: 'DELAY-ADMIN', chat: GROUP, sender: ADMIN, text: '!echo wait' }),
    ),
  ]);

  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.length, 4);
  for (const [sender, messageId] of [[MEMBER, 'DELAY-MEMBER'], [ADMIN, 'DELAY-ADMIN']]) {
    const headerIndex = ownerPayloads.findIndex(({ content }) =>
      content.text?.includes(`INITIATOR: ${sender}`));
    assert.notEqual(headerIndex, -1);
    assert.equal(
      ownerPayloads[headerIndex + 1].content.text,
      `response:${messageId}:${sender}`,
    );
  }
});

test('MALICE owner delivery failures are logged without escaping command execution', async (t) => {
  const command = makeCommand({
    async execute(ctx) {
      ctx.markUsage();
      await ctx.reply('Existing instruction');
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting(MALICE_SETTING_KEY, true);
  socket.sendMessage = async (jid, content, options = {}) => {
    if (jid === OWNER) throw new Error('owner delivery unavailable');
    socket.sent.push({ jid, content, options });
    return { key: { id: `sent-${socket.sent.length}` } };
  };

  await assert.doesNotReject(
    handler.processMessage(socket, makeMessage({ id: 'MALICE-OWNER-FAILURE' })),
  );
  assert.deepEqual(
    socket.sent.filter(({ content }) => content.react).map(({ content }) => content.react.text),
    ['⚠️'],
  );
  assert.equal(socket.sent.filter(({ jid }) => jid === OWNER).length, 0);
});

test('permission failures are reported before command execution', async (t) => {
  let executed = false;
  const command = makeCommand({
    permissions: ['owner'],
    async execute() {
      executed = true;
    },
  });
  const { socket, handler } = createHarness(t, { commands: [command] });
  await handler.processMessage(
    socket,
    makeMessage({ chat: GROUP, sender: MEMBER, text: '!echo hello' }),
  );
  assert.equal(executed, false);
  assert.match(socket.sent[0].content.text, /AUTHORITY DENIED/);
  assert.match(socket.sent[0].content.text, /Sovereign owner/);
});

test('ordinary members, admins, owner and sudo dispatch both mention commands in groups', async (t) => {
  const { db, socket, handler } = createHarness(t, {
    commands: [convergeCommand, summonCommand],
    groupMeta: makeGroupMeta(true),
  });
  db.addOperator(SUDO, OWNER);

  for (const [sender, label] of [
    [MEMBER, 'member'],
    [ADMIN, 'admin'],
    [OWNER, 'owner'],
    [SUDO, 'sudo'],
  ]) {
    for (const command of ['converge', 'summon']) {
      const before = socket.sent.length;
      await handler.processMessage(socket, makeMessage({
        id: `DISPATCH-${label}-${command}`,
        chat: GROUP,
        sender,
        text: `!${command}`,
      }));

      const sends = socket.sent.slice(before);
      assert.equal(sends.length, 1, `${label} ${command}`);
      assert.equal(sends[0].jid, GROUP);
      assert.deepEqual(sends[0].content.mentions, [MEMBER, ADMIN]);
    }
  }
});

test('both mention commands remain group-only through the dispatcher', async (t) => {
  const { socket, handler } = createHarness(t, {
    commands: [convergeCommand, summonCommand],
  });

  for (const command of ['converge', 'summon']) {
    const before = socket.sent.length;
    await handler.processMessage(socket, makeMessage({
      id: `PRIVATE-${command}`,
      chat: MEMBER,
      text: `!${command}`,
    }));

    const replies = socket.sent.slice(before);
    assert.equal(replies.length, 1, command);
    assert.match(replies[0].content.text, /AUTHORITY DENIED/);
    assert.equal(replies[0].content.mentions, undefined);
  }
});

test('MALICE owner command works in DMs and groups while non-owners are denied', async (t) => {
  const { db, socket, handler } = createHarness(t, { commands: [maliceCommand] });

  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-DM', chat: OWNER, text: '!malice on' }),
  );
  assert.equal(db.getSettingBool('malice_enabled', false), true);
  assert.match(socket.sent.at(-1).content.text, /GLOBAL STATUS: ON/);

  const groupStatusMessage = makeMessage({
    id: 'MALICE-GROUP',
    chat: GROUP,
    sender: OWNER,
    text: '!feedback status',
  });
  await handler.processMessage(socket, groupStatusMessage);
  assert.deepEqual(socket.sent.at(-1), {
    jid: GROUP,
    content: { react: { text: '✅', key: groupStatusMessage.key } },
    options: {},
  });

  const reactionCount = socket.sent.filter(({ content }) => content.react).length;
  await handler.processMessage(
    socket,
    makeMessage({ id: 'MALICE-NONOWNER', chat: MEMBER, text: '!malice off' }),
  );
  assert.equal(db.getSettingBool('malice_enabled', false), true);
  assert.match(socket.sent.at(-1).content.text, /AUTHORITY DENIED/);
  assert.equal(socket.sent.filter(({ content }) => content.react).length, reactionCount);
});

test('botAdmin commands fail when the bot is not an admin', async (t) => {
  let executed = false;
  const command = makeCommand({
    permissions: ['admin', 'botAdmin'],
    async execute() {
      executed = true;
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [command],
    groupMeta: makeGroupMeta(false),
  });
  await handler.processMessage(
    socket,
    makeMessage({ chat: GROUP, sender: ADMIN, text: '!echo hello' }),
  );
  assert.equal(executed, false);
  assert.match(socket.sent[0].content.text, /bot must be a group admin/i);
});

test('command failures are contained and reported without crashing', async (t) => {
  const command = makeCommand({
    async execute() {
      throw new Error('internal failure');
    },
  });
  const { socket, handler } = createHarness(t, { commands: [command] });
  await handler.processMessage(socket, makeMessage({ text: '!echo hello' }));
  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /CURSE REJECTED/);
  assert.doesNotMatch(socket.sent[0].content.text, /internal failure/);
});

test('execution timeout prevents a stalled command from hanging the handler', async (t) => {
  const command = makeCommand({
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [command],
    config: { executionTimeoutMs: 10 },
  });
  await handler.processMessage(socket, makeMessage({ text: '!echo hello' }));
  assert.match(socket.sent[0].content.text, /execution limit/);
});

test('a timed-out command cannot send a later success after the timeout reply', async (t) => {
  let finish;
  const started = new Promise((resolve) => {
    finish = resolve;
  });
  const command = makeCommand({
    name: 'isis',
    async execute(ctx) {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await ctx.replyContent({ image: { url: 'https://cdn.example.test/late.png' }, caption: 'late success' });
      await ctx.reply('late success');
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [command],
    config: { executionTimeoutMs: 10 },
  });
  const processed = handler.processMessage(socket, makeMessage({ text: '!isis storm' }));
  await started;
  await processed;
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /execution limit/);
  assert.equal(socket.sent[0].content.image, undefined);
});

test('a command timeoutMs override is used without changing the default timeout', async (t) => {
  let slowRan = false;
  const slow = makeCommand({
    name: 'isis',
    timeoutMs: 80,
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      slowRan = true;
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [slow],
    config: { executionTimeoutMs: 10 },
  });
  await handler.processMessage(socket, makeMessage({ text: '!isis storm' }));
  assert.equal(slowRan, true);
  assert.equal(socket.sent.length, 0);

  let fastFailed = false;
  const fast = makeCommand({
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      fastFailed = true;
    },
  });
  const second = createHarness(t, {
    commands: [fast],
    config: { executionTimeoutMs: 10 },
  });
  await second.handler.processMessage(second.socket, makeMessage({ text: '!echo hello' }));
  assert.equal(fastFailed, false);
  assert.match(second.socket.sent[0].content.text, /execution limit/);
});

test('anti-link deletes the offending message and records a warning', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { antilink: 1, max_warnings: 3 });
  await handler.processMessage(
    socket,
    makeMessage({
      id: 'LINK1',
      chat: GROUP,
      sender: MEMBER,
      text: 'join https://example.com',
    }),
  );
  assert.equal(socket.sent[0].content.delete?.id, 'LINK1');
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
  assert.equal(db.runes.getViolationCount(GROUP, MEMBER, 'link'), 1);
  assert.ok(socket.sent.some((entry) => /LINK RUNE/.test(entry.content.text || '')));
});

test('admins and allies bypass group security filters', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { antilink: 1 });
  db.addAlly(GROUP, MEMBER, ADMIN);
  await handler.processMessage(
    socket,
    makeMessage({ id: 'LINK2', chat: GROUP, sender: MEMBER, text: 'https://example.com' }),
  );
  assert.equal(socket.sent.length, 0);
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);
});

test('absence mode silences non-owners and leaves owner commands intact', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.setSetting('absence_enabled', '1');
  db.setSetting('absence_message', 'The King is absent.');

  await handler.processMessage(socket, makeMessage({ id: 'A1', text: '!echo hello' }));
  assert.match(socket.sent.at(-1).content.text, /ABSENCE/);
  assert.match(socket.sent.at(-1).content.text, /The King is absent\./);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'A2', chat: OWNER, sender: undefined, text: '!echo hello' }),
  );
  assert.match(socket.sent.at(-1).content.text, /echo:hello/);
});

test('per-user rate limits stop excess commands', async (t) => {
  const { socket, handler } = createHarness(t, {
    config: { rateLimit: { windowMs: 10000, maxCommands: 2, noticeCooldownMs: 1000 } },
  });
  await handler.processMessage(socket, makeMessage({ id: 'R1', text: '!echo one' }));
  await handler.processMessage(socket, makeMessage({ id: 'R2', text: '!echo two' }));
  await handler.processMessage(socket, makeMessage({ id: 'R3', text: '!echo three' }));
  assert.equal(socket.sent.length, 3);
  assert.match(socket.sent[2].content.text, /THROTTLED/);
});

test('participant removals reach the game manager before goodbye notices', async (t) => {
  const { socket, handler, games } = createHarness(t);
  const departures = [];
  const game = {
    onText() {},
    async onPlayerLeave(session, playerJid, api, input) {
      departures.push({ session, playerJid, input });
      api.end();
      await api.send({ text: 'player left' });
    },
  };
  const session = games.start(GROUP, { type: 'tictactoe', game, starterJid: MEMBER });

  await handler.handleParticipants(socket, {
    id: GROUP,
    participants: [MEMBER],
    action: 'remove',
  });

  assert.equal(departures.length, 1);
  assert.equal(departures[0].session.id, session.id);
  assert.equal(departures[0].playerJid, MEMBER);
  assert.ok(departures[0].input.groupMeta);
  assert.equal(departures[0].input.socket, socket);
  assert.equal(games.hasSession(GROUP), false);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].content.text, 'player left');
});

test('welcome and goodbye use real participant events and WhatsApp mentions', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { welcome_enabled: 1, goodbye_enabled: 1 });

  await handler.handleParticipants(socket, { id: GROUP, participants: [MEMBER], action: 'add' });
  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /@111 entered Test Domain\./);
  assert.deepEqual(socket.sent[0].content.mentions, [MEMBER]);

  await handler.handleParticipants(socket, { id: GROUP, participants: [MEMBER], action: 'remove' });
  assert.equal(socket.sent.length, 2);
  assert.match(socket.sent[1].content.text, /@111 left Test Domain\./);
  assert.deepEqual(socket.sent[1].content.mentions, [MEMBER]);
});

test('missing access mode defaults to COVENANT and silently ignores ordinary users', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { db, socket, handler, games } = createHarness(t, { commands: [command], accessMode: null });
  assert.equal(db.getSetting('access_mode'), null);
  db.addOperator(SUDO, OWNER);
  const game = {
    calls: [],
    onText(session, text) {
      this.calls.push(text);
    },
  };
  games.start(MEMBER, { type: 'test', game });

  await handler.processMessage(socket, makeMessage({ id: 'C1', text: '!echo hello' }));
  await handler.processMessage(socket, makeMessage({ id: 'C2', text: '!unknown' }));
  await handler.processMessage(socket, makeMessage({ id: 'C3', text: 'game move' }));
  assert.equal(executed, 0);
  assert.equal(socket.sent.length, 0);
  assert.equal(game.calls.length, 0);
  assert.equal(db.getUser(MEMBER), null);

  await handler.processMessage(socket, makeMessage({ id: 'C4', chat: SUDO, text: '!echo hello' }));
  await handler.processMessage(socket, makeMessage({ id: 'C5', chat: OWNER, text: '!echo hello' }));
  assert.equal(executed, 2);
});

test('VEIL permits only the owner and silently ignores sudo and ordinary users', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { db, socket, handler, games } = createHarness(t, { commands: [command] });
  db.setSetting('access_mode', 'veil');
  db.addOperator(SUDO, OWNER);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { antilink: 1 });
  const game = {
    calls: [],
    onText(session, text, api, input) {
      this.calls.push({ session, text, api, input });
    },
  };
  games.start(MEMBER, { type: 'test', game });

  await handler.processMessage(socket, makeMessage({ id: 'V1', text: '!echo hello' }));
  await handler.processMessage(socket, makeMessage({ id: 'V2', text: '!unknown' }));
  await handler.processMessage(socket, makeMessage({ id: 'V3', chat: SUDO, text: '!echo hello' }));
  await handler.processMessage(
    socket,
    makeMessage({ id: 'V4', chat: GROUP, sender: MEMBER, text: 'https://example.com' }),
  );
  await handler.processMessage(socket, makeMessage({ id: 'V5', text: 'game move' }));

  assert.equal(executed, 0);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'V4'));
  assert.equal(game.calls.length, 0);
  assert.equal(db.getUser(MEMBER), null);
  assert.equal(db.countWarnings(GROUP, MEMBER), 0);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'V6', chat: OWNER, text: '!echo hello' }),
  );
  assert.equal(executed, 1);
});

test('COVENANT permits the owner and sudo users and silently ignores ordinary users', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { db, socket, handler, games } = createHarness(t, { commands: [command] });
  db.setSetting('access_mode', 'covenant');
  db.addOperator(SUDO, OWNER);
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { antilink: 1 });
  const game = {
    calls: [],
    onText(session, text) {
      this.calls.push(text);
    },
  };
  games.start(MEMBER, { type: 'test', game });

  await handler.processMessage(socket, makeMessage({ id: 'W1', text: '!echo hello' }));
  await handler.processMessage(socket, makeMessage({ id: 'W2', text: '!unknown' }));
  await handler.processMessage(socket, makeMessage({ id: 'W3', text: 'game move' }));
  await handler.processMessage(
    socket,
    makeMessage({ id: 'W6', chat: GROUP, sender: MEMBER, text: 'https://example.com' }),
  );
  assert.equal(executed, 0);
  assert.ok(socket.sent.some((entry) => entry.content.delete?.id === 'W6'));
  assert.equal(game.calls.length, 0);
  assert.equal(db.getUser(MEMBER), null);

  await handler.processMessage(socket, makeMessage({ id: 'W4', chat: SUDO, text: '!echo hello' }));
  await handler.processMessage(socket, makeMessage({ id: 'W5', chat: OWNER, text: '!echo hello' }));
  assert.equal(executed, 2);
});

test('owner DM using the normal phone-number JID keeps owner permissions', async (t) => {
  const ownerPhone = '2349159530797@s.whatsapp.net';
  let executed = 0;
  const command = makeCommand({
    permissions: ['owner'],
    async execute() {
      executed += 1;
    },
  });
  const { handler, socket } = createHarness(t, {
    commands: [command],
    config: { ownerJid: ownerPhone },
    accessMode: 'covenant',
  });

  await handler.processMessage(socket, makeMessage({
    id: 'OWNER-PHONE-DM',
    chat: ownerPhone,
    text: '!echo hello',
  }));
  assert.equal(executed, 1);
});

test('owner DM using a LID and remoteJidAlt resolves permission without duplicate users', async (t) => {
  const ownerPhone = '2349159530797@s.whatsapp.net';
  let executed = 0;
  const command = makeCommand({
    permissions: ['owner'],
    async execute() {
      executed += 1;
    },
  });
  const { db, handler, socket } = createHarness(t, {
    commands: [command],
    config: { ownerJid: ownerPhone },
    accessMode: 'covenant',
  });
  const ownerLid = '555555555555555@lid';

  await handler.processMessage(socket, {
    key: {
      id: 'OWNER-LID-DM',
      remoteJid: ownerLid,
      remoteJidAlt: ownerPhone,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });

  assert.equal(executed, 1);
  assert.ok(db.getUser(ownerLid));
  assert.equal(db.getUser(ownerPhone), null);
});

test('group owner LID mapped to configured phone JID can run owner-only commands', async (t) => {
  const ownerPhone = '2349159530797@s.whatsapp.net';
  const ownerLid = '555555555555555@lid';
  let executed = 0;
  const command = makeCommand({
    permissions: ['owner'],
    async execute() {
      executed += 1;
    },
  });
  const groupMeta = {
    owner: ADMIN,
    participants: [
      { id: ownerLid, phoneNumber: ownerPhone },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: 'admin' },
    ],
  };
  const { handler, socket } = createHarness(t, {
    commands: [command],
    config: { ownerJid: ownerPhone },
    accessMode: 'covenant',
    groupMeta,
  });

  await handler.processMessage(socket, {
    key: {
      id: 'GROUP-OWNER-LID',
      remoteJid: GROUP,
      participant: ownerLid,
      participantAlt: ownerPhone,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });

  assert.equal(executed, 1);
});

test('operator DM using a LID resolves operator command permission', async (t) => {
  const operatorPhone = '2348033300333@s.whatsapp.net';
  let executed = 0;
  const command = makeCommand({
    permissions: ['sudo'],
    async execute() {
      executed += 1;
    },
  });
  const { db, handler, socket } = createHarness(t, {
    commands: [command],
    accessMode: 'covenant',
  });
  const operatorLid = '666666666666666@lid';
  db.addOperator(operatorPhone, OWNER);

  await handler.processMessage(socket, {
    key: {
      id: 'OPERATOR-LID-DM',
      remoteJid: operatorLid,
      remoteJidAlt: operatorPhone,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });

  assert.equal(executed, 1);
  assert.ok(db.getUser(operatorLid));
  assert.equal(db.getUser(operatorPhone), null);
});

test('group participantAlt resolves admin permissions from group metadata', async (t) => {
  let executed = 0;
  const command = makeCommand({
    permissions: ['admin'],
    async execute() {
      executed += 1;
    },
  });
  const { handler, socket } = createHarness(t, {
    commands: [command],
    groupMeta: makeGroupMeta(),
  });

  await handler.processMessage(socket, {
    key: {
      id: 'GROUP-ADMIN-ALT',
      remoteJid: GROUP,
      participant: 'admin-account@lid',
      participantAlt: ADMIN,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });

  assert.equal(executed, 1);
});

test('ambiguous group aliases do not grant admin access, independent of participant ordering', async (t) => {
  for (const [index, participants] of [
    [
      { id: 'member@lid', lid: 'shared@lid' },
      { id: 'admin@lid', lid: 'shared@lid', admin: 'admin' },
    ],
    [
      { id: 'admin@lid', lid: 'shared@lid', admin: 'admin' },
      { id: 'member@lid', lid: 'shared@lid' },
    ],
  ].entries()) {
    let executed = 0;
    const command = makeCommand({
      permissions: ['admin'],
      async execute() {
        executed += 1;
      },
    });
    const { socket, handler } = createHarness(t, {
      commands: [command],
      groupMeta: { participants },
    });

    await handler.processMessage(socket, {
      key: {
        id: `SHARED-ADMIN-${index}`,
        remoteJid: GROUP,
        participant: 'member@lid',
        fromMe: false,
      },
      message: { conversation: '!echo hello' },
    });
    assert.equal(executed, 0);
    assert.match(socket.sent.at(-1).content.text, /AUTHORITY DENIED/);

    await handler.processMessage(socket, {
      key: {
        id: `CANONICAL-ADMIN-${index}`,
        remoteJid: GROUP,
        participant: 'admin@lid',
        fromMe: false,
      },
      message: { conversation: '!echo hello' },
    });
    assert.equal(executed, 1);
  }
});

test('ambiguous owner aliases do not authorize in either metadata order', async (t) => {
  for (const [index, participants] of [
    [
      { id: 'member@lid', lid: 'owner-shared@lid' },
      { id: 'owner@lid', lid: 'owner-shared@lid' },
    ],
    [
      { id: 'owner@lid', lid: 'owner-shared@lid' },
      { id: 'member@lid', lid: 'owner-shared@lid' },
    ],
  ].entries()) {
    let executed = 0;
    const command = makeCommand({
      permissions: ['owner'],
      async execute() {
        executed += 1;
      },
    });
    const { socket, handler } = createHarness(t, {
      commands: [command],
      config: { ownerJid: 'owner-shared@lid' },
      groupMeta: { participants },
    });

    await handler.processMessage(socket, {
      key: {
        id: `SHARED-OWNER-${index}`,
        remoteJid: GROUP,
        participant: 'member@lid',
        fromMe: false,
      },
      message: { conversation: '!echo hello' },
    });
    assert.equal(executed, 0);
    assert.match(socket.sent.at(-1).content.text, /AUTHORITY DENIED/);

    await handler.processMessage(socket, {
      key: {
        id: `AMBIGUOUS-OWNER-${index}`,
        remoteJid: GROUP,
        participant: 'owner-shared@lid',
        fromMe: false,
      },
      message: { conversation: '!echo hello' },
    });
    assert.equal(executed, 0);
    assert.match(socket.sent.at(-1).content.text, /AUTHORITY DENIED/);

    let canonicalOwnerExecuted = false;
    const canonicalOwnerCommand = makeCommand({
      permissions: ['owner'],
      async execute() {
        canonicalOwnerExecuted = true;
      },
    });
    const canonicalOwner = createHarness(t, {
      commands: [canonicalOwnerCommand],
      config: { ownerJid: 'owner@lid' },
      groupMeta: { participants },
    });
    await canonicalOwner.handler.processMessage(canonicalOwner.socket, {
      key: {
        id: `CANONICAL-OWNER-${index}`,
        remoteJid: GROUP,
        participant: 'owner@lid',
        fromMe: false,
      },
      message: { conversation: '!echo hello' },
    });
    assert.equal(canonicalOwnerExecuted, true);
  }
});

test('ban checks recognize DM and group identities through message aliases', async (t) => {
  let dmExecuted = 0;
  const dmCommand = makeCommand({
    async execute() {
      dmExecuted += 1;
    },
  });
  const dm = createHarness(t, { commands: [dmCommand] });
  const bannedLid = '777777777777777@lid';
  dm.db.banGlobal(SUDO, 'test', OWNER);
  dm.db.protection.grantExalt({ targetJid: SUDO });

  await dm.handler.processMessage(dm.socket, {
    key: {
      id: 'GLOBAL-BAN-ALT',
      remoteJid: bannedLid,
      remoteJidAlt: SUDO,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });
  assert.equal(dmExecuted, 0);
  assert.equal(dm.db.getUser(bannedLid), null);

  let groupExecuted = 0;
  const groupCommand = makeCommand({
    async execute() {
      groupExecuted += 1;
    },
  });
  const group = createHarness(t, {
    commands: [groupCommand],
    groupMeta: makeGroupMeta(true),
  });
  const groupLid = '888888888888888@lid';
  group.db.banFromGroup(GROUP, MEMBER, 'test', OWNER);
  group.db.protection.grantExalt({ targetJid: MEMBER });

  await group.handler.processMessage(group.socket, {
    key: {
      id: 'GROUP-BAN-ALT',
      remoteJid: GROUP,
      participant: groupLid,
      participantAlt: MEMBER,
      fromMe: false,
    },
    message: { conversation: '!echo hello' },
  });
  assert.equal(groupExecuted, 0);
  assert.deepEqual(group.socket.removed, [groupLid]);
});

test('group ban still removes an EXALT-protected returning member', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  db.banFromGroup(GROUP, MEMBER, 'explicit group ban', OWNER);
  db.protection.grantExalt({ targetJid: MEMBER });

  await handler.processMessage(socket, makeMessage({
    id: 'BANNED-AND-EXALTED',
    chat: GROUP,
    sender: MEMBER,
    text: 'returning message',
  }));

  assert.deepEqual(socket.removed, [MEMBER]);
});

test('protection commands resolve group replies and private direct/reply targets through dispatch', async (t) => {
  const commands = [exaltCommand, revokeCommand, elevateCommand, stripCommand];
  const { db, socket, handler } = createHarness(t, {
    commands,
    groupMeta: makeGroupMeta(true),
  });
  db.addOperator(SUDO, OWNER);

  const sendGroupReply = async (id, text) => {
    const message = makeMessage({
      id,
      chat: GROUP,
      sender: SUDO,
      text: '',
    });
    message.message = {
      extendedTextMessage: {
        text,
        contextInfo: {
          participant: MEMBER,
          stanzaId: `QUOTED-${id}`,
          quotedMessage: { conversation: 'target message' },
        },
      },
    };
    await handler.processMessage(socket, message);
  };

  await sendGroupReply('CMD-EXALT-REPLY', '!exalt');
  assert.equal(db.protection.isExalted(null, MEMBER), true);
  await sendGroupReply('CMD-ELEVATE-REPLY', '!elevate link');
  assert.equal(db.protection.isElevated('link', null, MEMBER), true);
  await sendGroupReply('CMD-STRIP-REPLY', '!strip link');
  assert.equal(db.protection.isElevated('link', null, MEMBER), false);
  await sendGroupReply('CMD-REVOKE-REPLY', '!revoke');
  assert.equal(db.protection.isExalted(null, MEMBER), false);

  const direct = makeMessage({
    id: 'CMD-EXALT-DM-DIRECT',
    chat: SUDO,
    sender: SUDO,
    text: `!exalt ${OTHER}`,
  });
  await handler.processMessage(socket, direct);
  assert.equal(db.protection.isExalted(null, OTHER), true);

  const dmReply = makeMessage({
    id: 'CMD-REVOKE-DM-REPLY',
    chat: SUDO,
    sender: SUDO,
    text: '',
  });
  dmReply.message = {
    extendedTextMessage: {
      text: '!revoke',
      contextInfo: {
        remoteJid: OTHER,
        stanzaId: 'QUOTED-DM-TARGET',
        quotedMessage: { conversation: 'direct target' },
      },
    },
  };
  await handler.processMessage(socket, dmReply);
  assert.equal(db.protection.isExalted(null, OTHER), false);
});

test('ordinary members cannot dispatch sudo-only protection commands', async (t) => {
  const { db, socket, handler } = createHarness(t, {
    commands: [exaltCommand, revokeCommand, elevateCommand, stripCommand],
    groupMeta: makeGroupMeta(true),
  });
  await handler.processMessage(socket, makeMessage({
    id: 'UNAUTHORIZED-EXALT',
    chat: GROUP,
    sender: MEMBER,
    text: `!exalt ${OTHER}`,
  }));
  assert.equal(db.protection.isExalted(null, OTHER), false);
  assert.equal(db.protection.listExalt().length, 0);
});

test('group metadata failures log the operation and remain fail-closed', async (t) => {
  const { handler, socket } = createHarness(t);
  const diagnostics = [];
  handler.logger = {
    debug: (message) => diagnostics.push(message),
  };
  socket.groupMetadata = async () => {
    throw new Error('SENSITIVE_METADATA_ERROR');
  };

  assert.equal(await handler.getGroupMetadata(socket, GROUP, {
    operation: 'message authorization',
  }), null);
  assert.match(diagnostics[0], /message authorization/);
  assert.match(diagnostics[0], /existing stale-cache policy applies/);
  assert.doesNotMatch(diagnostics[0], /SENSITIVE_METADATA_ERROR/);
});

test('AWAKEN permits public access subject to existing command permissions', async (t) => {
  let executed = false;
  const command = makeCommand({
    permissions: ['owner'],
    cooldownMs: 0,
    async execute() {
      executed = true;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.setSetting('access_mode', 'awaken');

  await handler.processMessage(socket, makeMessage({ id: 'P1', text: '!echo hello' }));
  assert.equal(executed, false);
  assert.match(socket.sent[0].content.text, /AUTHORITY DENIED/);

  await handler.processMessage(socket, makeMessage({ id: 'P2', text: '!unknown' }));
  assert.match(socket.sent[1].content.text, /UNKNOWN CURSE/);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'P3', chat: OWNER, text: '!echo hello' }),
  );
  assert.equal(executed, true);
});

test('only the owner can change modes; sudo users cannot', async (t) => {
  let seen = null;
  const command = makeCommand({
    name: 'mode',
    permissions: ['owner'],
    async execute(ctx) {
      seen = ctx.senderJid;
      await ctx.reply(`mode:${ctx.argsText || 'status'}`);
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.addOperator(SUDO, OWNER);

  await handler.processMessage(socket, makeMessage({ id: 'M1', chat: SUDO, text: '!mode veil' }));
  assert.equal(seen, null);
  assert.match(socket.sent.at(-1).content.text, /AUTHORITY DENIED/);

  await handler.processMessage(socket, makeMessage({ id: 'M2', chat: OWNER, text: '!mode veil' }));
  assert.equal(seen, OWNER);
  assert.match(socket.sent.at(-1).content.text, /mode:veil/);
});

test('restricted modes do not block group participant lifecycle events', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.setSetting('access_mode', 'veil');
  db.ensureGroup(GROUP, 'Test Domain');
  db.updateGroup(GROUP, { welcome_enabled: 1 });
  await handler.handleParticipants(socket, { id: GROUP, participants: [MEMBER], action: 'add' });
  assert.equal(socket.sent.length, 1);
  assert.match(socket.sent[0].content.text, /@111 entered Test Domain\./);
});

test('group participant bans match every reported identity alias and remove the primary JID', async (t) => {
  const cases = [
    {
      banned: '444444444444444@s.whatsapp.net',
      participant: { id: '444444444444444@s.whatsapp.net' },
      expectedRemoval: '444444444444444@s.whatsapp.net',
    },
    {
      banned: '666666666666666@s.whatsapp.net',
      participant: {
        id: '555555555555555@lid',
        phoneNumber: '666666666666666@s.whatsapp.net',
      },
      expectedRemoval: '555555555555555@lid',
    },
    {
      banned: '888888888888888@lid',
      participant: {
        id: '777777777777777@s.whatsapp.net',
        lid: '888888888888888@lid',
      },
      expectedRemoval: '777777777777777@s.whatsapp.net',
    },
    {
      banned: '333333333333333@s.whatsapp.net',
      participant: {
        id: '999999999999999@s.whatsapp.net',
        phoneNumber: '101010101010101@s.whatsapp.net',
      },
      expectedRemoval: null,
    },
  ];

  for (const { banned, participant, expectedRemoval } of cases) {
    const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
    db.banFromGroup(GROUP, banned, 'test', OWNER);
    await handler.handleParticipants(socket, {
      id: GROUP,
      participants: [participant],
      action: 'add',
    });
    assert.deepEqual(
      socket.removed,
      expectedRemoval ? [expectedRemoval] : [],
      `ban lookup for ${banned}`,
    );
  }
});

test('non-owners cannot bind, unbind or list sudo users', async (t) => {
  const bound = [];
  const bind = makeCommand({
    name: 'bind',
    aliases: ['sudo', 'edictor', 'operators'],
    permissions: ['owner'],
    async execute(ctx) {
      bound.push(ctx.commandName);
      await ctx.reply(`bind:${ctx.argsText}`);
    },
  });
  const unbind = makeCommand({
    name: 'unbind',
    permissions: ['owner'],
    async execute(ctx) {
      bound.push('unbind');
      await ctx.reply(`unbind:${ctx.argsText}`);
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [bind, unbind] });
  db.addOperator(SUDO, OWNER);

  await handler.processMessage(socket, makeMessage({ id: 'B1', chat: SUDO, text: '!bind list' }));
  await handler.processMessage(socket, makeMessage({ id: 'B2', chat: MEMBER, text: '!unbind @333' }));
  await handler.processMessage(socket, makeMessage({ id: 'B3', chat: SUDO, text: '!sudo add @111' }));
  assert.equal(bound.length, 0);
  assert.equal(socket.sent.length, 3);
  assert.ok(socket.sent.every((entry) => /AUTHORITY DENIED/.test(entry.content.text)));

  await handler.processMessage(socket, makeMessage({ id: 'B4', chat: OWNER, text: '!bind list' }));
  assert.deepEqual(bound, ['bind']);
});

test('linked-owner phone commands pass fromMe while bot outbound 3EB0 ids stay ignored', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [command],
    config: { ownerJid: BOT },
    user: { id: `${BOT.split('@')[0]}:12@s.whatsapp.net`, lid: '111111111111111@lid' },
    accessMode: 'covenant',
  });

  await handler.processMessage(
    socket,
    makeMessage({ id: '3EB0DEADBEEFCAFE01', chat: MEMBER, fromMe: true, text: '!echo hello' }),
  );
  assert.equal(executed, 0);
  assert.equal(socket.sent.length, 0);

  await handler.processMessage(
    socket,
    makeMessage({ id: 'PHONEOWNER1', chat: MEMBER, fromMe: true, text: '!echo hello' }),
  );
  assert.equal(executed, 1);
});

test('fromMe commands from a non-owner bot session remain ignored', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { socket, handler } = createHarness(t, { commands: [command], accessMode: 'covenant' });

  await handler.processMessage(
    socket,
    makeMessage({ id: 'PHONESTRANGER1', chat: MEMBER, fromMe: true, text: '!echo hello' }),
  );
  assert.equal(executed, 0);
  assert.equal(socket.sent.length, 0);
});

test('linked owner can run owner-only commands in a group via fromMe', async (t) => {
  let seen = null;
  const command = makeCommand({
    name: 'mode',
    permissions: ['owner'],
    async execute(ctx) {
      seen = ctx.senderJid;
      await ctx.reply(`mode:${ctx.argsText || 'status'}`);
    },
  });
  const { socket, handler } = createHarness(t, {
    commands: [command],
    config: { ownerJid: BOT },
    user: { id: BOT },
    accessMode: 'covenant',
  });

  await handler.processMessage(
    socket,
    makeMessage({
      id: 'PHONEOWNER2',
      chat: GROUP,
      sender: BOT,
      fromMe: true,
      text: '!mode veil',
    }),
  );
  assert.equal(seen, BOT);
  assert.match(socket.sent.at(-1).content.text, /mode:veil/);
});

test('individual silence deletes ordinary messages and commands before routing', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });

  await handler.processMessage(socket, makeMessage({
    id: 'SILENCED-TEXT',
    chat: GROUP,
    sender: MEMBER,
    text: 'ordinary message',
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'SILENCED-COMMAND',
    chat: GROUP,
    sender: MEMBER,
    text: '!echo hello',
  }));

  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[0].content.delete.id, 'SILENCED-TEXT');
  assert.equal(socket.sent[1].content.delete.id, 'SILENCED-COMMAND');
  assert.equal(executed, 0);
  assert.equal(db.getUser(MEMBER), null);
});

test('individual silence remains effective for an EXALT-protected sender', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  db.protection.grantExalt({ targetJid: MEMBER });

  await handler.processMessage(socket, makeMessage({
    id: 'EXALT-SILENCE',
    chat: GROUP,
    sender: MEMBER,
    text: 'still silenced',
  }));

  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].content.delete.id, 'EXALT-SILENCE');
  assert.equal(db.getUser(MEMBER), null);
});

test('individual silence is group-scoped and does not apply to private chats', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });

  await handler.processMessage(socket, makeMessage({
    id: 'OTHER-GROUP',
    chat: '120363000000000001@g.us',
    sender: MEMBER,
    text: 'other group',
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'PRIVATE-CHAT',
    chat: MEMBER,
    text: 'private message',
  }));

  assert.equal(socket.sent.length, 0);
  assert.ok(db.getUser(MEMBER));
});

test('individual silence matches a phone sender to a stored LID', async (t) => {
  const groupMeta = {
    subject: 'Identity Domain',
    participants: [
      { id: '123@lid', phoneNumber: MEMBER },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: 'admin' },
    ],
  };
  const { db, socket, handler } = createHarness(t, { groupMeta });
  db.individualSilences.set(GROUP, '123@lid', { moderatorJid: ADMIN });

  await handler.processMessage(socket, makeMessage({
    id: 'LID-SILENCED',
    chat: GROUP,
    sender: MEMBER,
    text: 'phone identity message',
  }));

  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].content.delete.id, 'LID-SILENCED');
});

test('expired individual silence does not delete messages', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.individualSilences.set(GROUP, MEMBER, {
    expiresAt: Math.floor(Date.now() / 1000) - 1,
    moderatorJid: ADMIN,
  });

  await handler.processMessage(socket, makeMessage({
    id: 'EXPIRED-SILENCE',
    chat: GROUP,
    sender: MEMBER,
    text: 'message after expiry',
  }));

  assert.equal(socket.sent.length, 0);
  assert.ok(db.getUser(MEMBER));
});

test('replayed append messages predating individual silence are not deleted', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  const replay = makeMessage({
    id: 'OLD-APPEND',
    chat: GROUP,
    sender: MEMBER,
    text: 'message sent before silence',
  });
  replay.messageTimestamp = Math.floor(Date.now() / 1000) - 30;

  await handler.handleUpsert(socket, { messages: [replay], type: 'append' });

  assert.equal(socket.sent.length, 0);
  assert.ok(db.getUser(MEMBER));
});

test('active silence applies to privileged senders before filter exemptions', async (t) => {
  const { db, socket, handler } = createHarness(t);
  db.individualSilences.set(GROUP, ADMIN, { moderatorJid: OWNER });

  await handler.processMessage(socket, makeMessage({
    id: 'ADMIN-SILENCED',
    chat: GROUP,
    sender: ADMIN,
    text: '!echo hello',
  }));

  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].content.delete.id, 'ADMIN-SILENCED');
});

test('incoming group messages are indexed with original keys and sender aliases', async (t) => {
  const groupMeta = {
    subject: 'Identity Domain',
    participants: [
      { id: '123@lid', phoneNumber: MEMBER },
      { id: ADMIN, admin: 'superadmin' },
      { id: BOT, admin: 'admin' },
    ],
  };
  const { db, socket, handler } = createHarness(t, { groupMeta });
  const message = makeMessage({
    id: 'INDEXED-MESSAGE',
    chat: GROUP,
    sender: MEMBER,
    text: 'ordinary indexed message',
  });
  message.messageTimestamp = 1_700_000_000;
  message.key.participantAlt = '123:4@lid';

  await handler.processMessage(socket, message);

  const rows = db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: ['123@lid', MEMBER],
    startSeconds: 1_699_999_999,
    endSeconds: 1_700_000_001,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message_id, 'INDEXED-MESSAGE');
  assert.equal(rows[0].remote_jid, GROUP);
  assert.equal(rows[0].participant_jid, MEMBER);
  assert.equal(rows[0].key_usable, 1);
  assert.equal(rows[0].from_me, 0);
  assert.deepEqual(JSON.parse(rows[0].sender_identities).sort(), ['123@lid', MEMBER].sort());
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM message_history').get().count, 1);
});

test('private, broadcast, newsletter, bot and revoke messages are excluded from history', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });

  await handler.processMessage(socket, makeMessage({
    id: 'PRIVATE',
    chat: MEMBER,
    sender: MEMBER,
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'BROADCAST',
    chat: '120363000000000000@broadcast',
    sender: MEMBER,
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'NEWSLETTER',
    chat: '120363000000000000@newsletter',
    sender: MEMBER,
  }));
  await handler.processMessage(socket, makeMessage({
    id: 'BOT-MESSAGE',
    chat: GROUP,
    sender: BOT,
    fromMe: true,
  }));
  const revoke = makeMessage({
    id: 'REVOKE-WRAPPER',
    chat: GROUP,
    sender: MEMBER,
  });
  revoke.message = {
    ephemeralMessage: {
      message: {
        protocolMessage: {
          type: 0,
          key: { id: 'REVOKED-MESSAGE', remoteJid: GROUP, participant: MEMBER },
        },
      },
    },
  };
  await handler.processMessage(socket, revoke);

  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM message_history').get().count, 0);
});

test('status broadcasts and duplicate upserts do not duplicate history records', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });

  await handler.handleUpsert(socket, {
    type: 'notify',
    messages: [{
      key: { id: 'STATUS-ID', remoteJid: 'status@broadcast', participant: MEMBER, fromMe: false },
      message: { conversation: 'status text' },
    }],
  });

  const message = makeMessage({
    id: 'DUPLICATE-ID',
    chat: GROUP,
    sender: MEMBER,
  });
  message.messageTimestamp = 1_700_000_000;
  await handler.handleUpsert(socket, { type: 'notify', messages: [message] });
  await handler.handleUpsert(socket, { type: 'notify', messages: [message] });

  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM message_history WHERE message_id = ?',
  ).get('DUPLICATE-ID').count, 1);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM message_history').get().count, 1);
});

test('replay policy remains unchanged and old append history is not newly indexed', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  const replay = makeMessage({
    id: 'OLD-APPEND',
    chat: GROUP,
    sender: MEMBER,
  });
  replay.messageTimestamp = 1_000;

  await handler.handleUpsert(socket, { type: 'append', messages: [replay] });

  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM message_history').get().count, 0);
});

test('silence-removed messages are indexed before deletion', async (t) => {
  const { db, socket, handler } = createHarness(t, { groupMeta: makeGroupMeta(true) });
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  const message = makeMessage({
    id: 'SILENCE-HISTORY',
    chat: GROUP,
    sender: MEMBER,
    text: 'removed but retained in history',
  });
  message.messageTimestamp = 1_700_000_000;

  await handler.processMessage(socket, message);

  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM message_history WHERE message_id = ?',
  ).get('SILENCE-HISTORY').count, 1);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].content.delete.id, 'SILENCE-HISTORY');
});

test('history indexing failures log warnings and do not crash message processing', async (t) => {
  let executed = 0;
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const warnings = [];
  const { db, socket, handler } = createHarness(t, {
    commands: [command],
    groupMeta: makeGroupMeta(true),
  });
  handler.logger = { ...handler.logger, warn: (message) => warnings.push(message) };
  db.messageHistory.index = () => {
    throw new Error('history unavailable');
  };
  const message = makeMessage({
    id: 'INDEX-FAILURE',
    chat: GROUP,
    sender: MEMBER,
    text: '!echo hello',
  });
  message.messageTimestamp = 1_700_000_000;

  await handler.processMessage(socket, message);

  assert.equal(executed, 1);
  assert.ok(warnings.some((message) => /history unavailable/.test(message)));
});

test('individual silence logs deletion failures and does not execute the command', async (t) => {
  let executed = 0;
  const warnings = [];
  const command = makeCommand({
    async execute() {
      executed += 1;
    },
  });
  const { db, socket, handler } = createHarness(t, { commands: [command] });
  db.individualSilences.set(GROUP, MEMBER, { moderatorJid: ADMIN });
  handler.logger = {
    warn: (message) => warnings.push(message),
  };
  socket.sendMessage = async () => {
    throw new Error('not authorized to delete');
  };

  await handler.processMessage(socket, makeMessage({
    id: 'DELETE-FAILURE',
    chat: GROUP,
    sender: MEMBER,
    text: '!echo hello',
  }));

  assert.equal(executed, 0);
  assert.ok(warnings.some((message) => /not authorized to delete/.test(message)));
});


test('silence and unsilence commands resolve mention and reply targets through the handler', async (t) => {
  const { db, socket, handler } = createHarness(t, {
    commands: [silenceCommand, unsilenceCommand],
    groupMeta: makeGroupMeta(true),
  });
  const mentioned = makeMessage({
    id: 'SILENCE-MENTION',
    chat: GROUP,
    sender: ADMIN,
    text: '',
  });
  mentioned.message = {
    extendedTextMessage: {
      text: '!silence @111 30s',
      contextInfo: { mentionedJid: [MEMBER] },
    },
  };
  await handler.processMessage(socket, mentioned);
  const firstRecord = db.individualSilences.getActive(GROUP, [MEMBER]);
  assert.ok(firstRecord);
  assert.ok(firstRecord.expires_at);

  const replied = makeMessage({
    id: 'SILENCE-REPLY',
    chat: GROUP,
    sender: ADMIN,
    text: '',
  });
  replied.message = {
    extendedTextMessage: {
      text: '!silence 2m',
      contextInfo: {
        participant: MEMBER,
        stanzaId: 'QUOTED-MEMBER-MESSAGE',
        remoteJid: GROUP,
        quotedMessage: { conversation: 'earlier message' },
      },
    },
  };
  await handler.processMessage(socket, replied);
  const updatedRecord = db.individualSilences.getActive(GROUP, [MEMBER]);
  assert.ok(updatedRecord.expires_at - updatedRecord.created_at >= 2 * 60 - 1);
  assert.ok(updatedRecord.expires_at - updatedRecord.created_at <= 2 * 60);

  const unsilenceReply = makeMessage({
    id: 'UNSILENCE-REPLY',
    chat: GROUP,
    sender: ADMIN,
    text: '',
  });
  unsilenceReply.message = {
    extendedTextMessage: {
      text: '!unsilence',
      contextInfo: {
        participant: MEMBER,
        stanzaId: 'QUOTED-MEMBER-MESSAGE',
        remoteJid: GROUP,
        quotedMessage: { conversation: 'earlier message' },
      },
    },
  };
  await handler.processMessage(socket, unsilenceReply);
  assert.equal(db.individualSilences.getActive(GROUP, [MEMBER]), null);
});

test('MALICE classifies malformed silence arguments as usage', async (t) => {
  const { db, socket, handler } = createHarness(t, {
    commands: [silenceCommand, unsilenceCommand],
    groupMeta: makeGroupMeta(true),
  });
  db.setSetting(MALICE_SETTING_KEY, true);

  const invalidDuration = makeMessage({
    id: 'MALICE-SILENCE-BAD-DURATION',
    chat: GROUP,
    sender: ADMIN,
    text: '',
  });
  invalidDuration.message = {
    extendedTextMessage: {
      text: '!silence @111 tomorrow',
      contextInfo: { mentionedJid: [MEMBER] },
    },
  };
  await handler.processMessage(socket, invalidDuration);

  const missingTarget = makeMessage({
    id: 'MALICE-UNSILENCE-MISSING-TARGET',
    chat: GROUP,
    sender: ADMIN,
    text: '!unsilence',
  });
  await handler.processMessage(socket, missingTarget);

  const reactions = socket.sent.filter(({ content }) => content.react);
  assert.deepEqual(reactions.map(({ content }) => content.react.text), ['⚠️', '⚠️']);
  const ownerPayloads = socket.sent.filter(({ jid }) => jid === OWNER);
  assert.equal(ownerPayloads.filter(({ content }) => /OUTCOME: USAGE/.test(content.text)).length, 2);
  assert.ok(ownerPayloads.some(({ content }) => /Duration must be/.test(content.text)));
  assert.ok(ownerPayloads.some(({ content }) => /Mention the target|reply to their message/.test(content.text)));
});