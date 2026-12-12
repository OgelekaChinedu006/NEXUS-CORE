import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { MALICE_SETTING_KEY, NexusDatabase } from '../lib/database.js';
import { DatabaseMaintenanceRunner } from '../lib/database-maintenance.js';
import { runShutdownOperations } from '../index.js';
import { QuizHistoryStore } from '../lib/games/quiz-history.js';

const GROUP = '120363000000000000@g.us';
const USER = '111@s.whatsapp.net';
const OTHER = '222@s.whatsapp.net';

function freshDb(t) {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function immediateMaintenanceRunner(result) {
  return {
    active: false,
    run: async () => result,
    cancelActive: async () => ({ stopped: false }),
    stop: async () => ({ stopped: false }),
  };
}

test('synchronous database construction remains ready for CRUD and does not claim integrity passed', (t) => {
  const db = freshDb(t);
  assert.equal(db.ping(), true);
  assert.equal(db.integrityCheck.status, 'unavailable');
  assert.equal(db.integrityCheck.verified, false);
  assert.equal(db.ensureGroup(GROUP, 'Synchronous caller').name, 'Synchronous caller');
});

test('settings persist typed booleans and delete cleanly', (t) => {
  const db = freshDb(t);
  assert.equal(db.getSetting('prefix', '!'), '!');
  assert.equal(db.getSettingBool('absence_enabled', false), false);
  db.setSetting('prefix', '#');
  db.setSetting('absence_enabled', '1');
  assert.equal(db.getSetting('prefix'), '#');
  assert.equal(db.getSettingBool('absence_enabled'), true);
  assert.equal(db.deleteSetting('absence_enabled'), 1);
  assert.equal(db.getSettingBool('absence_enabled', false), false);
});

test('MALICE setting defaults off, toggles globally and persists across reopen', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-malice-setting-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(MALICE_SETTING_KEY, 'malice_enabled');
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);

  db.setSetting('prefix', '#');
  db.setSetting('absence_enabled', true);
  db.setSetting(MALICE_SETTING_KEY, true);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), true);

  db.close();
  db = new NexusDatabase(filePath);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), true);
  assert.equal(db.getSetting('prefix'), '#');
  assert.equal(db.getSettingBool('absence_enabled', false), true);

  db.setSetting(MALICE_SETTING_KEY, false);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);
  db.close();
  db = new NexusDatabase(filePath);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);
  assert.equal(db.getSetting('prefix'), '#');
  assert.equal(db.getSettingBool('absence_enabled', false), true);
});

test('groups are created once, updated only through allowed fields and renamed', (t) => {
  const db = freshDb(t);
  const group = db.ensureGroup(GROUP, 'First Name');
  assert.equal(group.name, 'First Name');
  assert.equal(group.welcome_enabled, 0);
  db.ensureGroup(GROUP, 'Second Name');
  assert.equal(db.getGroup(GROUP).name, 'Second Name');

  db.updateGroup(GROUP, {
    welcome_enabled: 1,
    welcome_text: 'hello {user}',
    max_warnings: 5,
    not_a_column: 'ignored',
  });
  const updated = db.getGroup(GROUP);
  assert.equal(updated.welcome_enabled, 1);
  assert.equal(updated.welcome_text, 'hello {user}');
  assert.equal(updated.max_warnings, 5);
  assert.equal(updated.not_a_column, undefined);
  assert.equal(db.listGroups().length, 1);
});

test('warnings are counted, listed and cleared per group and user', (t) => {
  const db = freshDb(t);
  assert.equal(db.addWarning(GROUP, USER, 'first', 'admin@s.whatsapp.net'), 1);
  assert.equal(db.addWarning(GROUP, USER, 'second', 'admin@s.whatsapp.net'), 2);
  db.addWarning(GROUP, OTHER, 'other', 'admin@s.whatsapp.net');
  assert.equal(db.countWarnings(GROUP, USER), 2);
  assert.equal(db.listWarnings(GROUP, USER).length, 2);
  assert.equal(db.listWarnings(GROUP).length, 3);
  assert.equal(db.getUserStats(USER).warnings, 2);
  assert.equal(db.clearWarnings(GROUP, USER), 2);
  assert.equal(db.countWarnings(GROUP, USER), 0);
  assert.equal(db.clearWarnings(GROUP), 1);
  assert.equal(db.listWarnings(GROUP).length, 0);
});

test('moderation records can be written, listed and purged', (t) => {
  const db = freshDb(t);
  db.logModeration(GROUP, 'warn', USER, 'admin@s.whatsapp.net', 'test');
  db.logModeration(GROUP, 'kick', OTHER, 'admin@s.whatsapp.net');
  assert.equal(db.listModeration(GROUP).length, 2);
  assert.equal(db.clearModeration(GROUP), 2);
  assert.equal(db.listModeration(GROUP).length, 0);
});

test('operators, global bans, group bans and allies are idempotent', (t) => {
  const db = freshDb(t);
  assert.equal(db.addOperator(USER, 'owner@s.whatsapp.net'), true);
  assert.equal(db.addOperator(USER, 'owner@s.whatsapp.net'), true);
  assert.equal(db.isOperator(USER), true);
  assert.equal(db.listOperators().length, 1);
  assert.equal(db.removeOperator(USER), 1);
  assert.equal(db.isOperator(USER), false);

  db.banGlobal(USER, 'reason', 'owner@s.whatsapp.net');
  db.banGlobal(USER, 'new reason', 'owner@s.whatsapp.net');
  assert.equal(db.isGloballyBanned(USER), true);
  assert.equal(db.listGlobalBans().length, 1);
  assert.equal(db.unbanGlobal(USER), 1);

  db.banFromGroup(GROUP, USER, 'reason', 'admin@s.whatsapp.net');
  assert.equal(db.isBannedFromGroup(GROUP, USER), true);
  assert.equal(db.unbanFromGroup(GROUP, USER), 1);
  assert.equal(db.isBannedFromGroup(GROUP, USER), false);

  db.addAlly(GROUP, USER, 'admin@s.whatsapp.net');
  db.addAlly(GROUP, USER, 'admin@s.whatsapp.net');
  assert.equal(db.isAlly(GROUP, USER), true);
  assert.equal(db.listAllies(GROUP).length, 1);
  assert.equal(db.removeAlly(GROUP, USER), 1);
});

test('activity records aggregate messages and commands for users and groups', (t) => {
  const db = freshDb(t);
  db.recordActivity(USER, { groupJid: GROUP });
  db.recordActivity(USER, { groupJid: GROUP });
  db.recordActivity(USER, { groupJid: GROUP, isCommand: true });
  const stats = db.getUserStats(USER);
  assert.equal(stats.messages, 2);
  assert.equal(stats.commands, 1);
  assert.ok(stats.firstSeen);
  assert.ok(stats.lastSeen);
  const activity = db.getGroupActivity(GROUP);
  assert.equal(activity[0].messages, 2);
  assert.equal(activity[0].commands, 1);
});

test('economy claims respect cooldowns and never go below zero', (t) => {
  const db = freshDb(t);
  const first = db.claimEconomy(USER, 'last_daily', 60, 100, 1000);
  assert.equal(first.claimed, true);
  assert.equal(first.balance, 100);
  const second = db.claimEconomy(USER, 'last_daily', 60, 100, 1010);
  assert.equal(second.claimed, false);
  assert.equal(second.balance, 100);

  assert.equal(db.debitBalance(USER, 40), true);
  assert.equal(db.getEconomy(USER).balance, 60);
  assert.equal(db.debitBalance(USER, 1000), false);
  assert.equal(db.getEconomy(USER).balance, 60);
  assert.equal(db.creditBalance(USER, 10), 70);
  assert.equal(db.debitBalance(USER, -50), true);
  assert.equal(db.getEconomy(USER).balance, 70);

  const stats = db.economyStats();
  assert.equal(stats.accounts, 1);
  assert.equal(stats.total, 70);
  assert.equal(db.topBalances()[0].user_jid, USER);
});

test('transfers are atomic and reject self-transfer or insufficient balance', (t) => {
  const db = freshDb(t);
  db.creditBalance(USER, 100);
  assert.equal(db.transferBalance(USER, USER, 10), false);
  assert.equal(db.transferBalance(USER, OTHER, 1000), false);
  assert.equal(db.getEconomy(USER).balance, 100);
  assert.equal(db.transferBalance(USER, OTHER, 75), true);
  assert.equal(db.getEconomy(USER).balance, 25);
  assert.equal(db.getEconomy(OTHER).balance, 75);
});

test('message deduplication and pruning behave predictably', (t) => {
  const db = freshDb(t);
  assert.equal(db.claimMessage('ABC', GROUP), true);
  assert.equal(db.claimMessage('ABC', GROUP), false);
  assert.equal(db.claimMessage('DEF', GROUP), true);
  assert.equal(db.pruneProcessedMessages(0, Math.floor(Date.now() / 1000) + 10), 2);
});

test('SQLite maintenance reports integrity, diagnostics and passive checkpoints', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = null;
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db = await NexusDatabase.open(filePath);
  db.ensureGroup(GROUP, 'Maintenance');
  assert.equal(db.integrityCheck.ok, true);
  assert.deepEqual(db.integrityCheck.messages, ['ok']);
  assert.equal(db.quickCheck().ok, true);

  const checkpoint = db.passiveWalCheckpoint();
  assert.equal(checkpoint.mode, 'PASSIVE');
  assert.equal(checkpoint.busy, 0);

  const diagnostics = db.maintenanceDiagnostics();
  assert.equal(diagnostics.databaseBytes >= 0, true);
  assert.equal(diagnostics.walBytes >= 0, true);
  assert.equal(diagnostics.shmBytes >= 0, true);
  assert.equal(diagnostics.pageCount > 0, true);
  assert.equal(diagnostics.pageSize > 0, true);
  assert.equal(diagnostics.freelistCount >= 0, true);

  db.close();
  db = null;
});

test('maintenance diagnostics track bounded execution and database-growth history', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-history-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const first = db.maintenanceDiagnostics();
  assert.equal(first.growth, null);
  assert.ok(Number.isFinite(first.sampledAt));
  assert.equal(first.trend.sampleCount, 1);
  assert.ok(Number.isFinite(first.durationMs));

  db.ensureGroup(GROUP, 'Growth sample');
  const second = db.maintenanceDiagnostics();
  assert.ok(Number.isFinite(second.growth.databaseBytes));
  assert.ok(Number.isFinite(second.growth.walBytes));
  assert.ok(Number.isFinite(second.growth.shmBytes));
  assert.equal(second.trend.sampleCount, 2);
  assert.ok(Number.isFinite(second.trend.databaseBytesDelta));
  assert.ok(Number.isFinite(second.trend.walBytesDelta));
  assert.ok(Number.isFinite(second.durationMs));

  for (let index = 0; index < 60; index += 1) db.maintenanceDiagnostics();
  assert.equal(db.maintenanceSamples.length, 48);
  assert.ok(Number.isFinite(db.maintenanceSamples[0].sampledAt));

  for (let index = 0; index < 60; index += 1) db.quickCheck();
  const history = db.maintenanceHistory;
  assert.equal(history.length, 48);
  assert.equal(history.at(-1).name, 'quick_check');
  assert.equal(history.at(-1).ok, true);
  assert.ok(Number.isFinite(history.at(-1).durationMs));
});

test('startup quick-check operational failures remain explicit without hiding unusable databases', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-startup-check-'));
  const filePath = path.join(directory, 'usable.sqlite');
  const usableDb = await NexusDatabase.open(filePath, {
    maintenanceRunner: immediateMaintenanceRunner({
      ok: false,
      error: { code: 'SQLITE_BUSY', message: 'temporary quick-check lock' },
    }),
  });
  t.after(async () => {
    await usableDb.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(usableDb.ping(), true);
  assert.equal(usableDb.integrityCheck.ok, false);
  assert.equal(usableDb.integrityCheck.status, 'unavailable');
  assert.equal(usableDb.integrityCheck.verified, false);
  assert.equal(usableDb.integrityCheck.error.code, 'SQLITE_BUSY');

  const invalidDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-invalid-db-'));
  const invalidFilePath = path.join(invalidDirectory, 'not-sqlite.db');
  fs.writeFileSync(invalidFilePath, 'not a SQLite database');
  t.after(() => fs.rmSync(invalidDirectory, { recursive: true, force: true }));
  await assert.rejects(
    NexusDatabase.open(invalidFilePath),
    /not a database|SQLite|file is not/i,
  );
});

test('startup preserves failed integrity verification as a failed status', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-startup-integrity-'));
  const filePath = path.join(directory, 'integrity.sqlite');
  const db = await NexusDatabase.open(filePath, {
    maintenanceRunner: immediateMaintenanceRunner({
      ok: true,
      results: {
        quickCheck: {
          ok: false,
          status: 'failed',
          verified: true,
          messages: ['integrity mismatch'],
          durationMs: 1,
        },
      },
    }),
  });
  t.after(async () => {
    await db.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(db.integrityCheck.ok, false);
  assert.equal(db.integrityCheck.status, 'failed');
  assert.equal(db.integrityCheck.verified, true);
  assert.deepEqual(db.integrityCheck.messages, ['integrity mismatch']);
});

test('startup keeps a missing worker integrity response unavailable', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-startup-missing-result-'));
  const filePath = path.join(directory, 'missing-result.sqlite');
  const db = await NexusDatabase.open(filePath, {
    maintenanceRunner: immediateMaintenanceRunner({ ok: true, results: {} }),
  });
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(db.ping(), true);
  assert.equal(db.integrityCheck.ok, false);
  assert.equal(db.integrityCheck.status, 'unavailable');
  assert.equal(db.integrityCheck.verified, false);
});

test('startup readiness waits for worker message and confirmed exit', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-startup-barrier-'));
  const filePath = path.join(directory, 'barrier.sqlite');
  let worker;
  const maintenanceRunner = new DatabaseMaintenanceRunner(filePath, {
    workerFactory: () => {
      worker = new EventEmitter();
      worker.terminate = () => Promise.resolve(0);
      return worker;
    },
  });
  let settled = false;
  let openedDb;
  const opening = NexusDatabase.open(filePath, { maintenanceRunner }).then((db) => {
    settled = true;
    openedDb = db;
    return db;
  });
  t.after(async () => {
    if (maintenanceRunner.active) {
      worker.emit('message', {
        ok: true,
        results: {
          quickCheck: { ok: true, status: 'passed', verified: true, messages: ['ok'] },
        },
      });
      worker.emit('exit', 0);
    }
    await opening.catch(() => {});
    openedDb?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maintenanceRunner.active, true);
  assert.equal(settled, false);

  worker.emit('message', {
    ok: true,
    results: {
      quickCheck: {
        ok: true,
        status: 'passed',
        verified: true,
        messages: ['ok'],
      },
    },
  });
  await Promise.resolve();
  assert.equal(settled, false);
  worker.emit('exit', 0);

  const db = await opening;
  assert.equal(settled, true);
  assert.equal(db.integrityCheck.status, 'passed');
});

test('startup awaits worker integrity verification without a main-thread quick_check', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-startup-worker-'));
  const filePath = path.join(directory, 'startup.sqlite');
  let db;
  const originalPragma = Database.prototype.pragma;
  let mainThreadQuickChecks = 0;
  Database.prototype.pragma = function guardedPragma(statement, ...args) {
    if (String(statement).toLowerCase().includes('quick_check')) {
      mainThreadQuickChecks += 1;
      throw new Error('quick_check must run in the maintenance worker');
    }
    return originalPragma.call(this, statement, ...args);
  };
  try {
    db = await NexusDatabase.open(filePath);
  } finally {
    Database.prototype.pragma = originalPragma;
  }
  t.after(async () => {
    await db?.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(db.integrityCheck.status, 'passed');
  assert.equal(db.integrityCheck.verified, true);
  assert.equal(mainThreadQuickChecks, 0);
});

test('diagnostic trends mark unavailable file samples instead of inventing size changes', (t) => {
  const db = freshDb(t);
  const diagnostics = db.maintenanceDiagnostics();

  assert.equal(diagnostics.databaseBytes, 0);
  assert.equal(diagnostics.walBytes, 0);
  assert.equal(diagnostics.availability.database, false);
  assert.equal(diagnostics.availability.wal, false);
  assert.equal(diagnostics.trend.databaseBytesDelta, null);
  assert.equal(diagnostics.trend.walBytesDelta, null);
});

test('worker cleanup preserves 24-hour sweep history and persistent records', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-worker-cleanup-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  const db = await NexusDatabase.open(filePath);
  const now = 1_700_000_000;
  t.after(async () => {
    await db.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db.db.prepare(
    'INSERT INTO processed_messages (message_id, chat_jid, processed_at) VALUES (?, ?, ?)',
  ).run('old-dedup', 'chat', now - 86401);
  db.db.prepare(
    'INSERT INTO processed_messages (message_id, chat_jid, processed_at) VALUES (?, ?, ?)',
  ).run('recent-dedup', 'chat', now);
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'INSIDE-GRACE', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - (26 * 60 * 60),
    observedAt: now - (24 * 60 * 60) - 1,
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'OBSERVED-BOUNDARY', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - (26 * 60 * 60),
    observedAt: now - (25 * 60 * 60),
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'SWEEP-BOUNDARY', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - (24 * 60 * 60),
    observedAt: now - (26 * 60 * 60),
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'OLD-HISTORY', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - (24 * 60 * 60) - 1,
    observedAt: now - (25 * 60 * 60) - 1,
  });
  db.individualSilences.set(GROUP, USER, { expiresAt: now - 1, moderatorJid: USER });
  db.individualSilences.set(GROUP, OTHER, { expiresAt: null, moderatorJid: USER });
  db.runes.recordEvent('old-rune', 'link', now - 86401);
  db.runes.recordEvent(`mercy:${GROUP}:${USER}`, 'link', now - 86401);
  db.profanity.claimEvent('old-profanity', now - 86401);
  db.profanity.claimEvent(`mercy:${GROUP}:${USER}`, now - 86401);
  db.addWarning(GROUP, USER, 'persistent warning', 'admin');
  db.creditBalance(USER, 125);
  db.recordActivity(USER, { groupJid: GROUP });

  const result = await db.runMaintenanceAsync({
    cleanup: true,
    cleanupNowSeconds: now,
  });

  assert.equal(result.ok, true);
  assert.equal(result.results.cleanup.ok, true);
  assert.equal(db.db.prepare(
    "SELECT COUNT(*) AS count FROM processed_messages WHERE message_id = 'old-dedup'",
  ).get().count, 0);
  assert.equal(db.db.prepare(
    "SELECT COUNT(*) AS count FROM processed_messages WHERE message_id = 'recent-dedup'",
  ).get().count, 1);
  assert.equal(db.db.prepare(
    `SELECT COUNT(*) AS count FROM message_history
     WHERE message_id IN ('INSIDE-GRACE', 'OBSERVED-BOUNDARY', 'SWEEP-BOUNDARY')`,
  ).get().count, 3);
  assert.equal(db.db.prepare(
    "SELECT COUNT(*) AS count FROM message_history WHERE message_id = 'OLD-HISTORY'",
  ).get().count, 0);
  assert.equal(db.individualSilences.getActive(GROUP, [USER], now), null);
  assert.equal(db.individualSilences.getActive(GROUP, [OTHER], now)?.expires_at, null);
  assert.equal(db.runes.hasEvent('old-rune', 'link'), false);
  assert.equal(db.runes.hasEvent(`mercy:${GROUP}:${USER}`, 'link'), true);
  assert.equal(db.profanity.hasEvent('old-profanity'), false);
  assert.equal(db.profanity.hasEvent(`mercy:${GROUP}:${USER}`), true);
  assert.equal(db.countWarnings(GROUP, USER), 1);
  assert.equal(db.getEconomy(USER).balance, 125);
  assert.equal(db.getUserStats(USER).messages >= 1, true);
});

test('bounded worker cleanup yields between batches for responsive application writes', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-worker-cleanup-concurrency-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  const cleanupTestSync = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3);
  const cleanupState = new Int32Array(cleanupTestSync);
  let applicationWrite = null;
  let applicationWriter;
  let applicationWriterExit;
  let applicationWriterReady;
  let resolveApplicationWriterReady;
  const synchronizationErrors = [];
  const writeDurationsMs = [];
  const activeTransactions = [];
  let eventLoopTurnDuringCleanup = false;
  const runner = new DatabaseMaintenanceRunner(filePath, {
    workerFactory: (url, options) => {
      const worker = new Worker(url, {
        ...options,
        workerData: { ...options.workerData, cleanupTestSync },
      });
      worker.on('error', (error) => { synchronizationErrors.push(error); });
      worker.on('message', (message) => {
        if (message?.type !== 'cleanup-transaction-active') return;
        activeTransactions.push(message.table);
        synchronizationErrors.push(Atomics.load(cleanupState, 0) === 1 && runner.active);
        setImmediate(() => {
          eventLoopTurnDuringCleanup = Atomics.load(cleanupState, 0) === 1 && runner.active;
          applicationWriter.postMessage({
            type: 'write-now',
            table: message.table,
          });
        });
      });
      return worker;
    },
  });
  applicationWrite = await NexusDatabase.open(filePath, { maintenanceRunner: runner });
  const now = 1_700_100_000;
  const insertProcessed = applicationWrite.db.prepare(
    'INSERT INTO processed_messages (message_id, chat_jid, processed_at) VALUES (?, ?, ?)',
  );
  applicationWrite.db.transaction(() => {
    for (let index = 0; index < 10_000; index += 1) {
      insertProcessed.run(`expired-${index}`, 'chat', now - 86401);
    }
  })();
  for (let index = 0; index < 101; index += 1) {
    applicationWrite.messageHistory.index({
      groupJid: GROUP,
      senderJid: USER,
      key: { id: `expired-history-${index}`, remoteJid: GROUP, participant: USER },
      messageTimestamp: now - (26 * 60 * 60),
      observedAt: now - (26 * 60 * 60),
    });
    applicationWrite.individualSilences.set(
      GROUP,
      `expired-silence-${index}@s.whatsapp.net`,
      { expiresAt: now - 1, moderatorJid: USER },
    );
    applicationWrite.runes.recordEvent(`expired-rune-${index}`, 'link', now - 86401);
    applicationWrite.profanity.claimEvent(`expired-profanity-${index}`, now - 86401);
  }
  applicationWrite.db.exec(`
    CREATE TRIGGER cleanup_test_sync_processed_messages
    AFTER DELETE ON processed_messages
    WHEN OLD.message_id = 'expired-0'
    BEGIN
      SELECT cleanup_test_sync('processedMessages');
    END;
  `);
  applicationWriterReady = new Promise((resolve) => {
    resolveApplicationWriterReady = resolve;
  });
  applicationWriter = new Worker(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { performance } from 'node:perf_hooks';
    import Database from 'better-sqlite3';
    const db = new Database(workerData.filePath, { timeout: 5000 });
    parentPort.postMessage({ type: 'application-write-ready' });
    parentPort.on('message', (message) => {
      if (message?.type !== 'write-now') return;
      const started = performance.now();
      parentPort.postMessage({
        type: 'application-write-attempt',
        table: message.table,
      });
      try {
        db.prepare(
          'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
        ).run(
          'concurrency-test-' + message.table,
          'written',
          Math.floor(Date.now() / 1000),
        );
        parentPort.postMessage({
          type: 'application-write-complete',
          durationMs: performance.now() - started,
        });
      } catch (error) {
        parentPort.postMessage({
          type: 'application-write-failed',
          message: error.message,
        });
      } finally {
        db.close();
        parentPort.close();
      }
    });
  `, {
    eval: true,
    type: 'module',
    workerData: {
      filePath: applicationWrite.filePath,
    },
  });
  applicationWriterExit = new Promise((resolve) => {
    applicationWriter.once('exit', resolve);
  });
  applicationWriter.on('message', (message) => {
    if (message?.type === 'application-write-ready') {
      resolveApplicationWriterReady();
    } else if (message?.type === 'application-write-attempt') {
      synchronizationErrors.push(
        Atomics.load(cleanupState, 0) === 1 && runner.active,
      );
      Atomics.store(cleanupState, 1, 1);
      Atomics.notify(cleanupState, 1);
    } else if (message?.type === 'application-write-complete') {
      writeDurationsMs.push(message.durationMs);
    } else if (message?.type === 'application-write-failed') {
      synchronizationErrors.push(new Error(message.message));
      Atomics.store(cleanupState, 1, 1);
      Atomics.notify(cleanupState, 1);
    }
  });
  applicationWriter.on('error', (error) => {
    synchronizationErrors.push(error);
    Atomics.store(cleanupState, 1, 1);
    Atomics.notify(cleanupState, 1);
    resolveApplicationWriterReady();
  });
  await applicationWriterReady;
  t.after(async () => {
    await applicationWriter.terminate();
    await applicationWrite.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const result = await applicationWrite.runMaintenanceAsync({
    cleanup: true,
    cleanupNowSeconds: now,
  });
  await applicationWriterExit;

  assert.equal(result.ok, true);
  assert.equal(result.results.cleanup.ok, true);
  assert.equal(result.results.cleanup.batchLimitPerTable, 100);
  assert.equal(result.results.cleanup.processedMessages, 100);
  assert.equal(result.results.cleanup.messageHistory, 100);
  assert.equal(result.results.cleanup.individualSilences, 100);
  assert.equal(result.results.cleanup.runeEvents, 100);
  assert.equal(result.results.cleanup.profanityEvents, 100);
  assert.equal(result.results.cleanup.batches.processedMessages.hasMore, true);
  assert.equal(result.results.cleanup.batches.messageHistory.hasMore, true);
  assert.equal(result.results.cleanup.batches.individualSilences.hasMore, true);
  assert.equal(result.results.cleanup.batches.runeEvents.hasMore, true);
  assert.equal(result.results.cleanup.batches.profanityEvents.hasMore, true);
  assert.deepEqual(activeTransactions, ['processedMessages']);
  assert.deepEqual(synchronizationErrors, [true, true]);
  assert.equal(eventLoopTurnDuringCleanup, true);
  assert.equal(writeDurationsMs.length, 1);
  assert.ok(writeDurationsMs[0] < 1000, `application write took ${writeDurationsMs[0]}ms`);
  assert.equal(applicationWrite.db.prepare(
    'SELECT value FROM settings WHERE key = ?',
  ).get('concurrency-test-processedMessages').value, 'written');
  assert.equal(
    applicationWrite.db.prepare('SELECT COUNT(*) AS count FROM processed_messages').get().count,
    9900,
  );
  assert.equal(
    applicationWrite.db.prepare('SELECT COUNT(*) AS count FROM message_history').get().count,
    1,
  );
  assert.equal(
    applicationWrite.db.prepare('SELECT COUNT(*) AS count FROM individual_silences').get().count,
    1,
  );
  assert.equal(
    applicationWrite.db.prepare('SELECT COUNT(*) AS count FROM rune_events').get().count,
    1,
  );
  assert.equal(
    applicationWrite.db.prepare('SELECT COUNT(*) AS count FROM profanity_events').get().count,
    1,
  );
  const nextRun = await applicationWrite.runMaintenanceAsync({
    cleanup: true,
    cleanupNowSeconds: now,
  });
  assert.equal(nextRun.ok, true);
  assert.equal(nextRun.results.cleanup.processedMessages, 100);
  assert.equal(nextRun.results.cleanup.batches.processedMessages.hasMore, true);
  for (const category of [
    'messageHistory',
    'individualSilences',
    'runeEvents',
    'profanityEvents',
  ]) {
    assert.equal(nextRun.results.cleanup[category], 1);
    assert.equal(nextRun.results.cleanup.batches[category].hasMore, false);
  }
});

test('missing database file diagnostics remain unavailable', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-missing-diagnostics-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  const db = new NexusDatabase(filePath);
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  fs.renameSync(filePath, `${filePath}.moved`);
  const diagnostics = db.maintenanceDiagnostics();
  assert.equal(diagnostics.availability.database, false);
  assert.equal(diagnostics.databaseBytes, 0);
  assert.equal(diagnostics.trend.databaseBytesDelta, null);
});

test('missing worker integrity results remain unavailable rather than healthy', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-missing-result-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  const db = new NexusDatabase(filePath);
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  db.maintenanceRunner.run = async () => ({ ok: true, results: {} });

  const result = await db.runMaintenanceAsync({ quickCheck: true });

  assert.equal(result.ok, true);
  assert.equal(result.results.quickCheck.ok, false);
  assert.equal(result.results.quickCheck.status, 'unavailable');
  assert.equal(db.integrityCheck.ok, false);
  assert.equal(db.integrityCheck.verified, false);
  assert.equal(db.maintenanceHistory.at(-1).name, 'quick_check');
  assert.equal(db.maintenanceHistory.at(-1).ok, false);
});

test('file-backed maintenance runs in an isolated worker and keeps samples bounded', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-worker-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(async () => {
    await db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db.db.pragma('journal_mode = DELETE');
  db.db.exec('BEGIN EXCLUSIVE');
  const order = [];
  const maintenance = db.runMaintenanceAsync({
    quickCheck: true,
    checkpoint: true,
    diagnostics: true,
  }).then((result) => {
    order.push('maintenance');
    return result;
  });
  const eventLoopTurn = new Promise((resolve, reject) => {
    setImmediate(() => {
      order.push('event-loop');
      try {
        assert.equal(db.maintenanceRunner.active, true);
        db.db.exec('ROLLBACK');
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  let result;
  try {
    await eventLoopTurn;
    result = await maintenance;
  } finally {
    try {
      db.db.exec('ROLLBACK');
    } catch {
      // The event-loop turn already released the fixture lock.
    }
  }

  assert.deepEqual(order, ['event-loop', 'maintenance']);
  assert.equal(result.ok, true);
  assert.equal(result.results.quickCheck.ok, true);
  assert.equal(result.results.quickCheck.verified, true);
  assert.equal(result.results.checkpoint.mode, 'PASSIVE');
  assert.equal(result.results.diagnostics.ok, true);
  assert.ok(result.results.diagnostics.databaseBytes > 0);
  assert.ok(Number.isFinite(result.results.diagnostics.walBytes));
  assert.ok(Number.isFinite(result.results.diagnostics.sampledAt));
  assert.equal(db.maintenanceSamples.length, 1);
  assert.equal(db.maintenanceRunner.active, false);
  assert.equal(db.ping(), true);
});

test('maintenance worker reports lock contention and can be stopped before database close', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-lock-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(async () => {
    await db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db.db.pragma('journal_mode = DELETE');
  db.db.exec('BEGIN EXCLUSIVE');
  try {
    const result = await db.runMaintenanceAsync(
      { quickCheck: true },
      { busyTimeoutMs: 50, timeoutMs: 1500 },
    );
    const workerError = result.error || result.results?.quickCheck?.error;
    assert.match(workerError?.code || '', /BUSY|LOCKED/);
    assert.equal(db.integrityCheck.ok, false);
    assert.equal(db.integrityCheck.status, 'unavailable');
    assert.equal(db.integrityCheck.verified, false);
    assert.equal(db.ping(), true);
  } finally {
    db.db.exec('ROLLBACK');
  }

  db.db.exec('BEGIN EXCLUSIVE');
  const pending = db.runMaintenanceAsync(
    { quickCheck: true },
    { busyTimeoutMs: 5000, timeoutMs: 10000 },
  );
  assert.equal(db.maintenanceRunner.active, true);
  await db.stopMaintenance();
  const stopped = await pending;
  db.db.exec('ROLLBACK');

  assert.equal(stopped.cancelled, true);
  assert.equal(db.maintenanceRunner.active, false);
  assert.equal(db.ping(), true);
});

test('maintenance worker timeout is explicit and leaves no worker or app-connection damage', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-timeout-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(async () => {
    await db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const result = await db.runMaintenanceAsync(
    { quickCheck: true },
    { timeoutMs: 1 },
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'MAINTENANCE_TIMEOUT');
  assert.equal(db.maintenanceRunner.active, false);
  assert.equal(db.integrityCheck.status, 'unavailable');
  assert.equal(db.ping(), true);
});

test('worker termination rejection keeps admission closed until an exit event confirms termination', async () => {
  let worker;
  const runner = new DatabaseMaintenanceRunner('/tmp/nexus-maintenance-test.sqlite', {
    terminationTimeoutMs: 10,
    workerFactory: () => {
      worker = new EventEmitter();
      worker.terminate = () => Promise.reject(new Error('termination rejected'));
      return worker;
    },
  });
  let settlements = 0;
  const pending = runner.run({ quickCheck: true }, { timeoutMs: 1000 });
  pending.then(() => { settlements += 1; });

  await assert.rejects(runner.stop(), { code: 'MAINTENANCE_TERMINATION_UNCONFIRMED' });
  const result = await pending;
  assert.equal(result.terminationUnconfirmed, true);
  assert.equal(result.terminationError.message, 'termination rejected');
  assert.equal(runner.active, true);
  assert.equal((await runner.run({ diagnostics: true })).busy, true);

  worker.emit('message', { ok: true, results: { quickCheck: { ok: true } } });
  worker.emit('exit', 0);
  worker.emit('exit', 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.active, false);
  assert.equal(settlements, 1);
});

test('worker nonzero exits and worker errors are reported as failures', async () => {
  let nonzeroWorker;
  const nonzeroRunner = new DatabaseMaintenanceRunner('/tmp/nexus-maintenance-nonzero.sqlite', {
    workerFactory: () => {
      nonzeroWorker = new EventEmitter();
      nonzeroWorker.terminate = () => Promise.resolve(1);
      queueMicrotask(() => {
        nonzeroWorker.emit('message', { ok: true, results: { quickCheck: { ok: true } } });
        nonzeroWorker.emit('exit', 7);
      });
      return nonzeroWorker;
    },
  });
  const nonzero = await nonzeroRunner.run({ quickCheck: true });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.error.code, 'MAINTENANCE_WORKER_EXIT_NONZERO');

  let failedWorker;
  const failedRunner = new DatabaseMaintenanceRunner('/tmp/nexus-maintenance-error.sqlite', {
    workerFactory: () => {
      failedWorker = new EventEmitter();
      failedWorker.terminate = () => {
        queueMicrotask(() => failedWorker.emit('exit', 1));
        return Promise.resolve(1);
      };
      queueMicrotask(() => failedWorker.emit('error', new Error('worker protocol failure')));
      return failedWorker;
    },
  });
  const failed = await failedRunner.run({ quickCheck: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.message, 'worker protocol failure');
});

test('database close preserves its connection while worker termination remains unconfirmed', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-unconfirmed-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let firstWorker;
  const runner = new DatabaseMaintenanceRunner(filePath, {
    terminationTimeoutMs: 10,
    workerFactory: (_url, { workerData }) => {
      const worker = new EventEmitter();
      if (workerData.tasks.quickCheck) {
        firstWorker = worker;
        worker.terminate = () => Promise.reject(new Error('cannot confirm termination'));
      } else {
        worker.terminate = () => {
          queueMicrotask(() => worker.emit('exit', 0));
          return Promise.resolve(0);
        };
        queueMicrotask(() => {
          worker.emit('message', {
            ok: true,
            results: {
              shutdownCheckpoint: {
                ok: false,
                status: 'failed',
                mode: 'TRUNCATE',
                error: { code: 'SQLITE_BUSY', message: 'checkpoint busy' },
              },
            },
          });
          worker.emit('exit', 0);
        });
      }
      return worker;
    },
  });
  const db = new NexusDatabase(filePath, { maintenanceRunner: runner });
  t.after(async () => {
    await db.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const maintenance = db.runMaintenanceAsync({ quickCheck: true }, { timeoutMs: 1000 });
  await assert.rejects(db.closeAsync(), { code: 'MAINTENANCE_TERMINATION_UNCONFIRMED' });
  assert.equal(db.db.open, true);
  assert.equal(runner.active, true);
  const cancelled = await maintenance;
  assert.equal(cancelled.terminationUnconfirmed, true);

  firstWorker.emit('exit', 0);
  await new Promise((resolve) => setImmediate(resolve));
  const closed = await db.closeAsync();
  assert.equal(closed.closed, true);
  assert.equal(closed.ok, false);
  assert.equal(closed.checkpoint.status, 'failed');
  assert.equal(db.db.open, false);
});

test('process shutdown does not release the lock or exit on unconfirmed worker termination', async () => {
  const calls = [];
  const result = await runShutdownOperations({
    signal: 'SIGTERM',
    closeDatabase() {
      const error = new Error('worker may still be using the database');
      error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
      throw error;
    },
    releaseLock() { calls.push('lock'); },
    logger: { info() {}, error() {}, warn() {} },
    exit() { calls.push('exit'); },
  });

  assert.equal(result.shutdownAborted, true);
  assert.deepEqual(calls, []);
});

test('shutdown checkpoint runs in the worker and reports checkpoint failure accurately', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-shutdown-checkpoint-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(async () => {
    await db?.closeAsync();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const originalPragma = db.db.pragma.bind(db.db);
  db.db.pragma = (statement, ...args) => {
    if (String(statement).toLowerCase().includes('wal_checkpoint')) {
      throw new Error('shutdown checkpoint must not run on the application connection');
    }
    return originalPragma(statement, ...args);
  };
  const closed = await db.closeAsync();

  assert.equal(closed.closed, true);
  assert.equal(closed.ok, true);
  assert.equal(closed.checkpoint.mode, 'TRUNCATE');
  assert.equal(closed.checkpoint.status, 'completed');
  assert.equal(db.db.open, false);
  db = null;
});

test('database close waits for an active worker to stop before closing its connection', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-maintenance-close-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(async () => {
    await db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const pending = db.runMaintenanceAsync(
    { quickCheck: true },
    { timeoutMs: 10_000 },
  );
  assert.equal(db.maintenanceRunner.active, true);
  const closing = db.close();
  assert.equal(typeof closing?.then, 'function');

  const result = await pending;
  await closing;
  assert.equal(result.cancelled, true);
  assert.equal(db.maintenanceRunner.active, false);
  assert.equal(db.db.open, false);
});

test('individual silences support indefinite and temporary records per group', (t) => {
  const db = freshDb(t);
  const now = Math.floor(Date.now() / 1000);
  const secondGroup = '120363000000000001@g.us';

  const indefinite = db.individualSilences.set(GROUP, USER, {
    moderatorJid: 'admin@s.whatsapp.net',
  });
  assert.equal(indefinite.expires_at, null);
  assert.equal(indefinite.moderator_jid, 'admin@s.whatsapp.net');
  assert.deepEqual(db.individualSilences.getActive(GROUP, [USER]), indefinite);

  const temporary = db.individualSilences.set(secondGroup, USER, {
    expiresAt: now + 60,
    moderatorJid: 'other-admin@s.whatsapp.net',
  });
  assert.equal(temporary.expires_at, now + 60);
  assert.equal(db.individualSilences.getActive(GROUP, [USER]).expires_at, null);
  assert.equal(db.individualSilences.getActive(secondGroup, [USER], now + 59).expires_at, now + 60);
  assert.equal(db.individualSilences.getActive(secondGroup, [USER], now + 60), null);
});

test('individual silence pruning removes only expired temporary records', (t) => {
  const db = freshDb(t);
  const now = Math.floor(Date.now() / 1000);
  const secondGroup = '120363000000000001@g.us';
  const thirdGroup = '120363000000000002@g.us';
  const fourthGroup = '120363000000000003@g.us';

  db.individualSilences.set(GROUP, USER, { moderatorJid: 'admin@s.whatsapp.net' });
  db.individualSilences.set(secondGroup, USER, {
    expiresAt: now - 1,
    moderatorJid: 'admin@s.whatsapp.net',
  });
  db.individualSilences.set(thirdGroup, USER, {
    expiresAt: now,
    moderatorJid: 'admin@s.whatsapp.net',
  });
  db.individualSilences.set(fourthGroup, USER, {
    expiresAt: now + 1,
    moderatorJid: 'admin@s.whatsapp.net',
  });

  assert.equal(db.individualSilences.pruneExpired(now), 2);
  assert.equal(db.db.prepare(
    'SELECT expires_at FROM individual_silences WHERE group_jid = ?',
  ).get(GROUP).expires_at, null);
  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM individual_silences WHERE group_jid = ?',
  ).get(fourthGroup).count, 1);
  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM individual_silences WHERE group_jid IN (?, ?)',
  ).get(secondGroup, thirdGroup).count, 0);
});

test('individual silence upserts and removal are scoped to one group and user', (t) => {
  const db = freshDb(t);
  const secondGroup = '120363000000000001@g.us';
  const now = Math.floor(Date.now() / 1000);

  db.individualSilences.set(GROUP, USER, {
    moderatorJid: 'admin@s.whatsapp.net',
  });
  const updated = db.individualSilences.set(GROUP, USER, {
    expiresAt: now + 120,
    moderatorJid: 'second-admin@s.whatsapp.net',
  });
  db.individualSilences.set(secondGroup, USER, {
    moderatorJid: 'admin@s.whatsapp.net',
  });

  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM individual_silences').get().count, 2);
  assert.equal(updated.expires_at, now + 120);
  assert.equal(updated.moderator_jid, 'second-admin@s.whatsapp.net');
  assert.equal(db.individualSilences.remove(GROUP, USER), 1);
  assert.equal(db.individualSilences.getActive(GROUP, [USER]), null);
  assert.ok(db.individualSilences.getActive(secondGroup, [USER]));
  assert.equal(db.individualSilences.remove(GROUP, USER), 0);

  db.individualSilences.set(GROUP, USER, {
    expiresAt: now - 1,
    moderatorJid: 'admin@s.whatsapp.net',
  });
  assert.equal(db.individualSilences.remove(GROUP, USER), 0);
  assert.equal(
    db.db.prepare(
      'SELECT COUNT(*) AS count FROM individual_silences WHERE group_jid = ? AND user_jid = ?',
    ).get(GROUP, USER).count,
    0,
  );
});

test('individual silences survive closing and reopening the database', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-individual-silence-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = null;
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db = new NexusDatabase(filePath);
  const now = Math.floor(Date.now() / 1000);
  db.individualSilences.set(GROUP, USER, {
    expiresAt: now + 300,
    moderatorJid: 'admin@s.whatsapp.net',
  });
  db.close();

  db = new NexusDatabase(filePath);
  const persisted = db.individualSilences.getActive(GROUP, [USER]);
  assert.equal(persisted.expires_at, now + 300);
  assert.equal(persisted.moderator_jid, 'admin@s.whatsapp.net');
});

test('stats and audit records reflect the current database', (t) => {
  const db = freshDb(t);
  db.ensureGroup(GROUP, 'Domain');
  db.recordActivity(USER, { groupJid: GROUP, isCommand: true });
  db.addWarning(GROUP, USER, 'reason', 'admin@s.whatsapp.net');
  db.addOperator(OTHER, 'owner@s.whatsapp.net');
  const stats = db.stats();
  assert.equal(stats.groups, 1);
  assert.equal(stats.users, 1);
  assert.equal(stats.messages, 0);
  assert.equal(stats.commands, 1);
  assert.equal(stats.warnings, 1);
  assert.equal(stats.operators, 1);
  db.logAudit('owner@s.whatsapp.net', 'test', USER, 'details');
});

test('quiz_cycles is created and stores remaining decks per user and kind', (t) => {
  const db = freshDb(t);
  const columns = db.db.prepare('PRAGMA table_info(quiz_cycles)').all().map((column) => column.name);
  assert.deepEqual(columns, ['user_jid', 'kind', 'remaining', 'updated_at']);
  const pk = db.db.prepare('PRAGMA table_info(quiz_cycles)').all().filter((column) => column.pk > 0);
  assert.deepEqual(
    pk.map((column) => column.name),
    ['user_jid', 'kind'],
  );

  const bank = [
    { prompt: 'One?', answers: ['1'], display: '1' },
    { prompt: 'Two?', answers: ['2'], display: '2' },
  ];
  const first = db.quizHistory.takeNext(USER, 'trivia', bank, () => 0);
  assert.ok(first.prompt);
  assert.equal(db.quizHistory.getRemaining(USER, 'trivia').length, 1);
  assert.deepEqual(db.quizHistory.getRemaining(USER, 'riddle'), []);
  assert.deepEqual(db.quizHistory.getRemaining(OTHER, 'trivia'), []);
  QuizHistoryStore.ensureSchema(db.db);
  assert.equal(db.quizHistory.getRemaining(USER, 'trivia').length, 1);
});
