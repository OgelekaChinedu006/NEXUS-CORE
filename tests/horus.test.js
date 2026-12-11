import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { NexusDatabase } from '../lib/database.js';
import { CommandError } from '../lib/helpers.js';
import { createHandler } from '../handler/handler.js';
import {
  HORUS_ERASE_SETTING,
  HORUS_VANISH_SETTING,
  createHorusMonitor,
  extractRevokeFromMessage,
  extractRevokeFromUpdate,
  readHorusState,
  renderHorusMenu,
  renderHorusStatus,
  setHorusJoint,
  setHorusWatch,
} from '../lib/horus.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const logger = createLogger({ level: 'silent' });
const OWNER = 'owner@s.whatsapp.net';
const MEMBER = '111@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const BOT = '999@s.whatsapp.net';
const IMAGE = Buffer.from('horus-image');
const VIDEO = Buffer.from('horus-video');
const STATIC_STICKER = Buffer.from('static-webp');
const ANIMATED_STICKER = Buffer.from('animated-webp');

let registryPromise;
function registry() {
  registryPromise ??= loadCommands(path.join(ROOT, 'commands'), logger);
  return registryPromise;
}

function config(overrides = {}) {
  return {
    prefix: '!',
    ownerJid: OWNER,
    ownerDisplay: 'The Sovereign',
    botName: 'TEST CORE',
    locale: 'en-GB',
    timezone: 'UTC',
    ...overrides,
  };
}

function context(overrides = {}) {
  const replies = [];
  const db = overrides.db || new NexusDatabase(':memory:');
  const ctx = {
    prefix: '!',
    args: [],
    argsText: '',
    senderJid: OWNER,
    isOwner: true,
    chatJid: GROUP,
    config: config(),
    db,
    logger,
    reply: async (text) => {
      replies.push(text);
      return { ok: true };
    },
    ...overrides,
    db,
  };
  return { ctx, replies, db };
}

function viewOnceImage(overrides = {}) {
  return {
    viewOnceMessage: {
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          caption: 'hidden still',
          ...overrides,
        },
      },
    },
  };
}

function viewOnceVideo() {
  return {
    ephemeralMessage: {
      message: {
        viewOnceMessageV2: {
          message: {
            videoMessage: { mimetype: 'video/mp4', caption: 'hidden motion' },
          },
        },
      },
    },
  };
}

function makeSocket() {
  const sent = [];
  const listeners = new Map();
  return {
    user: { id: BOT },
    sent,
    ev: {
      on(event, fn) {
        listeners.set(event, fn);
      },
      off(event) {
        listeners.delete(event);
      },
    },
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `sent-${sent.length}` } };
    },
    async groupMetadata() {
      return {
        subject: 'Test Domain',
        participants: [
          { id: MEMBER },
          { id: OWNER, admin: 'superadmin' },
          { id: BOT, admin: 'admin' },
        ],
      };
    },
    async groupParticipantsUpdate() {
      return [];
    },
    listeners,
  };
}

function fillHorusCapacity(monitor) {
  const releases = [];
  for (let index = 0; index < 100; index += 1) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    releases.push(release);
    monitor.track(() => gate);
  }
  for (let index = 0; index < 100; index += 1) {
    monitor.track(() => Promise.resolve());
  }
  return releases;
}

function makeHandler(t, { accessMode = 'awaken', ownerJid = OWNER } = {}) {
  const db = new NexusDatabase(':memory:');
  if (accessMode) db.setSetting('access_mode', accessMode);
  const socket = makeSocket();
  const handler = createHandler({
    config: {
      prefix: '!',
      ownerJid,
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
      welcome: { defaultText: '{user} entered {group}.', defaultGoodbyeText: '{user} left {group}.' },
    },
    db,
    logger,
    registry: {
      get: () => null,
      size: 0,
      all: () => [],
      categories: () => [],
    },
    connection: { state: 'open' },
    services: {},
  });
  handler.horus.downloadMedia = async () => IMAGE;
  handler.attach(socket);
  t.after(() => {
    handler.shutdown();
    db.close();
  });
  return { db, socket, handler };
}

test('horus is registered once under Sovereign without aliases', async () => {
  const loaded = await registry();
  const command = loaded.get('horus');
  assert.ok(command);
  assert.equal(command.category, 'sovereign');
  assert.deepEqual(command.permissions, ['owner']);
  assert.deepEqual(command.aliases, []);
  assert.equal(loaded.all().filter((entry) => entry.name === 'horus').length, 1);
  assert.notEqual(loaded.get('vv'), command);
  assert.notEqual(loaded.get('vv2'), command);
});

test('menu and status reflect persisted settings and stay ACTIVE while watches are off', async (t) => {
  const loaded = await registry();
  const { ctx, replies, db } = context();
  t.after(() => db.close());

  await loaded.get('horus').execute(ctx);
  assert.match(replies[0], /System Status: ACTIVE/);
  assert.match(replies[0], /Category: Sovereign/);
  assert.match(replies[0], /VANISHING WATCH/);
  assert.match(replies[0], /Status: OFF/);
  assert.match(replies[0], /ERASURE WATCH/);
  assert.match(replies[0], /Destination: Owner DM/);
  assert.match(replies[0], /!horus vanish on/);
  assert.match(replies[0], /!horus status/);
  assert.doesNotMatch(replies[0], /Status: ON/);

  ctx.args = ['status'];
  await loaded.get('horus').execute(ctx);
  assert.match(replies[1], /Vanishing Watch: OFF/);
  assert.match(replies[1], /Erasure Watch: OFF/);
  assert.match(replies[1], /Joint: OFF/);
});

test('individual vanish and erase controls update only their own persisted setting', async (t) => {
  const loaded = await registry();
  const { ctx, replies, db } = context();
  t.after(() => db.close());
  db.setSetting('prefix', '#');

  ctx.args = ['vanish', 'on'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), false);
  assert.match(replies.at(-1), /Vanishing Watch: ON/);
  assert.match(replies.at(-1), /Status: ON/);
  assert.match(replies.at(-1), /Status: OFF/);

  ctx.args = ['erase', 'on'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), true);

  ctx.args = ['erase', 'off'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), false);
  assert.equal(db.getSetting('prefix'), '#');

  ctx.args = ['status'];
  await loaded.get('horus').execute(ctx);
  assert.match(replies.at(-1), /Vanishing Watch: ON/);
  assert.match(replies.at(-1), /Erasure Watch: OFF/);
  assert.match(replies.at(-1), /Joint: PARTIAL/);
});

test('joint on and off update both settings atomically and remain independent afterwards', async (t) => {
  const loaded = await registry();
  const { ctx, db } = context();
  t.after(() => db.close());

  ctx.args = ['joint', 'on'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), true);

  ctx.args = ['erase', 'off'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), false);

  ctx.args = ['joint', 'off'];
  await loaded.get('horus').execute(ctx);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), false);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), false);
});

test('unknown horus syntax is rejected without changing settings', async (t) => {
  const loaded = await registry();
  const { ctx, db } = context();
  t.after(() => db.close());
  await assert.rejects(() => {
    ctx.args = ['vanish'];
    return loaded.get('horus').execute(ctx);
  }, CommandError);
  await assert.rejects(() => {
    ctx.args = ['nope'];
    return loaded.get('horus').execute(ctx);
  }, CommandError);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), false);
  assert.equal(db.getSettingBool(HORUS_ERASE_SETTING, false), false);
});

test('settings default off, persist across monitor reconstruction, and malformed values fail closed', (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const cfg = config();
  const first = createHorusMonitor({ db, config: cfg, logger });
  assert.equal(first.state().vanishStored, false);
  assert.equal(first.state().eraseStored, false);

  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const restarted = createHorusMonitor({ db, config: cfg, logger });
  assert.equal(restarted.state().vanishStored, true);
  assert.equal(restarted.state().eraseStored, true);
  assert.equal(restarted.state().joint, true);

  db.setSetting(HORUS_VANISH_SETTING, 'maybe');
  db.deleteSetting(HORUS_ERASE_SETTING);
  const closed = readHorusState(db, cfg);
  assert.equal(closed.vanishStored, false);
  assert.equal(closed.eraseStored, false);
});

test('missing owner configuration is not reported as a working monitor', () => {
  const db = {
    getSettingBool(key) {
      return key === HORUS_VANISH_SETTING || key === HORUS_ERASE_SETTING;
    },
  };
  const state = readHorusState(db, { ownerJid: null });
  assert.equal(state.vanishStored, true);
  assert.equal(state.vanishEffective, false);
  assert.equal(state.eraseEffective, false);
  assert.equal(state.ownerConfigured, false);
  const menu = renderHorusMenu(state);
  assert.match(menu, /System Status: ACTIVE/);
  assert.match(menu, /Status: OFF/);
  assert.match(menu, /Destination: unconfigured/);
  assert.doesNotMatch(menu, /Status: ON/);
  const status = renderHorusStatus(state);
  assert.match(status, /owner JID missing/);
  assert.match(status, /Destination: unconfigured/);
});

test('Horus pending operations are bounded, release on completion and wait with a timeout', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const warnings = [];
  const monitor = createHorusMonitor({
    db,
    config: { ownerJid: OWNER },
    logger: { warn: (message) => warnings.push(message) },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  monitor.track(gate);
  assert.equal(monitor.pending.size, 1);
  const waited = monitor.waitForIdle(5);
  assert.equal(await waited, false);
  release();
  await monitor.waitForIdle(100);
  assert.equal(monitor.pending.size, 0);

  let started = 0;
  for (let index = 0; index < 201; index += 1) {
    monitor.track(() => {
      started += 1;
      return Promise.resolve(index);
    });
  }
  assert.equal(monitor.pendingQueue.length, 100);
  await monitor.waitForIdle(100);
  assert.equal(monitor.pending.size, 0);
  assert.equal(started, 200);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /capacity exhausted/);

  await monitor.track(() => Promise.reject(new Error('watch failure')));
  assert.equal(monitor.pending.size, 0);
  assert.match(warnings[1], /Horus watch failed/);
});

test('Horus waitForIdle includes work admitted while it is waiting', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const monitor = createHorusMonitor({ db, config: config(), logger });
  let releaseFirst;
  let releaseSecond;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const second = new Promise((resolve) => { releaseSecond = resolve; });

  const firstWork = monitor.track(first);
  let waitResolved = false;
  const waiting = monitor.waitForIdle(1000).then((result) => {
    waitResolved = true;
    return result;
  });
  const secondWork = monitor.track(second);
  releaseFirst();
  await firstWork;
  assert.equal(waitResolved, false);
  assert.equal(monitor.pending.has(secondWork), true);
  releaseSecond();
  assert.equal(await waiting, true);
  assert.equal(waitResolved, true);
  assert.equal(monitor.pending.size, 0);
});

test('Horus seen maps enforce independent bounds and expire entries', (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const monitor = createHorusMonitor({ db, config: config(), logger });

  for (let index = 0; index < 5000; index += 1) {
    monitor.markSeen(monitor.vanishSeen, `vanish-${index}`);
    monitor.markSeen(monitor.eraseSeen, `erase-${index}`);
  }
  assert.equal(monitor.vanishSeen.size, 5000);
  assert.equal(monitor.eraseSeen.size, 5000);

  monitor.markSeen(monitor.vanishSeen, 'vanish-new');
  monitor.markSeen(monitor.eraseSeen, 'erase-new');
  assert.equal(monitor.vanishSeen.size, 5000);
  assert.equal(monitor.eraseSeen.size, 5000);
  assert.equal(monitor.vanishSeen.has('vanish-0'), false);
  assert.equal(monitor.eraseSeen.has('erase-0'), false);
  assert.equal(monitor.hasSeen(monitor.vanishSeen, 'vanish-new'), true);
  assert.equal(monitor.hasSeen(monitor.eraseSeen, 'erase-new'), true);

  monitor.vanishSeen.set('expired', Date.now() - 1);
  monitor.eraseSeen.set('expired', Date.now() - 1);
  assert.equal(monitor.hasSeen(monitor.vanishSeen, 'expired'), false);
  assert.equal(monitor.hasSeen(monitor.eraseSeen, 'expired'), false);
  assert.equal(monitor.vanishSeen.size, 5000);
  assert.equal(monitor.eraseSeen.size, 5000);
});

test('Vanishing Watch retries after media download and owner notification failures', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  const sent = [];
  const warnings = [];
  let downloadAttempt = 0;
  let ownerAttempts = 0;
  const socket = {
    async sendMessage(jid, content) {
      ownerAttempts += 1;
      if (ownerAttempts === 1) throw new Error('owner unavailable');
      sent.push({ jid, content });
      return { key: { id: `sent-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: { warn: (message) => warnings.push(message) },
    downloadMedia: async () => {
      downloadAttempt += 1;
      if (downloadAttempt === 1) throw new Error('expired media');
      return IMAGE;
    },
  });
  const msg = {
    key: { id: 'RETRY1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    messageTimestamp: 1_700_000_000,
    message: viewOnceImage(),
  };

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle(100);
  assert.equal(downloadAttempt, 1);
  assert.equal(sent.length, 0);
  assert.equal(monitor.vanishSeen.has('120363000000000000@g.us:RETRY1'), false);

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle(100);
  assert.equal(downloadAttempt, 2);
  assert.equal(sent.length, 0);
  assert.equal(ownerAttempts, 1);
  assert.match(warnings.join('\n'), /Vanishing Watch primary media delivery failed: owner unavailable/);

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle(100);
  assert.equal(sent.length, 1);
  assert.equal(ownerAttempts, 2);

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle(100);
  assert.equal(sent.length, 1);
  assert.equal(downloadAttempt, 3);
});

test('Horus owner-delivery logging failures stay isolated and the operation remains retryable', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  let sendAttempts = 0;
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: { warn() { throw new Error('logger failure'); } },
    downloadMedia: async () => IMAGE,
  });
  const socket = {
    async sendMessage() {
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error('temporary owner failure');
      return { key: { id: 'recovered' } };
    },
  };
  const msg = {
    key: { id: 'LOG-FAILURE', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: viewOnceImage(),
  };

  const failed = monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER });
  assert.equal(await failed, false);
  assert.equal(monitor.pending.size, 0);
  assert.equal(monitor.workByKey.size, 0);
  await assert.doesNotReject(() => monitor.observeUpsert(
    socket,
    msg,
    { chatJid: GROUP, senderJid: MEMBER },
  ));
  await monitor.waitForIdle(100);
  assert.equal(sendAttempts, 2);
  assert.equal(monitor.vanishSeen.has(`${GROUP}:LOG-FAILURE`), true);
});

test('Erasure Watch retains cached media across transient failures and retries successfully', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  const warnings = [];
  const infos = [];
  let downloadAttempts = 0;
  let ownerAttempts = 0;
  let mediaAttempts = 0;
  let textAttempts = 0;
  const socket = {
    async sendMessage(jid, content) {
      ownerAttempts += 1;
      if (content.video) {
        mediaAttempts += 1;
        if (mediaAttempts === 1) throw new Error('temporary media delivery failure');
      } else {
        textAttempts += 1;
        if (textAttempts === 1) throw new Error('temporary text delivery failure');
      }
      sent.push({ jid, content });
      return { key: { id: `sent-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: {
      warn: (message) => warnings.push(message),
      info: (message) => infos.push(message),
    },
    downloadMedia: async () => {
      downloadAttempts += 1;
      if (downloadAttempts === 1) throw new Error('temporary download failure');
      return VIDEO;
    },
  });
  const original = {
    key: { id: 'ERASURE-RETRY', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { videoMessage: { mimetype: 'video/mp4', caption: 'retry clip' } },
  };

  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [
    { key: original.key, update: { messageStubType: 1 } },
  ]);
  assert.equal(downloadAttempts, 1);
  assert.equal(sent.length, 0);
  assert.equal(monitor.cache.has('120363000000000000@g.us:ERASURE-RETRY'), true);
  assert.equal(monitor.eraseSeen.has('120363000000000000@g.us:ERASURE-RETRY'), false);

  await monitor.handleUpdates(socket, [
    { key: original.key, update: { messageStubType: 1 } },
  ]);
  assert.equal(downloadAttempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(ownerAttempts, 3);
  assert.match(warnings.join('\n'), /Erasure Watch primary media delivery failed: temporary media delivery failure/);
  assert.match(infos.join('\n'), /Erasure Watch text fallback delivered/);
  assert.equal(monitor.cache.has('120363000000000000@g.us:ERASURE-RETRY'), false);
  assert.equal(monitor.eraseSeen.has('120363000000000000@g.us:ERASURE-RETRY'), true);

  await monitor.handleUpdates(socket, [
    { key: original.key, update: { messageStubType: 1 } },
  ]);
  assert.equal(downloadAttempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(monitor.cache.has('120363000000000000@g.us:ERASURE-RETRY'), false);
});

test('Erasure Watch logs generic text recovery after primary media delivery fails', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  const warnings = [];
  const infos = [];
  let mediaAttempts = 0;
  const socket = {
    async sendMessage(jid, content) {
      if (content.image) {
        mediaAttempts += 1;
        throw new Error('primary media unavailable');
      }
      sent.push({ jid, content });
      return { key: { id: `generic-fallback-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: {
      warn: (message) => warnings.push(message),
      info: (message) => {
        infos.push(message);
        throw new Error('info logger failure');
      },
    },
    downloadMedia: async () => IMAGE,
  });
  const original = {
    key: { id: 'GENERIC-FALLBACK', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg' } },
  };
  const update = { key: original.key, update: { messageStubType: 1 } };
  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER });

  assert.deepEqual(await monitor.handleUpdates(socket, [update]), [true]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.match(sent[0].content.text, /The original message could not be recovered/);
  assert.equal(mediaAttempts, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Erasure Watch primary media delivery failed: primary media unavailable/);
  assert.equal(infos.length, 1);
  assert.match(
    infos[0],
    /Erasure Watch generic recovery text fallback delivered after the primary media recovery\/delivery path failed or was unavailable/,
  );
  assert.equal(monitor.eraseSeen.has(`${GROUP}:GENERIC-FALLBACK`), true);
  assert.equal(monitor.cache.has(`${GROUP}:GENERIC-FALLBACK`), false);

  await monitor.handleUpdates(socket, [update]);
  assert.equal(sent.length, 1);
  assert.equal(mediaAttempts, 1);
  assert.equal(warnings.length, 1);
  assert.equal(infos.length, 1);
});

test('failed generic recovery fallback logs safely and remains retryable', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  const warnings = [];
  const infos = [];
  let fallbackAttempts = 0;
  const socket = {
    async sendMessage(jid, content) {
      if (content.image) throw new Error('primary media unavailable');
      fallbackAttempts += 1;
      if (fallbackAttempts === 1) throw new Error('temporary fallback failure');
      sent.push({ jid, content });
      return { key: { id: `generic-retry-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: {
      warn: (message) => {
        warnings.push(message);
        if (message.includes('Erasure Watch recovery fallback delivery failed')) {
          throw new Error('warning logger failure');
        }
      },
      info: (message) => infos.push(message),
    },
    downloadMedia: async () => IMAGE,
  });
  const original = {
    key: { id: 'GENERIC-RETRY', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg' } },
  };
  const update = { key: original.key, update: { messageStubType: 1 } };
  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER });

  let firstResult;
  await assert.doesNotReject(async () => {
    firstResult = await monitor.handleUpdates(socket, [update]);
  });
  assert.deepEqual(firstResult, [false]);
  assert.equal(sent.length, 0);
  assert.equal(monitor.eraseSeen.has(`${GROUP}:GENERIC-RETRY`), false);
  assert.equal(monitor.cache.has(`${GROUP}:GENERIC-RETRY`), true);
  assert.match(warnings.join('\n'), /Erasure Watch primary media delivery failed: primary media unavailable/);
  assert.match(warnings.join('\n'), /Erasure Watch recovery fallback delivery failed: temporary fallback failure/);

  assert.deepEqual(await monitor.handleUpdates(socket, [update]), [true]);
  assert.equal(fallbackAttempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.match(sent[0].content.text, /The original message could not be recovered/);
  assert.equal(monitor.eraseSeen.has(`${GROUP}:GENERIC-RETRY`), true);
  assert.equal(monitor.cache.has(`${GROUP}:GENERIC-RETRY`), false);
  assert.equal(infos.length, 1);
});

test('Horus saturation can be retried after capacity drains', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const monitor = createHorusMonitor({ db, config: config(), logger });
  const releases = [];
  for (let index = 0; index < 100; index += 1) {
    monitor.track(() => new Promise((resolve) => releases.push(resolve)));
  }
  for (let index = 0; index < 100; index += 1) {
    monitor.track(() => Promise.resolve());
  }
  assert.equal(await monitor.track(() => Promise.resolve(true), { key: 'saturated-retry' }), false);
  assert.equal(monitor.workByKey.has('saturated-retry'), false);

  for (const release of releases) release();
  await monitor.waitForIdle(1000);
  let retryRan = false;
  assert.equal(await monitor.track(() => {
    retryRan = true;
    return true;
  }, { key: 'saturated-retry' }), true);
  assert.equal(retryRan, true);
});

test('observer saturation is explicit, logged, and retryable after capacity drains', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  const warnings = [];
  const sent = [];
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: { warn: (message) => warnings.push(message) },
    downloadMedia: async () => IMAGE,
  });
  const releases = fillHorusCapacity(monitor);
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: 'observer-retry' } };
    },
  };
  const msg = {
    key: { id: 'OBSERVER-SATURATED', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: viewOnceImage(),
  };

  assert.equal(monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER }), false);
  assert.equal(monitor.workByKey.has(`vanish:${GROUP}:OBSERVER-SATURATED`), false);
  assert.match(warnings.join('\n'), new RegExp(`vanish ${GROUP}:OBSERVER-SATURATED`));
  assert.equal(monitor.activeOperations, 100);
  assert.equal(monitor.pendingQueue.length, 100);

  for (const release of releases) release();
  assert.equal(await monitor.waitForIdle(1000), true);
  assert.equal(await monitor.observeUpsert(
    socket,
    msg,
    { chatJid: GROUP, senderJid: MEMBER },
  ), true);
  assert.equal(sent.length, 1);
  assert.equal(monitor.vanishSeen.has(`${GROUP}:OBSERVER-SATURATED`), true);
});

test('update-handler saturation returns false and can be retried after capacity drains', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const warnings = [];
  const sent = [];
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger: { warn: (message) => warnings.push(message) },
  });
  const releases = fillHorusCapacity(monitor);
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `update-${sent.length}` } };
    },
  };
  const update = {
    key: { id: 'UPDATE-SATURATED', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    update: { messageStubType: 1 },
  };

  assert.equal(await monitor.handleUpdates(socket, [update]), false);
  assert.equal(monitor.workByKey.has(`erase:${GROUP}:UPDATE-SATURATED`), false);
  assert.match(warnings.join('\n'), new RegExp(`erase ${GROUP}:UPDATE-SATURATED`));
  assert.equal(monitor.activeOperations, 100);
  assert.equal(monitor.pendingQueue.length, 100);

  for (const release of releases) release();
  assert.equal(await monitor.waitForIdle(1000), true);
  assert.deepEqual(await monitor.handleUpdates(socket, [update]), [true]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].content.text, /Original content was not cached/);
});

test('Horus queue is bounded, deduplicates queued events, preserves order, and rejects overflow', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const warnings = [];
  const monitor = createHorusMonitor({
    db,
    config: { ownerJid: OWNER },
    logger: { warn: (message) => warnings.push(message) },
  });
  const releases = [];
  const started = [];
  for (let index = 0; index < 100; index += 1) {
    monitor.track(() => {
      started.push(index);
      return new Promise((resolve) => releases.push(resolve));
    }, { key: `active:${index}` });
  }
  const queued = [];
  for (let index = 100; index < 200; index += 1) {
    queued.push(monitor.track(() => {
      started.push(index);
    }, { key: `event:${index}` }));
  }
  assert.equal(monitor.activeOperations, 100);
  assert.equal(monitor.pendingQueue.length, 100);
  const duplicate = monitor.track(() => assert.fail('duplicate work must not start'), { key: 'event:100' });
  assert.equal(duplicate, queued[0]);
  assert.equal(await monitor.track(() => assert.fail('overflow work must not start')), false);
  assert.equal(monitor.capacityRejectedCount, 1);
  assert.deepEqual(started, Array.from({ length: 100 }, (_, index) => index));

  for (const release of releases) release();
  assert.equal(await monitor.waitForIdle(1000), true);
  assert.deepEqual(started, Array.from({ length: 200 }, (_, index) => index));
  assert.equal(monitor.pending.size, 0);
  assert.equal(monitor.workByKey.size, 0);
  assert.equal(warnings.length, 1);
});

test('Horus shutdown cancels queued work and rejects new operations', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const monitor = createHorusMonitor({ db, config: { ownerJid: OWNER }, logger });
  const releases = [];
  let queuedStarted = 0;
  for (let index = 0; index < 100; index += 1) {
    monitor.track(() => new Promise((resolve) => releases.push(resolve)));
  }
  const queued = monitor.track(() => { queuedStarted += 1; });
  const shuttingDown = monitor.shutdown(1000);
  assert.equal(await queued, false);
  assert.equal(await monitor.track(() => { queuedStarted += 1; }), false);
  for (const release of releases) release();
  assert.equal(await shuttingDown, true);
  assert.equal(queuedStarted, 0);
  assert.equal(monitor.pending.size, 0);
  assert.equal(monitor.pendingQueue.length, 0);
});

test('Vanishing Watch forwards supported media to the owner DM only when enabled', async () => {
  const db = new NexusDatabase(':memory:');
  const sent = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `n-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger,
    downloadMedia: async () => IMAGE,
  });

  const msg = {
    key: { id: 'VO1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    messageTimestamp: 1_700_000_000,
    message: viewOnceImage(),
  };

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle();
  assert.equal(sent.length, 0);

  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.equal(sent[0].content.image, IMAGE);
  assert.match(sent[0].content.caption, /Vanishing Watch: image/);
  assert.match(sent[0].content.caption, new RegExp(`Origin: ${GROUP}`));
  assert.match(sent[0].content.caption, new RegExp(`Sender: ${MEMBER}`));

  monitor.observeUpsert(socket, msg, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle();
  assert.equal(sent.length, 1);

  setHorusWatch(db, HORUS_VANISH_SETTING, false);
  monitor.observeUpsert(
    socket,
    { ...msg, key: { ...msg.key, id: 'VO2' }, message: viewOnceVideo() },
    { chatJid: GROUP, senderJid: MEMBER, fromMe: false },
  );
  await monitor.waitForIdle();
  assert.equal(sent.length, 1);
});

test('Vanishing Watch ignores bot outgoing messages and download failures without crashing', async () => {
  const db = new NexusDatabase(':memory:');
  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  const sent = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: 'x' } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger,
    downloadMedia: async () => {
      throw new Error('expired');
    },
  });

  monitor.observeUpsert(
    socket,
    {
      key: { id: 'BOT1', remoteJid: GROUP, fromMe: true },
      message: viewOnceImage(),
    },
    { chatJid: GROUP, senderJid: BOT, fromMe: true },
  );
  await monitor.waitForIdle();
  assert.equal(sent.length, 0);

  monitor.observeUpsert(
    socket,
    {
      key: { id: 'BAD1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
      message: viewOnceImage(),
    },
    { chatJid: GROUP, senderJid: MEMBER, fromMe: false },
  );
  await monitor.waitForIdle();
  assert.equal(sent.length, 0);

  monitor.observeUpsert(
    socket,
    {
      key: { id: 'PLAIN', remoteJid: GROUP, participant: MEMBER, fromMe: false },
      message: { conversation: 'hello' },
    },
    { chatJid: GROUP, senderJid: MEMBER, fromMe: false },
  );
  await monitor.waitForIdle();
  assert.equal(sent.length, 0);
});

test('Erasure Watch recovers cached text and skips duplicates and missing originals safely', async () => {
  const db = new NexusDatabase(':memory:');
  const sent = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `e-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({ db, config: config(), logger, downloadMedia: async () => VIDEO });
  const original = {
    key: { id: 'TXT1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    messageTimestamp: 1_700_000_100,
    message: { conversation: 'this will vanish' },
  };

  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [
    { key: original.key, update: { message: null, messageStubType: 1 } },
  ]);
  assert.equal(sent.length, 0);

  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [
    { key: original.key, update: { message: null, messageStubType: 1 } },
  ]);
  await monitor.waitForIdle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.match(sent[0].content.text, /Erasure Watch/);
  assert.match(sent[0].content.text, /this will vanish/);
  assert.match(sent[0].content.text, new RegExp(`Origin: ${GROUP}`));
  assert.match(sent[0].content.text, new RegExp(`Sender: ${MEMBER}`));

  await monitor.handleUpdates(socket, [
    { key: original.key, update: { message: null, messageStubType: 1 } },
  ]);
  await monitor.waitForIdle();
  assert.equal(sent.length, 1);

  await monitor.handleUpdates(socket, [
    { key: { id: 'NEVER', remoteJid: GROUP, participant: MEMBER }, update: { messageStubType: 1 } },
  ]);
  await monitor.waitForIdle();
  assert.equal(sent.length, 2);
  assert.match(sent[1].content.text, /Original content was not cached/);
  assert.doesNotMatch(sent[1].content.text, /this will vanish/);
});

test('Erasure Watch recovers cached media and protocolMessage revokes', async () => {
  const db = new NexusDatabase(':memory:');
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `m-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger,
    downloadMedia: async () => VIDEO,
  });
  const original = {
    key: { id: 'VID1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { videoMessage: { mimetype: 'video/mp4', caption: 'clip' } },
  };
  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [
    { key: original.key, update: { messageStubType: 'REVOKE' } },
  ]);
  await monitor.waitForIdle();
  assert.equal(sent[0].jid, OWNER);
  assert.equal(sent[0].content.video, VIDEO);
  assert.match(sent[0].content.caption, /Erasure Watch/);

  const protocol = {
    key: { id: 'DEL2', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: {
      protocolMessage: {
        type: 0,
        key: { id: 'MISSING', remoteJid: GROUP, participant: MEMBER },
      },
    },
  };
  monitor.observeUpsert(socket, protocol, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.waitForIdle();
  assert.ok(sent.some((entry) => /Original content was not cached/.test(entry.content.text || '')));
});

test('Erasure Watch recovers static and animated stickers as sticker payloads', async () => {
  const db = new NexusDatabase(':memory:');
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  const downloads = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `sticker-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger,
    downloadMedia: async (inspected) => {
      downloads.push(inspected);
      return inspected.isAnimated ? ANIMATED_STICKER : STATIC_STICKER;
    },
  });

  for (const [id, isAnimated] of [['ST1', false], ['ST2', true]]) {
    const original = {
      key: { id, remoteJid: GROUP, participant: MEMBER, fromMe: false },
      message: {
        stickerMessage: {
          mimetype: 'image/webp',
          isAnimated,
          directPath: `/stickers/${id}`,
        },
      },
    };
    monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
    await monitor.handleUpdates(socket, [
      { key: original.key, update: { messageStubType: 'REVOKE' } },
    ]);
  }
  await monitor.waitForIdle();

  assert.deepEqual(
    downloads.map(({ kind, downloadType, mimetype, isAnimated }) => ({
      kind,
      downloadType,
      mimetype,
      isAnimated,
    })),
    [
      { kind: 'sticker', downloadType: 'sticker', mimetype: 'image/webp', isAnimated: false },
      { kind: 'sticker', downloadType: 'sticker', mimetype: 'image/webp', isAnimated: true },
    ],
  );
  const stickers = sent.filter(({ content }) => content.sticker);
  assert.equal(stickers.length, 2);
  assert.deepEqual(
    stickers.map(({ content }) => ({
      sticker: content.sticker,
      mimetype: content.mimetype,
      isAnimated: content.isAnimated,
    })),
    [
      { sticker: STATIC_STICKER, mimetype: 'image/webp', isAnimated: false },
      { sticker: ANIMATED_STICKER, mimetype: 'image/webp', isAnimated: true },
    ],
  );
  assert.equal(sent.filter(({ content }) => /Erasure Watch/.test(content.text || '')).length, 2);
  assert.ok(sent.every(({ jid }) => jid === OWNER));
  db.close();
});

test('Erasure Watch reports unavailable and uncached stickers without false recovery', async () => {
  const db = new NexusDatabase(':memory:');
  setHorusWatch(db, HORUS_ERASE_SETTING, true);
  const sent = [];
  let downloadCount = 0;
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `missing-sticker-${sent.length}` } };
    },
  };
  const monitor = createHorusMonitor({
    db,
    config: config(),
    logger,
    downloadMedia: async () => {
      downloadCount += 1;
      throw new Error('sticker media unavailable');
    },
  });
  const original = {
    key: { id: 'UNAVAILABLE', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { stickerMessage: { mimetype: 'image/webp', directPath: '/expired' } },
  };

  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [
    { key: original.key, update: { messageStubType: 'REVOKE' } },
  ]);
  await monitor.handleUpdates(socket, [
    {
      key: { id: 'UNCACHED', remoteJid: GROUP, participant: MEMBER, fromMe: false },
      update: { messageStubType: 'REVOKE' },
    },
  ]);
  await monitor.waitForIdle();

  assert.equal(downloadCount, 1);
  assert.equal(sent.some(({ content }) => content.sticker), false);
  assert.match(sent[0].content.text, /Type: sticker/);
  assert.match(sent[0].content.text, /could not be recovered/);
  assert.match(sent[1].content.text, /Original content was not cached/);
  assert.equal(sent.every(({ jid }) => jid === OWNER), true);
  db.close();
});

test('Erasure Watch off after joint on does not forward deletions', async () => {
  const db = new NexusDatabase(':memory:');
  setHorusJoint(db, true);
  setHorusWatch(db, HORUS_ERASE_SETTING, false);
  const sent = [];
  const socket = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return {};
    },
  };
  const monitor = createHorusMonitor({ db, config: config(), logger, downloadMedia: async () => IMAGE });
  const original = {
    key: { id: 'KEEP', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { conversation: 'secret' },
  };
  monitor.observeUpsert(socket, original, { chatJid: GROUP, senderJid: MEMBER, fromMe: false });
  await monitor.handleUpdates(socket, [{ key: original.key, update: { messageStubType: 1 } }]);
  await monitor.waitForIdle();
  assert.equal(sent.length, 0);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
});

test('revoke extractors read protocolMessage and messages.update without inventing content', () => {
  const fromProtocol = extractRevokeFromMessage({
    key: { remoteJid: GROUP, participant: MEMBER },
    message: {
      ephemeralMessage: {
        message: {
          protocolMessage: { type: 'REVOKE', key: { id: 'ABC', remoteJid: GROUP } },
        },
      },
    },
  });
  assert.equal(fromProtocol.id, 'ABC');
  assert.equal(fromProtocol.chatJid, GROUP);

  const fromUpdate = extractRevokeFromUpdate({
    key: { id: 'ABC', remoteJid: GROUP, participant: MEMBER },
    update: { message: null, messageStubType: 132 },
  });
  assert.equal(fromUpdate.id, 'ABC');
  assert.equal(extractRevokeFromUpdate({ key: { id: 'X', remoteJid: GROUP }, update: { status: 4 } }), null);
});

test('handler owner gate blocks non-owners from changing Horus settings', async (t) => {
  const loaded = await registry();
  const db = new NexusDatabase(':memory:');
  db.setSetting('access_mode', 'awaken');
  const socket = makeSocket();
  const handler = createHandler({
    config: {
      prefix: '!',
      ownerJid: OWNER,
      ownerDisplay: 'The Sovereign',
      botName: 'TEST CORE',
      footer: 'x',
      version: '1.0.0',
      locale: 'en-GB',
      timezone: 'UTC',
      groupMetadataTtlMs: 1000,
      executionTimeoutMs: 1000,
      rateLimit: { windowMs: 10000, maxCommands: 8, noticeCooldownMs: 1000 },
      security: {
        spamWindowMs: 6000,
        spamThreshold: 7,
        profanityWords: [],
        actionCooldownMs: 1000,
        maxMentions: 120,
      },
      welcome: { defaultText: '', defaultGoodbyeText: '' },
    },
    db,
    logger,
    registry: loaded,
    connection: { state: 'open' },
    services: {},
  });
  handler.attach(socket);
  t.after(() => {
    handler.shutdown();
    db.close();
  });

  await handler.processMessage(socket, {
    key: { id: 'H1', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    message: { conversation: '!horus vanish on' },
  });
  assert.match(socket.sent[0].content.text, /AUTHORITY DENIED/);
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), false);

  await handler.processMessage(socket, {
    key: { id: 'H2', remoteJid: GROUP, participant: OWNER, fromMe: false },
    message: { conversation: '!horus vanish on' },
  });
  assert.equal(db.getSettingBool(HORUS_VANISH_SETTING, false), true);
});

test('handler Vanishing Watch delivers to the owner and does not recapture bot outbound', async (t) => {
  const { db, socket, handler } = makeHandler(t);
  setHorusWatch(db, HORUS_VANISH_SETTING, true);
  handler.horus.downloadMedia = async () => IMAGE;

  await handler.processMessage(socket, {
    key: { id: '3EB0BOTOUT', remoteJid: GROUP, fromMe: true },
    message: viewOnceImage(),
  });
  await handler.horus.waitForIdle();
  assert.equal(socket.sent.length, 0);

  await handler.processMessage(socket, {
    key: { id: 'VOCHAT', remoteJid: GROUP, participant: MEMBER, fromMe: false },
    messageTimestamp: 1_700_000_200,
    message: viewOnceImage(),
  });
  await handler.horus.waitForIdle();
  const ownerMail = socket.sent.filter((entry) => entry.jid === OWNER);
  assert.equal(ownerMail.length, 1);
  assert.equal(ownerMail[0].content.image, IMAGE);
  assert.equal(socket.sent.some((entry) => entry.jid === GROUP && entry.content.image), false);
});

test('manual vv remains independent of Horus settings', async (t) => {
  const loaded = await registry();
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  setHorusWatch(db, HORUS_VANISH_SETTING, false);
  const contents = [];
  const replies = [];
  const ctx = {
    db,
    config: config(),
    quoted: { message: viewOnceImage(), participant: MEMBER },
    chatJid: GROUP,
    isGroup: true,
    logger,
    downloadViewOnce: async () => IMAGE,
    replyContent: async (content) => {
      contents.push(content);
      return { ok: true };
    },
    reply: async (text) => {
      replies.push(text);
      return { ok: true };
    },
  };
  await loaded.get('vv').execute(ctx);
  assert.equal(contents.length, 1);
  assert.equal(replies[0], 'Nothing stays hidden before the King.');
});
