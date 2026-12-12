import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

function serializeError(error) {
  return {
    code: error?.code || null,
    message: error instanceof Error ? error.message : String(error),
  };
}

function fileSize(filePath) {
  try {
    return { bytes: fs.statSync(filePath).size, available: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { bytes: 0, available: false };
    throw error;
  }
}

function scalar(db, sql) {
  const row = db.prepare(sql).get();
  const value = Object.values(row || {}).find((entry) => typeof entry === 'number');
  return Number(value || 0);
}

function runQuickCheck(db) {
  const started = performance.now();
  try {
    const rows = db.pragma('quick_check');
    const allMessages = rows
      .map((row) => String(row.quick_check || '').trim())
      .filter(Boolean);
    const ok = allMessages.length === 1 && allMessages[0].toLowerCase() === 'ok';
    return {
      ok,
      status: ok ? 'passed' : 'failed',
      verified: true,
      messageCount: allMessages.length,
      messages: allMessages.slice(0, 20),
      durationMs: Math.max(0, performance.now() - started),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'unavailable',
      verified: false,
      messages: [],
      error: serializeError(error),
      durationMs: Math.max(0, performance.now() - started),
    };
  }
}

function runPassiveCheckpoint(db) {
  const started = performance.now();
  try {
    const row = db.pragma('wal_checkpoint(PASSIVE)')?.[0] || {};
    return {
      ok: true,
      status: 'completed',
      busy: Number(row.busy || 0),
      log: Number(row.log || 0),
      checkpointed: Number(row.checkpointed || 0),
      mode: 'PASSIVE',
      durationMs: Math.max(0, performance.now() - started),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'failed',
      error: serializeError(error),
      durationMs: Math.max(0, performance.now() - started),
    };
  }
}

function runShutdownCheckpoint(db) {
  const started = performance.now();
  try {
    const row = db.pragma('wal_checkpoint(TRUNCATE)')?.[0] || {};
    return {
      ok: Number(row.busy || 0) === 0,
      status: Number(row.busy || 0) === 0 ? 'completed' : 'busy',
      busy: Number(row.busy || 0),
      log: Number(row.log || 0),
      checkpointed: Number(row.checkpointed || 0),
      mode: 'TRUNCATE',
      durationMs: Math.max(0, performance.now() - started),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'failed',
      error: serializeError(error),
      durationMs: Math.max(0, performance.now() - started),
    };
  }
}

function runDiagnostics(db, filePath) {
  const started = performance.now();
  try {
    const database = fileSize(filePath);
    const wal = fileSize(`${filePath}-wal`);
    const shm = fileSize(`${filePath}-shm`);
    return {
      ok: true,
      status: 'completed',
      sampledAt: Date.now(),
      databaseBytes: database.bytes,
      walBytes: wal.bytes,
      shmBytes: shm.bytes,
      availability: {
        database: database.available,
        wal: wal.available,
        shm: shm.available,
      },
      pageCount: scalar(db, 'PRAGMA page_count'),
      pageSize: scalar(db, 'PRAGMA page_size'),
      freelistCount: scalar(db, 'PRAGMA freelist_count'),
      durationMs: Math.max(0, performance.now() - started),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'failed',
      error: serializeError(error),
      durationMs: Math.max(0, performance.now() - started),
    };
  }
}

const CLEANUP_BATCH_LIMIT = 100;

function waitForWorkerMessage(expectedType) {
  return new Promise((resolve) => {
    const onMessage = (message) => {
      if (message?.type !== expectedType) return;
      parentPort.off('message', onMessage);
      resolve();
    };
    parentPort.on('message', onMessage);
  });
}

async function deleteBatch(db, {
  table,
  predicate,
  params,
  orderBy,
}) {
  const changes = db.transaction(() => db.prepare(
    `DELETE FROM ${table}
     WHERE rowid IN (
       SELECT rowid FROM ${table}
       WHERE ${predicate}
       ORDER BY ${orderBy}
       LIMIT ?
     )`,
  ).run(...params, CLEANUP_BATCH_LIMIT).changes)();
  const hasMore = Boolean(db.prepare(
    `SELECT 1 AS pending FROM ${table} WHERE ${predicate} LIMIT 1`,
  ).get(...params));
  return { changes, hasMore };
}

async function runCleanup(db, nowSeconds) {
  const started = performance.now();
  const parsedNow = Number(nowSeconds);
  const now = Number.isSafeInteger(parsedNow)
    ? parsedNow
    : Math.floor(Date.now() / 1000);
  const steps = [
    {
      name: 'processedMessages',
      table: 'processed_messages',
      predicate: 'processed_at < ?',
      params: [now - 86400],
      orderBy: 'processed_at, rowid',
    },
    {
      name: 'messageHistory',
      table: 'message_history',
      predicate: 'observed_at < ? AND message_timestamp < ?',
      params: [now - (25 * 60 * 60), now - (24 * 60 * 60)],
      orderBy: 'observed_at, message_timestamp, rowid',
    },
    {
      name: 'individualSilences',
      table: 'individual_silences',
      predicate: 'expires_at IS NOT NULL AND expires_at <= ?',
      params: [now],
      orderBy: 'expires_at, rowid',
    },
    {
      name: 'runeEvents',
      table: 'rune_events',
      predicate: "processed_at < ? AND event_id NOT LIKE 'mercy:%'",
      params: [now - 86400],
      orderBy: 'processed_at, event_id, rune',
    },
    {
      name: 'profanityEvents',
      table: 'profanity_events',
      predicate: "processed_at < ? AND event_id NOT LIKE 'mercy:%'",
      params: [now - 86400],
      orderBy: 'processed_at, event_id',
    },
  ];
  const results = {
    ok: true,
    status: 'completed',
    batchLimitPerTable: CLEANUP_BATCH_LIMIT,
    batches: {},
    errors: [],
  };
  for (const step of steps) {
    try {
      const batch = await deleteBatch(db, step);
      results[step.name] = batch.changes;
      results.batches[step.name] = batch;
    } catch (error) {
      results.ok = false;
      results.status = 'partial';
      results.batches[step.name] = {
        ok: false,
        error: serializeError(error),
      };
      results.errors.push({
        table: step.name,
        ...serializeError(error),
      });
    }
    if (results.errors.length) {
      results.error = {
        code: 'CLEANUP_BATCH_FAILED',
        message: results.errors.map((error) => `${error.table}: ${error.message}`).join('; '),
      };
    }
    parentPort.postMessage({
      type: 'cleanup-progress',
      table: step.name,
      deleted: results[step.name] || 0,
    });
    await waitForWorkerMessage('continue-cleanup');
  }
  results.durationMs = Math.max(0, performance.now() - started);
  return results;
}

async function runWorker() {
  let connection = null;
  let response;
  try {
    const busyTimeoutMs = Math.max(1, Math.min(Number(workerData.busyTimeoutMs) || 5000, 30_000));
    connection = new Database(workerData.filePath, {
      fileMustExist: true,
      timeout: busyTimeoutMs,
    });
    connection.pragma(`busy_timeout = ${busyTimeoutMs}`);
    connection.pragma('foreign_keys = ON');
    if (workerData.cleanupTestSync instanceof SharedArrayBuffer) {
      const cleanupTestSync = new Int32Array(workerData.cleanupTestSync);
      connection.function('cleanup_test_sync', (table) => {
        Atomics.store(cleanupTestSync, 0, 1);
        parentPort.postMessage({ type: 'cleanup-transaction-active', table });
        Atomics.wait(cleanupTestSync, 1, 0);
        Atomics.store(cleanupTestSync, 0, 0);
        Atomics.store(cleanupTestSync, 1, 0);
        return 0;
      });
    }
    parentPort.postMessage({ type: 'ready' });
    await waitForWorkerMessage('start-maintenance');

    const results = {};
    if (workerData.tasks.quickCheck) results.quickCheck = runQuickCheck(connection);
    if (workerData.tasks.checkpoint) results.checkpoint = runPassiveCheckpoint(connection);
    if (workerData.tasks.shutdownCheckpoint) {
      results.shutdownCheckpoint = runShutdownCheckpoint(connection);
    }
    if (workerData.tasks.diagnostics) results.diagnostics = runDiagnostics(connection, workerData.filePath);
    if (workerData.tasks.cleanup) {
      results.cleanup = await runCleanup(connection, workerData.tasks.cleanupNowSeconds);
    }
    response = { ok: true, results };
  } catch (error) {
    response = { ok: false, error: serializeError(error) };
  } finally {
    try {
      connection?.close();
    } catch (error) {
      response = {
        ...response,
        ok: false,
        error: {
          code: 'MAINTENANCE_CONNECTION_CLOSE_FAILED',
          message: `Maintenance connection close failed: ${error.message}`,
        },
        closeError: serializeError(error),
      };
    }
  }
  parentPort.postMessage(response);
  parentPort.close();
}

void runWorker();
