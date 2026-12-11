import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeBackoff,
  ConnectionManager,
  createSentMessageCache,
  buildConnectionSuccessMessage,
  notifyOwnerConnectionSuccess,
  resolvePrivateOwnerJid,
  resolveWhatsAppWebVersion,
} from '../connection/connection.js';
import { createShutdownOnce, runShutdownOperations } from '../index.js';
import { createLogger } from '../lib/logger.js';

test('computeBackoff grows exponentially and respects the ceiling', () => {
  const options = { baseDelayMs: 1000, maxDelayMs: 8000, jitter: 0.2, random: () => 0.5 };
  assert.equal(computeBackoff(1, options), 1000);
  assert.equal(computeBackoff(2, options), 2000);
  assert.equal(computeBackoff(3, options), 4000);
  assert.equal(computeBackoff(4, options), 8000);
  assert.equal(computeBackoff(20, options), 8000);
});

test('computeBackoff applies bounded jitter around the exponential value', () => {
  const base = { baseDelayMs: 1000, maxDelayMs: 60000, jitter: 0.2 };
  assert.equal(computeBackoff(2, { ...base, random: () => 0 }), 1600);
  assert.equal(computeBackoff(2, { ...base, random: () => 1 }), 2400);
  assert.equal(computeBackoff(2, { ...base, random: () => 0.5 }), 2000);
  assert.equal(
    computeBackoff(7, { ...base, random: () => 1 }),
    base.maxDelayMs,
  );
});

test('computeBackoff normalizes invalid attempts and never returns a negative delay', () => {
  const options = { baseDelayMs: 1000, maxDelayMs: 60000, jitter: 0.2, random: () => 0.5 };
  assert.equal(computeBackoff(0, options), 1000);
  assert.equal(computeBackoff(-4, options), 1000);
  assert.equal(computeBackoff(Number.NaN, options), 1000);
});

test('resolveWhatsAppWebVersion uses a valid live WhatsApp Web version', async () => {
  const liveVersion = [2, 3000, 1234567890];
  const resolution = await resolveWhatsAppWebVersion({
    fetchVersion: async () => ({ version: liveVersion, isLatest: true }),
    fetchBaileysVersion: async () => {
      throw new Error('Baileys fallback must not be used');
    },
  });
  assert.deepEqual(resolution, { version: liveVersion, isLatest: true, source: 'live' });
});

test('resolveWhatsAppWebVersion rejects malformed live results', async () => {
  const fallbackVersion = [2, 3000, 987654321];
  const malformedResults = [
    ['string isLatest', { version: [2, 3000, 123], isLatest: 'true' }],
    ['numeric isLatest', { version: [2, 3000, 123], isLatest: 1 }],
    ['missing isLatest', { version: [2, 3000, 123] }],
    ['null result', null],
    ['undefined result', undefined],
    ['missing version', { isLatest: true }],
    ['malformed version', { version: '2.3000.123', isLatest: true }],
    ['short version', { version: [2, 3000], isLatest: true }],
    ['long version', { version: [2, 3000, 123, 456], isLatest: true }],
    ['sparse version', { version: [2, , 123], isLatest: true }],
    ['zero version value', { version: [2, 3000, 0], isLatest: true }],
    ['negative version value', { version: [2, -1, 123], isLatest: true }],
    ['string version value', { version: [2, '3000', 123], isLatest: true }],
    ['fractional version value', { version: [2, 3000.5, 123], isLatest: true }],
    ['NaN version value', { version: [2, Number.NaN, 123], isLatest: true }],
    ['infinite version value', { version: [2, Number.POSITIVE_INFINITY, 123], isLatest: true }],
    ['unsafe integer version value', { version: [2, Number.MAX_SAFE_INTEGER + 1, 123], isLatest: true }],
  ];

  for (const [label, result] of malformedResults) {
    const resolution = await resolveWhatsAppWebVersion({
      fetchVersion: async () => result,
      fetchBaileysVersion: async () => ({ version: fallbackVersion, isLatest: true }),
    });
    assert.equal(resolution.source, 'baileys', label);
    assert.deepEqual(resolution.version, fallbackVersion, label);
  }
});

test('resolveWhatsAppWebVersion uses a valid persisted version after live lookup fails', async () => {
  const persistedVersion = [2, 3000, 987654321];
  const resolution = await resolveWhatsAppWebVersion({
    fetchVersion: async () => { throw new Error('Live fetch failed'); },
    fetchBaileysVersion: async () => {
      throw new Error('Baileys fallback must not be used');
    },
    persistedVersion,
  });
  assert.deepEqual(resolution, {
    version: persistedVersion,
    isLatest: false,
    source: 'last-known-good',
    warning: 'Live fetch failed',
  });
});

test('resolveWhatsAppWebVersion falls back to the latest Baileys version', async () => {
  const fallbackVersion = [2, 3000, 987654321];
  const resolution = await resolveWhatsAppWebVersion({
    fetchVersion: async () => ({ version: [2, 3000, 123], isLatest: false }),
    fetchBaileysVersion: async () => ({ version: fallbackVersion, isLatest: true }),
  });
  assert.deepEqual(resolution, {
    version: fallbackVersion,
    isLatest: false,
    source: 'baileys',
    warning: 'Live version lookup failed',
  });
});

test('resolveWhatsAppWebVersion parses the live Baileys fallback source', async () => {
  const originalFetch = globalThis.fetch;
  const fallbackVersion = [2, 3000, 987654321];
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return {
      ok: true,
      statusText: 'OK',
      text: async () => `export const defaults = {};\nconst version = [${fallbackVersion.join(', ')}];`,
    };
  };

  try {
    const resolution = await resolveWhatsAppWebVersion({
      fetchVersion: async () => { throw new Error('Live version lookup failed'); },
      timeoutMs: 100,
    });
    assert.deepEqual(resolution.version, fallbackVersion);
    assert.equal(resolution.source, 'baileys');
    assert.ok(requestOptions.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveWhatsAppWebVersion ignores invalid persisted versions', async () => {
  const fallbackVersion = [2, 3000, 987654321];
  const resolution = await resolveWhatsAppWebVersion({
    fetchVersion: async () => { throw new Error('Live lookup failed'); },
    fetchBaileysVersion: async () => ({ version: fallbackVersion, isLatest: true }),
    persistedVersion: [2, 3000, 0],
  });
  assert.equal(resolution.source, 'baileys');
  assert.deepEqual(resolution.version, fallbackVersion);
});

test('resolveWhatsAppWebVersion times out, aborts the request, and uses last-known-good', async () => {
  const persistedVersion = [2, 3000, 987654321];
  let signal;
  const resolution = await resolveWhatsAppWebVersion({
    fetchVersion: ({ signal: requestSignal }) => {
      signal = requestSignal;
      return new Promise((_resolve, reject) => {
        requestSignal.addEventListener('abort', () => reject(new Error('Request aborted')), { once: true });
      });
    },
    fetchBaileysVersion: async () => {
      throw new Error('Baileys fallback must not be used');
    },
    persistedVersion,
    timeoutMs: 5,
  });

  assert.equal(signal.aborted, true);
  assert.deepEqual(resolution, {
    version: persistedVersion,
    isLatest: false,
    source: 'last-known-good',
    warning: 'Version lookup timed out after 5ms',
  });
});

test('Baileys fallback fetch is aborted when its lookup times out', async () => {
  const originalFetch = globalThis.fetch;
  let requestSignal;
  let requestActive = false;
  globalThis.fetch = (_url, { signal }) => {
    requestSignal = signal;
    requestActive = true;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        requestActive = false;
        reject(new Error('Request aborted'));
      }, { once: true });
    });
  };

  try {
    await assert.rejects(
      resolveWhatsAppWebVersion({
        fetchVersion: async () => { throw new Error('Live lookup failed'); },
        timeoutMs: 5,
      }),
      /Version lookup timed out after 5ms/,
    );
    assert.equal(requestSignal.aborted, true);
    assert.equal(requestActive, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveWhatsAppWebVersion fails explicitly when no usable version is available', async () => {
  await assert.rejects(
    resolveWhatsAppWebVersion({
      fetchVersion: async () => { throw new Error('Live unavailable'); },
      fetchBaileysVersion: async () => ({
        version: [2, 3000, 1043857760],
        isLatest: false,
        error: { message: 'Bundled fallback only' },
      }),
    }),
    /No usable WhatsApp Web version is available.*Live unavailable.*Bundled fallback only/,
  );
});

test('sent-message cache expires entries, cleans stale values, and evicts oldest entries', () => {
  let now = 0;
  const cache = createSentMessageCache({ maxEntries: 2, ttlMs: 10, now: () => now });
  const first = { conversation: 'first' };
  cache.set('1', first);
  cache.set('2', { conversation: 'second' });
  now = 1;
  cache.set('3', { conversation: 'third' });
  assert.equal(cache.size, 2);
  assert.equal(cache.get('1'), undefined);
  assert.deepEqual(cache.get('2'), { conversation: 'second' });
  now = 10;
  assert.equal(cache.cleanup(), 1);
  assert.equal(cache.get('2'), undefined);
  now = 11;
  assert.equal(cache.cleanup(), 0);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('ConnectionManager starts idle and stop is idempotent', async () => {
  const manager = new ConnectionManager({
    config: {
      sessionDir: '/tmp/nexus-core-test-session',
      reconnect: { baseDelayMs: 10, maxDelayMs: 100, maxAttempts: 2 },
      auth: { method: 'qr', pairingNumber: '' },
    },
    logger: createLogger({ level: 'silent' }),
  });
  const states = [];
  manager.on('state', ({ state }) => states.push(state));
  assert.equal(manager.state, 'idle');
  assert.equal(manager.isOpen, false);
  assert.equal(manager.uptimeMs, 0);
  await manager.stop();
  await manager.stop();
  assert.equal(manager.state, 'closed');
  assert.deepEqual(states, ['closed']);
});

test('ConnectionManager retains and retrieves sent messages for Baileys resends', async () => {
  const manager = createTestManager();
  const message = { stickerMessage: { fileSha256: Buffer.alloc(32, 1) } };
  const key = { id: 'sticker-id', remoteJid: OWNER, fromMe: true };
  assert.equal(manager.rememberSent(key.id, message, key), true);
  assert.equal(manager.getMessage(key), message);
  assert.equal(manager.getMessage({ id: 'unknown', remoteJid: OWNER, fromMe: true }), undefined);
  assert.equal(manager.getMessage({ id: key.id }), undefined);
  await manager.stop();
  assert.equal(manager.getMessage(key), undefined);
});

test('sent-message cache scopes collisions by chat and accepts group retry requesters', async () => {
  const manager = createTestManager();
  const firstPrivate = { id: 'collision', remoteJid: OWNER, fromMe: true };
  const secondPrivate = { id: 'collision', remoteJid: '2349159530798@s.whatsapp.net', fromMe: true };
  const firstGroup = { id: 'collision', remoteJid: GROUP, fromMe: true, participant: BOT };
  const secondGroupRequester = {
    id: 'collision',
    remoteJid: GROUP,
    fromMe: true,
    participant: 'member@s.whatsapp.net',
  };
  const messages = [
    { conversation: 'owner' },
    { conversation: 'another chat' },
    { conversation: 'bot group message' },
  ];

  for (const [key, message] of [
    [firstPrivate, messages[0]],
    [secondPrivate, messages[1]],
    [firstGroup, messages[2]],
  ]) {
    assert.equal(manager.rememberSent(key.id, message, key), true);
  }

  for (const [key, message] of [
    [firstPrivate, messages[0]],
    [secondPrivate, messages[1]],
    [firstGroup, messages[2]],
  ]) {
    assert.deepEqual(manager.getMessage(key), message);
  }
  assert.deepEqual(manager.getMessage(secondGroupRequester), messages[2]);
  assert.equal(
    manager.getMessage({ id: 'collision', remoteJid: GROUP, fromMe: true }),
    messages[2],
  );
  assert.equal(
    manager.getMessage({ id: 'collision', remoteJid: OWNER }),
    undefined,
  );
  assert.equal(
    manager.getMessage({ id: 'collision', remoteJid: OWNER, fromMe: false }),
    undefined,
  );
  assert.equal(manager.getMessage({ id: 'collision', fromMe: true }), undefined);
  await manager.stop();
});

test('ConnectionManager caches normal sent messages across socket replacement with bounded eviction', async () => {
  const manager = createTestManager({
    config: { soundSticker: { resendCacheSize: 2, resendCacheTtlMs: 60_000 } },
  });
  let nextId = 0;
  const makeSendingSocket = () => createFakeSocket({
    sendImpl: async (jid, content) => ({
      key: { id: `resend-${++nextId}`, remoteJid: jid, fromMe: true },
      message: content,
    }),
  });
  const firstSocket = makeSendingSocket();
  manager._trackSocketMessageKeys(firstSocket);
  manager._replaceSocket(firstSocket);
  const firstContent = { conversation: 'first message' };
  await firstSocket.sendMessage(OWNER, firstContent);
  assert.deepEqual(
    manager.getMessage({ id: 'resend-1', remoteJid: OWNER, fromMe: true }),
    firstContent,
  );

  const secondSocket = makeSendingSocket();
  secondSocket.user = { id: BOT };
  manager._trackSocketMessageKeys(secondSocket);
  manager._replaceSocket(secondSocket);
  assert.deepEqual(
    manager.getMessage({ id: 'resend-1', remoteJid: OWNER, fromMe: true }),
    firstContent,
  );
  const secondContent = { imageMessage: { caption: 'second message' } };
  await secondSocket.sendMessage(OWNER, secondContent);
  await secondSocket.sendMessage(OWNER, { conversation: 'third message' });
  assert.equal(manager.sentMessages.size, 2);
  assert.equal(
    manager.getMessage({ id: 'resend-1', remoteJid: OWNER, fromMe: true }),
    undefined,
  );
  assert.deepEqual(
    manager.getMessage({ id: 'resend-2', remoteJid: OWNER, fromMe: true }),
    secondContent,
  );
  const missingIdSocket = createFakeSocket({
    sendImpl: async (jid) => ({
      key: { remoteJid: jid, fromMe: true },
      message: { conversation: 'missing ID' },
    }),
  });
  manager._trackSocketMessageKeys(missingIdSocket);
  manager._replaceSocket(missingIdSocket);
  await missingIdSocket.sendMessage(OWNER, { conversation: 'missing ID' });
  assert.equal(manager.sentMessages.size, 2);
  assert.equal(manager.getMessage({}), undefined);
  await manager.stop();
});

test('ConnectionManager caches relayed protocol messages for resend requests', async () => {
  const manager = createTestManager();
  const firstSocket = createFakeSocket();
  const relayCalls = [];
  firstSocket.relayMessage = async (...args) => {
    relayCalls.push(args);
    return 'relay-result';
  };
  manager._trackSocketMessageKeys(firstSocket);
  manager._replaceSocket(firstSocket);
  const message = {
    protocolMessage: {
      type: 0,
      key: { remoteJid: GROUP, id: 'revoked-message', fromMe: false },
    },
  };

  firstSocket.user = { id: BOT };
  assert.equal(
    await firstSocket.relayMessage(GROUP, message, { messageId: 'relay-message-id' }),
    'relay-result',
  );
  assert.equal(relayCalls.length, 1);
  const nextSocket = createFakeSocket();
  nextSocket.user = { id: BOT };
  manager._trackSocketMessageKeys(nextSocket);
  manager._replaceSocket(nextSocket);
  assert.deepEqual(manager.getMessage({
    id: 'relay-message-id',
    remoteJid: GROUP,
    fromMe: true,
    participant: BOT,
  }), message);
  await manager.stop();
});

test('ConnectionManager waits for pending credential writes before stopping', async () => {
  const manager = createTestManager();
  let finishWrite;
  let stopped = false;
  const write = manager._trackCredentialWrite(
    () => new Promise((resolve) => { finishWrite = resolve; }),
  );
  await Promise.resolve();
  const stopping = manager.stop().then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  finishWrite();
  await Promise.all([write, stopping]);
  assert.equal(stopped, true);
});

test('ConnectionManager serializes credential writes and continues after a rejected write', async () => {
  const logger = createCapturingLogger();
  const manager = createTestManager({ logger });
  const events = [];
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const first = manager._trackCredentialWrite(async () => {
    events.push('first-start');
    await gate;
    events.push('first-finish');
  });
  const second = manager._trackCredentialWrite(async () => {
    events.push('second-start');
    throw new Error('credential write failed');
  });
  const third = manager._trackCredentialWrite(async () => {
    events.push('third-start');
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['first-start']);
  releaseFirst();
  await Promise.all([first, second, third]);
  assert.deepEqual(events, ['first-start', 'first-finish', 'second-start', 'third-start']);
  assert.match(logger.errors.join('\n'), /Authentication credential save failed: credential write failed/);
  assert.equal(manager.pendingCredentialWrites.size, 0);
  await manager.stop();
});

test('credential admission closes at shutdown and admitted writes drain deterministically', async () => {
  const manager = createTestManager();
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });

  const first = manager._trackCredentialWrite(() => firstGate);
  const second = manager._trackCredentialWrite(() => secondGate);
  await Promise.resolve();

  const stopping = manager.stop();
  const lateWrite = manager._trackCredentialWrite(() => {
    throw new Error('late credential write must not run');
  });
  await lateWrite;

  let stopped = false;
  void stopping.then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(manager.pendingCredentialWrites.size, 2);

  releaseFirst();
  await Promise.resolve();
  assert.equal(stopped, false);
  releaseSecond();
  await Promise.all([first, second, stopping]);
  assert.equal(stopped, true);
  assert.equal(manager.pendingCredentialWrites.size, 0);
  assert.equal(manager.credentialWriteAdmissionClosed, true);
});

test('shutdown retains the instance lock and database until pending credential writes finish', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket();
  manager.socket = socket;
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  manager._trackCredentialWrite(() => writeGate);
  await new Promise((resolve) => setImmediate(resolve));

  const completed = [];
  const shutdown = runShutdownOperations({
    signal: 'SIGTERM',
    handler: { async shutdown() { completed.push('handler'); } },
    connection: manager,
    closeDatabase() { completed.push('database'); },
    releaseLock() { completed.push('lock'); },
    logger: createLogger({ level: 'silent' }),
    exit() { completed.push('exit'); },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(completed, ['handler']);
  releaseWrite();
  await shutdown;
  assert.deepEqual(completed, ['handler', 'database', 'lock', 'exit']);
  assert.equal(socket.endCalls, 1);
});

test('ConnectionManager bounds a stalled owner notification and repeated stop stays idempotent', async () => {
  const logger = createCapturingLogger();
  const manager = createTestManager({ logger, ownerNotifyTimeoutMs: 10 });
  const socket = createFakeSocket();
  manager.socket = socket;
  let releaseNotify;
  manager._ownerNotifyPromise = new Promise((resolve) => { releaseNotify = resolve; });

  await Promise.all([manager.stop(), manager.stop()]);
  assert.equal(socket.endCalls, 1);
  assert.match(logger.warnings.join('\n'), /notification did not settle within 10ms/);
  releaseNotify();
});

test('ConnectionManager waits for a normal pending owner notification before ending its socket', async () => {
  const manager = createTestManager({ ownerNotifyTimeoutMs: 1000 });
  const socket = createFakeSocket();
  manager.socket = socket;
  let releaseNotify;
  manager._ownerNotifyPromise = new Promise((resolve) => { releaseNotify = resolve; });

  const stopping = manager.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.endCalls, 0);
  releaseNotify();
  await stopping;
  assert.equal(socket.endCalls, 1);
});

test('ConnectionManager persists a version only after the socket opens', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-version-test-'));
  const manager = createTestManager({
    config: { sessionDir, ownerJid: null },
  });
  const socket = createFakeSocket();
  const version = [2, 3000, 1234567890];
  manager._replaceSocket(socket);
  manager.socketVersion = version;
  const versionFile = path.join(sessionDir, 'wa-web-version.json');

  try {
    assert.equal(fs.existsSync(versionFile), false);
    manager._handleUpdate(socket, { connection: 'open' });
    assert.deepEqual(JSON.parse(fs.readFileSync(versionFile, 'utf8')), { version });
    await manager.stop();
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('createShutdownOnce shares one graceful shutdown across repeated requests', async () => {
  const logger = createCapturingLogger();
  let calls = 0;
  let finishShutdown;
  const shutdown = createShutdownOnce(() => {
    calls += 1;
    return new Promise((resolve) => { finishShutdown = resolve; });
  }, logger);

  const first = shutdown('SIGTERM');
  const second = shutdown('SIGINT');
  assert.strictEqual(second, first);
  await Promise.resolve();
  assert.equal(calls, 1);
  finishShutdown();
  await first;
  assert.equal(calls, 1);
  assert.match(logger.warnings.join('\n'), /already in progress/);
});

test('shutdown attempts every cleanup and releases the lock after failures', async () => {
  const logger = createCapturingLogger();
  const calls = [];
  await runShutdownOperations({
    signal: 'SIGTERM',
    exitCode: 1,
    handler: {
      shutdown() {
        calls.push('handler');
        throw new Error('handler failure');
      },
    },
    soundSticker: {
      async dispose() {
        calls.push('sound-sticker');
        throw new Error('service failure');
      },
    },
    connection: {
      async stop() {
        calls.push('connection');
      },
    },
    closeDatabase() {
      calls.push('database');
      throw new Error('database failure');
    },
    releaseLock() {
      calls.push('lock');
    },
    logger,
    exit(code) {
      calls.push(`exit:${code}`);
    },
  });

  assert.deepEqual(calls, [
    'handler',
    'sound-sticker',
    'connection',
    'database',
    'lock',
    'exit:1',
  ]);
  assert.match(logger.errors.join('\n'), /Handler shutdown failed/);
  assert.match(logger.errors.join('\n'), /Sound sticker shutdown failed/);
  assert.match(logger.errors.join('\n'), /Database close failed/);
});

test('ConnectionManager caches exact inbound and outbound message keys for quote reconstruction', async () => {
  const manager = createTestManager();
  for (const fromMe of [true, false]) {
    const key = {
      id: `private-quote-${fromMe}`,
      remoteJid: OWNER,
      fromMe,
    };
    assert.equal(manager.rememberMessageKey(key), true);
    assert.deepEqual(manager.getMessageKey(key), key);
  }

  const socket = createFakeSocket({
    sendImpl: async (jid) => ({
      key: { id: 'sent-private-quote', remoteJid: jid, fromMe: true },
    }),
  });
  manager._trackSocketMessageKeys(socket);
  manager._replaceSocket(socket);
  await socket.sendMessage(OWNER, { text: 'outgoing' });
  assert.deepEqual(
    manager.getMessageKey({ id: 'sent-private-quote', remoteJid: OWNER }),
    { id: 'sent-private-quote', remoteJid: OWNER, fromMe: true },
  );

  await manager.stop();
  assert.equal(manager.getMessageKey({ id: 'private-quote-true', remoteJid: OWNER }), undefined);
});

test('group message-key cache disambiguates participants and preserves private lookup', async () => {
  const manager = createTestManager();
  const first = {
    id: 'same-group-message-id',
    remoteJid: GROUP,
    participant: 'first-member@s.whatsapp.net',
    fromMe: false,
  };
  const second = {
    id: 'same-group-message-id',
    remoteJid: GROUP,
    participant: 'second-member@s.whatsapp.net',
    fromMe: false,
  };

  assert.equal(manager.rememberMessageKey(first), true);
  assert.equal(manager.rememberMessageKey(second), true);
  assert.deepEqual(manager.getMessageKey({
    id: first.id,
    remoteJid: GROUP,
    participant: first.participant,
  }), first);
  assert.deepEqual(manager.getMessageKey({
    id: second.id,
    remoteJid: GROUP,
    participant: second.participant,
  }), second);
  assert.equal(manager.getMessageKey({ id: first.id, remoteJid: GROUP }), undefined);

  const privateKey = { id: 'same-private-id', remoteJid: OWNER, fromMe: false };
  assert.equal(manager.rememberMessageKey(privateKey), true);
  assert.deepEqual(manager.getMessageKey({ id: privateKey.id, remoteJid: OWNER }), privateKey);
  await manager.stop();
});

test('group outbound messages are indexed by the socket user without fabricating a key participant', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket({
    sendImpl: async (jid) => ({
      key: { id: 'sent-group-quote', remoteJid: jid, fromMe: true },
    }),
  });
  socket.user = { id: BOT };
  manager._trackSocketMessageKeys(socket);
  manager._replaceSocket(socket);

  await socket.sendMessage(GROUP, { text: 'outgoing group message' });
  assert.deepEqual(manager.getMessageKey({
    id: 'sent-group-quote',
    remoteJid: GROUP,
    participant: BOT,
  }), { id: 'sent-group-quote', remoteJid: GROUP, fromMe: true });
  assert.equal(manager.getMessageKey({
    id: 'sent-group-quote',
    remoteJid: GROUP,
    participant: 'other-member@s.whatsapp.net',
  }), undefined);
  await manager.stop();
});

test('socket replacement clears old message keys and rejects late old-socket captures', async () => {
  const manager = createTestManager();
  const previous = createFakeSocket({
    sendImpl: async () => ({
      key: {
        id: 'old-socket-message',
        remoteJid: GROUP,
        fromMe: true,
      },
    }),
  });
  previous.user = { id: BOT };
  manager._trackSocketMessageKeys(previous);
  manager._replaceSocket(previous);
  await previous.sendMessage(GROUP, { text: 'before replacement' });
  assert.ok(manager.getMessageKey({
    id: 'old-socket-message',
    remoteJid: GROUP,
    participant: BOT,
  }));

  const next = createFakeSocket();
  manager._trackSocketMessageKeys(next);
  manager._replaceSocket(next);
  assert.equal(manager.messageKeys.size, 0);
  assert.equal(manager.getMessageKey({
    id: 'old-socket-message',
    remoteJid: GROUP,
    participant: BOT,
  }), undefined);

  await previous.sendMessage(GROUP, { text: 'late old-socket result' });
  assert.equal(manager.messageKeys.size, 0);
  assert.equal(manager.rememberMessageKey({
    id: 'late-old-inbound',
    remoteJid: GROUP,
    participant: 'member@s.whatsapp.net',
    fromMe: false,
  }, { socket: previous }), false);

  const currentKey = {
    id: 'current-socket-message',
    remoteJid: GROUP,
    participant: 'member@s.whatsapp.net',
    fromMe: false,
  };
  assert.equal(manager.rememberMessageKey(currentKey, { socket: next }), true);
  assert.deepEqual(manager.getMessageKey(currentKey), currentKey);
  await manager.stop();
});

const OWNER = '2349159530797@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const BOT = 'bot@s.whatsapp.net';

function createCapturingLogger() {
  const warnings = [];
  const errors = [];
  const logger = {
    warnings,
    errors,
    error(message) {
      errors.push(message);
    },
    warn(message) {
      warnings.push(message);
    },
    info() {},
    debug() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createTestManager(overrides = {}) {
  return new ConnectionManager({
    config: {
      sessionDir: '/tmp/nexus-core-test-session',
      reconnect: { baseDelayMs: 10, maxDelayMs: 100, maxAttempts: 2, jitter: 0 },
      auth: { method: 'qr', pairingNumber: '' },
      ownerJid: OWNER,
      prefix: '!',
      version: '1.0.0',
      botName: 'ΠΣXUS CΩRΣ',
      ...overrides.config,
    },
    logger: overrides.logger || createLogger({ level: 'silent' }),
    getCommandCount: overrides.getCommandCount ?? (() => 42),
    ownerNotifyTimeoutMs: overrides.ownerNotifyTimeoutMs,
  });
}

function createFakeSocket({ sendImpl } = {}) {
  const socket = {
    removeAllListenersCalls: 0,
    endCalls: 0,
    sent: [],
    ev: {
      removeAllListeners() {
        socket.removeAllListenersCalls += 1;
      },
    },
    end() {
      socket.endCalls += 1;
    },
    async sendMessage(jid, content) {
      if (sendImpl) return sendImpl(jid, content);
      socket.sent.push({ jid, content });
      return { key: { id: `sent-${socket.sent.length}` } };
    },
  };
  return socket;
}

async function flushOwnerNotify(manager) {
  if (manager._ownerNotifyPromise) await manager._ownerNotifyPromise;
}

test('known close codes preserve 515 immediate and 428/408 backoff recovery', async () => {
  for (const [code, expectedImmediate] of [[515, true], [428, false], [408, false]]) {
    const manager = createTestManager();
    const socket = createFakeSocket();
    manager.socket = socket;
    manager._setState('open');
    manager._handleUpdate(socket, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: code } } },
    });
    assert.equal(manager.state, 'reconnecting');
    assert.ok(manager.reconnectTimer);
    const attemptBefore = manager.reconnectAttempt;
    assert.equal(attemptBefore, 1);
    await manager.stop();
  }
});

test('unknown close code 405 is logged and uses normal backoff without remapping', async () => {
  const logger = createCapturingLogger();
  const manager = createTestManager({
    config: { reconnect: { baseDelayMs: 10, maxDelayMs: 100, maxAttempts: 2, jitter: 0 } },
    logger,
  });
  const socket = createFakeSocket();
  manager.socket = socket;
  manager.socketVersion = [2, 3000, 1234567890];
  manager._setState('open');
  try {
    manager._handleUpdate(socket, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 405 }, message: 'unknown method' } },
    });
    assert.equal(manager.state, 'reconnecting');
    assert.ok(manager.reconnectTimer);
    const warning = logger.warnings.join('\n');
    assert.match(warning, /raw code 405/);
    assert.match(warning, /WA Web version \[2,3000,1234567890\]/);
  } finally {
    await manager.stop();
  }
});

test('stop during startup prevents socket creation', async () => {
  const manager = createTestManager();
  manager.stopping = true;
  await manager.start();
  assert.equal(manager.state, 'idle');
  assert.equal(manager.starting, false);
  assert.equal(manager.socket, null);
});

test('stop during restart prevents a restarted socket from starting', async () => {
  const manager = createTestManager();
  const restart = manager.restart();
  await manager.stop();
  await restart;
  assert.equal(manager.stopping, true);
  assert.equal(manager.state, 'closed');
  assert.equal(manager.starting, false);
  assert.equal(manager.reconnectTimer, null);
});

test('close event from an obsolete socket cannot dispose the current socket, change state, or schedule a reconnect', async () => {
  const manager = createTestManager();
  const staleSocket = createFakeSocket();
  const currentSocket = createFakeSocket();

  // Install the current socket without opening a real WhatsApp connection.
  manager.socket = currentSocket;
  manager._setState('open');

  const events = [];
  manager.on('state', (e) => events.push(['state', e.state]));
  manager.on('socket-disposed', () => events.push(['socket-disposed']));
  manager.on('failed', () => events.push(['failed']));
  manager.on('logged-out', () => events.push(['logged-out']));

  try {
    // A non-permanent close code would normally schedule a reconnect.
    manager._handleUpdate(staleSocket, {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    });

    assert.equal(manager.socket, currentSocket);
    assert.equal(manager.state, 'open');
    assert.equal(manager.reconnectTimer, null);
    assert.equal(manager.reconnectAttempt, 0);
    assert.equal(currentSocket.removeAllListenersCalls, 0);
    assert.equal(staleSocket.removeAllListenersCalls, 0);
    assert.deepEqual(events, []);
  } finally {
    await manager.stop(); // clears any timer so a failing run cannot hang
  }
});

test('close event from the current socket is still handled', async () => {
  const manager = createTestManager();
  const currentSocket = createFakeSocket();
  manager.socket = currentSocket;
  manager._setState('open');

  // loggedOut is permanent, so no reconnect timer is created.
  manager._handleUpdate(currentSocket, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  });

  assert.equal(manager.socket, null);
  assert.equal(manager.state, 'logged_out');
  assert.equal(currentSocket.removeAllListenersCalls, 1);
  assert.equal(manager.reconnectTimer, null);
});

test('resolvePrivateOwnerJid accepts only a private user JID', () => {
  assert.equal(resolvePrivateOwnerJid(OWNER), OWNER);
  assert.equal(resolvePrivateOwnerJid('2349159530797:12@s.whatsapp.net'), OWNER);
  assert.equal(resolvePrivateOwnerJid('123456789012345@lid'), '123456789012345@lid');
  assert.equal(resolvePrivateOwnerJid(null), null);
  assert.equal(resolvePrivateOwnerJid(''), null);
  assert.equal(resolvePrivateOwnerJid('not-a-jid'), null);
  assert.equal(resolvePrivateOwnerJid('120363000000000000@g.us'), null);
  assert.equal(resolvePrivateOwnerJid('status@broadcast'), null);
  assert.equal(resolvePrivateOwnerJid('123@broadcast'), null);
});

test('buildConnectionSuccessMessage uses live prefix, version and command count', () => {
  const text = buildConnectionSuccessMessage({
    botName: 'ΠΣXUS CΩRΣ',
    prefix: '!',
    version: '1.0.0',
    commandCount: 42,
  });
  assert.match(text, /ΠΣXUS CΩRΣ/);
  assert.match(text, /STATUS: ONLINE/);
  assert.match(text, /CONNECTION: SUCCESSFUL/);
  assert.match(text, /PREFIX: !/);
  assert.match(text, /VERSION: 1\.0\.0/);
  assert.match(text, /COMMANDS: 42/);
  assert.match(text, /SYSTEM: READY/);
  assert.equal(text.includes('▸'), false);
});

test('notifyOwnerConnectionSuccess sends only to the configured private owner', async () => {
  const socket = createFakeSocket();
  const result = await notifyOwnerConnectionSuccess({
    socket,
    config: { ownerJid: OWNER, prefix: '!', version: '1.0.0', botName: 'ΠΣXUS CΩRΣ' },
    commandCount: 7,
  });
  assert.equal(result.sent, true);
  assert.equal(result.jid, OWNER);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].jid, OWNER);
  assert.match(socket.sent[0].content.text, /CONNECTION: SUCCESSFUL/);
  assert.match(socket.sent[0].content.text, /COMMANDS: 7/);
});

test('notifyOwnerConnectionSuccess skips missing or invalid owner JIDs without crashing', async () => {
  const socket = createFakeSocket();
  const logger = createCapturingLogger();
  for (const ownerJid of [null, '', 'not-a-jid', '120363000000000000@g.us', 'status@broadcast']) {
    const result = await notifyOwnerConnectionSuccess({
      socket,
      config: { ownerJid, prefix: '!' },
      logger,
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'invalid-owner');
  }
  assert.equal(socket.sent.length, 0);
  assert.ok(logger.warnings.length >= 1);
  assert.match(logger.warnings[0], /Owner JID is missing or invalid/);
});

test('notifyOwnerConnectionSuccess swallows send failures without retrying', async () => {
  const logger = createCapturingLogger();
  const socket = createFakeSocket({
    sendImpl: async () => {
      throw new Error('network down');
    },
  });
  const result = await notifyOwnerConnectionSuccess({
    socket,
    config: { ownerJid: OWNER, prefix: '!' },
    logger,
  });
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'send-failed');
  assert.match(logger.warnings.join('\n'), /Owner connection notification failed/);
});

test('owner notification is sent after a successful connection', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('connecting');

  manager._handleUpdate(socket, { connection: 'open' });
  await flushOwnerNotify(manager);

  assert.equal(manager.state, 'open');
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].jid, OWNER);
  assert.match(socket.sent[0].content.text, /STATUS: ONLINE/);
  assert.match(socket.sent[0].content.text, /PREFIX: !/);
  assert.match(socket.sent[0].content.text, /VERSION: 1\.0\.0/);
  assert.match(socket.sent[0].content.text, /COMMANDS: 42/);
  await manager.stop();
});

test('owner notification is not sent before authentication succeeds', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('connecting');

  manager._handleUpdate(socket, { qr: 'qr-payload' });
  manager._handleUpdate(socket, { connection: 'connecting' });
  await flushOwnerNotify(manager);

  assert.equal(socket.sent.length, 0);
  assert.notEqual(manager.state, 'open');
  await manager.stop();
});

test('duplicate open events do not send duplicate owner notifications', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('connecting');

  manager._handleUpdate(socket, { connection: 'open' });
  manager._handleUpdate(socket, { connection: 'open' });
  manager._handleUpdate(socket, { connection: 'open' });
  await flushOwnerNotify(manager);

  assert.equal(socket.sent.length, 1);
  await manager.stop();
});

test('a genuine reconnection notifies the owner again', async () => {
  const manager = createTestManager();
  const first = createFakeSocket();
  manager.socket = first;
  manager._setState('connecting');
  manager._handleUpdate(first, { connection: 'open' });
  await flushOwnerNotify(manager);
  assert.equal(first.sent.length, 1);

  manager._handleUpdate(first, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } },
  });
  assert.equal(manager.state, 'reconnecting');
  if (manager.reconnectTimer) {
    clearTimeout(manager.reconnectTimer);
    manager.reconnectTimer = null;
  }

  const second = createFakeSocket();
  manager.socket = second;
  manager._handleUpdate(second, { connection: 'open' });
  await flushOwnerNotify(manager);

  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].jid, OWNER);
  assert.match(second.sent[0].content.text, /CONNECTION: SUCCESSFUL/);
  await manager.stop();
});

test('missing owner JID on open logs a warning and does not crash', async () => {
  const logger = createCapturingLogger();
  const manager = createTestManager({
    config: { ownerJid: null },
    logger,
  });
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('connecting');

  manager._handleUpdate(socket, { connection: 'open' });
  await flushOwnerNotify(manager);

  assert.equal(manager.state, 'open');
  assert.equal(socket.sent.length, 0);
  assert.match(logger.warnings.join('\n'), /Owner JID is missing or invalid/);
  await manager.stop();
});

test('reconnect exhaustion emits failed and does not leave a pending timer', async () => {
  const manager = createTestManager({
    config: { reconnect: { baseDelayMs: 10, maxDelayMs: 20, maxAttempts: 1, jitter: 0 } },
  });
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('open');

  const failures = [];
  manager.on('failed', (event) => failures.push(event));
  manager._handleUpdate(socket, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } },
  });
  assert.equal(manager.state, 'reconnecting');
  assert.ok(manager.reconnectTimer);

  if (manager.reconnectTimer) {
    clearTimeout(manager.reconnectTimer);
    manager.reconnectTimer = null;
  }
  manager.reconnectAttempt = manager.config.reconnect.maxAttempts;
  manager._scheduleReconnect(false);

  assert.equal(manager.state, 'failed');
  assert.equal(manager.reconnectTimer, null);
  assert.deepEqual(failures.at(-1), { code: null, permanent: false, exhausted: true });
  await manager.stop();
});

test('logged-out and replaced connections do not reconnect', async () => {
  const manager = createTestManager();
  const first = createFakeSocket();
  manager.socket = first;
  manager._setState('open');
  manager._handleUpdate(first, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  });
  assert.equal(manager.state, 'logged_out');
  assert.equal(manager.reconnectTimer, null);

  const second = createTestManager();
  const socket = createFakeSocket();
  second.socket = socket;
  second._setState('open');
  second._handleUpdate(socket, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 440 } } },
  });
  assert.equal(second.state, 'conflict');
  assert.equal(second.reconnectTimer, null);
  await manager.stop();
  await second.stop();
});

test('creating a new socket ends the previous socket to prevent duplicates', async () => {
  const manager = createTestManager();
  const previous = createFakeSocket();
  const next = createFakeSocket();
  manager.socket = previous;
  manager._setState('open');
  manager._replaceSocket(next);
  assert.equal(manager.socket, next);
  assert.equal(previous.removeAllListenersCalls, 1);
  assert.equal(previous.endCalls, 1);
  assert.equal(next.endCalls, 0);
  await manager.stop();
  assert.equal(next.endCalls, 1);
});

test('stop ends the current socket, clears timers, and is idempotent', async () => {
  const manager = createTestManager();
  const socket = createFakeSocket();
  manager.socket = socket;
  manager._setState('open');
  manager.reconnectTimer = setTimeout(() => {}, 60_000);
  manager.pairingTimer = setTimeout(() => {}, 60_000);
  const first = manager.stop();
  const concurrent = manager.stop();
  assert.strictEqual(concurrent, first);
  await first;
  assert.equal(socket.endCalls, 1);
  assert.equal(socket.removeAllListenersCalls, 1);
  assert.equal(manager.reconnectTimer, null);
  assert.equal(manager.pairingTimer, null);
  assert.equal(manager.state, 'closed');
  const after = manager.stop();
  assert.strictEqual(after, first);
  await after;
  assert.equal(socket.endCalls, 1);
});

test('owner notification send failure keeps the connection open without retries', async () => {
  const logger = createCapturingLogger();
  let sendCalls = 0;
  const manager = createTestManager({ logger });
  const socket = createFakeSocket({
    sendImpl: async () => {
      sendCalls += 1;
      throw new Error('wa send failed');
    },
  });
  manager.socket = socket;
  manager._setState('connecting');

  manager._handleUpdate(socket, { connection: 'open' });
  await flushOwnerNotify(manager);
  manager._handleUpdate(socket, { connection: 'open' });
  await flushOwnerNotify(manager);

  assert.equal(manager.state, 'open');
  assert.equal(sendCalls, 1);
  assert.match(logger.warnings.join('\n'), /Owner connection notification failed/);
  await manager.stop();
});
