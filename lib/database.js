import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { nowSeconds } from './helpers.js';
import { EconomyStore } from './economy.js';
import { QuizHistoryStore } from './games/quiz-history.js';
import { RuneStore } from './runes.js';
import { ProfanityStore } from './profanity.js';
import { IndividualSilenceStore } from './individual-silence.js';
import { MessageHistoryStore } from './message-history.js';
import { DatabaseMaintenanceRunner } from './database-maintenance.js';
import { ProtectionStore } from './protection.js';

export const MALICE_SETTING_KEY = 'malice_enabled';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  jid TEXT PRIMARY KEY,
  name TEXT,
  prefix TEXT,
  welcome_enabled INTEGER NOT NULL DEFAULT 0,
  welcome_text TEXT,
  goodbye_enabled INTEGER NOT NULL DEFAULT 0,
  goodbye_text TEXT,
  rules TEXT,
  antilink INTEGER NOT NULL DEFAULT 0,
  profanity INTEGER NOT NULL DEFAULT 0,
  profanity_mode TEXT NOT NULL DEFAULT 'grace',
  profanity_punishment TEXT NOT NULL DEFAULT 'kick',
  antispam INTEGER NOT NULL DEFAULT 0,
  sealed INTEGER NOT NULL DEFAULT 0,
  max_warnings INTEGER NOT NULL DEFAULT 3,
  member_add_mode TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS warnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  reason TEXT NOT NULL,
  issued_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_warnings_group_user ON warnings(group_jid, user_jid);
CREATE INDEX IF NOT EXISTS idx_warnings_group_created ON warnings(group_jid, created_at);

CREATE TABLE IF NOT EXISTS moderation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  action TEXT NOT NULL,
  target_jid TEXT,
  actor_jid TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moderation_group_created ON moderation(group_jid, created_at);

CREATE TABLE IF NOT EXISTS operators (
  user_jid TEXT PRIMARY KEY,
  added_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS global_bans (
  user_jid TEXT PRIMARY KEY,
  reason TEXT,
  banned_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_bans (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  reason TEXT,
  banned_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_jid, user_jid)
);

CREATE TABLE IF NOT EXISTS group_allies (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  added_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_jid, user_jid)
);

CREATE TABLE IF NOT EXISTS users (
  user_jid TEXT PRIMARY KEY,
  messages INTEGER NOT NULL DEFAULT 0,
  commands INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_activity (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  commands INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (group_jid, user_jid)
);

CREATE TABLE IF NOT EXISTS economy (
  user_jid TEXT PRIMARY KEY,
  balance INTEGER NOT NULL DEFAULT 0,
  bank_balance INTEGER NOT NULL DEFAULT 0,
  last_daily INTEGER NOT NULL DEFAULT 0,
  last_work INTEGER NOT NULL DEFAULT 0,
  last_mine INTEGER NOT NULL DEFAULT 0,
  last_rob INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_processed_at ON processed_messages(processed_at);

CREATE TABLE IF NOT EXISTS confessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_jid TEXT,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_cycles (
  user_jid TEXT NOT NULL,
  kind TEXT NOT NULL,
  remaining TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_jid, kind)
);
`;

const GROUP_FIELDS = new Set([
  'name',
  'prefix',
  'welcome_enabled',
  'welcome_text',
  'goodbye_enabled',
  'goodbye_text',
  'rules',
  'antilink',
  'profanity',
  'profanity_mode',
  'profanity_punishment',
  'antispam',
  'sealed',
  'max_warnings',
  'member_add_mode',
]);
const MAINTENANCE_HISTORY_LIMIT = 48;
const MAINTENANCE_SAMPLE_LIMIT = 48;

function serializeError(error) {
  return {
    code: error?.code || null,
    message: error instanceof Error ? error.message : String(error),
  };
}

export class NexusDatabase {
  constructor(filePath = ':memory:', { maintenanceRunner } = {}) {
    this.filePath = filePath;
    this.maintenanceHistory = [];
    this.maintenanceSamples = [];
    this.lastMaintenanceDiagnostics = null;
    this.maintenanceRunner = maintenanceRunner || new DatabaseMaintenanceRunner(filePath);
    this.closePromise = null;
    this.closing = false;
    if (filePath !== ':memory:') {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.db = new Database(filePath);
    if (filePath !== ':memory:') {
      this.db.pragma('journal_mode = WAL');
    }
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    EconomyStore.ensureSchema(this.db);
    QuizHistoryStore.ensureSchema(this.db);
    RuneStore.ensureSchema(this.db);
    ProfanityStore.ensureSchema(this.db);
    IndividualSilenceStore.ensureSchema(this.db);
    MessageHistoryStore.ensureSchema(this.db);
    ProtectionStore.ensureSchema(this.db);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_individual_silences_expires
        ON individual_silences(expires_at);
      CREATE INDEX IF NOT EXISTS idx_message_history_cleanup
        ON message_history(observed_at, message_timestamp);
      CREATE INDEX IF NOT EXISTS idx_rune_events_cleanup
        ON rune_events(processed_at, event_id, rune)
        WHERE event_id NOT LIKE 'mercy:%';
      CREATE INDEX IF NOT EXISTS idx_profanity_events_cleanup
        ON profanity_events(processed_at, event_id)
        WHERE event_id NOT LIKE 'mercy:%';
    `);
    this.economy = new EconomyStore({
      db: this.db,
      now: nowSeconds,
      transaction: (fn) => this.transaction(fn),
    });
    this.quizHistory = new QuizHistoryStore({
      db: this.db,
      now: nowSeconds,
      transaction: (fn) => this.transaction(fn),
    });
    this.runes = new RuneStore({
      db: this.db,
      now: nowSeconds,
      transaction: (fn) => this.transaction(fn),
    });
    this.profanity = new ProfanityStore({
      db: this.db,
      now: nowSeconds,
      transaction: (fn) => this.transaction(fn),
    });
    this.individualSilences = new IndividualSilenceStore({
      db: this.db,
      now: nowSeconds,
    });
    this.messageHistory = new MessageHistoryStore({
      db: this.db,
      now: nowSeconds,
    });
    this.protection = new ProtectionStore({ db: this.db, now: nowSeconds });
    this.integrityCheck = {
      ok: false,
      status: 'unavailable',
      verified: false,
      messages: [],
      error: {
        code: 'INTEGRITY_CHECK_NOT_RUN',
        message: 'Use NexusDatabase.open() to await startup integrity verification.',
      },
    };
  }

  static async open(filePath = ':memory:', { maintenanceRunner, maintenanceOptions } = {}) {
    const database = new NexusDatabase(filePath, { maintenanceRunner });
    try {
      const result = await database.runMaintenanceAsync({ quickCheck: true }, maintenanceOptions);
      const integrity = result.results?.quickCheck || database.integrityCheck;
      if (integrity?.status === 'passed' && integrity.ok === true && integrity.verified === true) {
        database.integrityCheck = integrity;
        return database;
      }
      if (integrity?.status === 'failed' && integrity.ok === false && integrity.verified === true) {
        if (!database.ping()) {
          throw new Error('Database usability probe returned an unexpected result after failed integrity verification.');
        }
        database.integrityCheck = integrity;
        return database;
      }

      if (!database.ping()) {
        throw new Error('Database usability probe returned an unexpected result.');
      }
      database.integrityCheck = {
        ok: false,
        status: 'unavailable',
        verified: false,
        messages: [],
        error: integrity?.error
          || result.error
          || {
            code: 'INTEGRITY_CHECK_UNAVAILABLE',
            message: result.skipped
              ? 'Integrity verification requires a file-backed maintenance worker.'
              : 'No integrity result was returned by the maintenance worker.',
          },
      };
      return database;
    } catch (error) {
      try {
        await database.close();
      } catch {
        // Preserve the startup verification failure.
      }
      throw error;
    }
  }

  quickCheck() {
    // Compatibility-only synchronous API. Production startup/scheduling must use runMaintenanceAsync().
    if (!this.db.open) throw new Error('Database is closed.');
    const started = performance.now();
    try {
      const rows = this.db.pragma('quick_check');
      const messages = rows
        .map((row) => String(row.quick_check || '').trim())
        .filter(Boolean);
      const result = {
        ok: messages.length === 1 && messages[0].toLowerCase() === 'ok',
        status: messages.length === 1 && messages[0].toLowerCase() === 'ok' ? 'passed' : 'failed',
        verified: true,
        messages,
      };
      result.durationMs = this.recordMaintenance('quick_check', started, result.ok, {
        messageCount: messages.length,
        messages: messages.slice(0, 5),
      });
      return result;
    } catch (error) {
      this.recordMaintenance('quick_check', started, false);
      throw error;
    }
  }

  passiveWalCheckpoint() {
    // Compatibility-only synchronous API. Production scheduling/shutdown must use runMaintenanceAsync().
    const started = performance.now();
    if (!this.db.open) throw new Error('Database is closed.');
    if (this.filePath === ':memory:') {
      const result = { busy: 0, log: 0, checkpointed: 0, mode: 'PASSIVE' };
      result.durationMs = this.recordMaintenance('wal_checkpoint', started, true, result);
      return result;
    }
    try {
      const rows = this.db.pragma('wal_checkpoint(PASSIVE)');
      const row = rows?.[0] || {};
      const result = {
        busy: Number(row.busy || 0),
        log: Number(row.log || 0),
        checkpointed: Number(row.checkpointed || 0),
        mode: 'PASSIVE',
      };
      result.durationMs = this.recordMaintenance('wal_checkpoint', started, true, result);
      return result;
    } catch (error) {
      this.recordMaintenance('wal_checkpoint', started, false);
      throw error;
    }
  }

  maintenanceDiagnostics() {
    // Compatibility-only synchronous API. Production scheduling must use runMaintenanceAsync().
    if (!this.db.open) throw new Error('Database is closed.');
    const started = performance.now();
    try {
      const fileSize = (filePath) => {
        try {
          return { bytes: fs.statSync(filePath).size, available: true };
        } catch (error) {
          if (error?.code === 'ENOENT') return { bytes: 0, available: false };
          throw error;
        }
      };
      const scalar = (sql) => {
        const row = this.db.prepare(sql).get();
        const value = Object.values(row || {}).find((entry) => typeof entry === 'number');
        return Number(value || 0);
      };
      const database = this.filePath === ':memory:' ? { bytes: 0, available: false } : fileSize(this.filePath);
      const wal = this.filePath === ':memory:' ? { bytes: 0, available: false } : fileSize(`${this.filePath}-wal`);
      const shm = this.filePath === ':memory:' ? { bytes: 0, available: false } : fileSize(`${this.filePath}-shm`);
      const sizes = {
        databaseBytes: database.bytes,
        walBytes: wal.bytes,
        shmBytes: shm.bytes,
      };
      const result = {
        ...sizes,
        sampledAt: Date.now(),
        availability: {
          database: database.available,
          wal: wal.available,
          shm: shm.available,
        },
        pageCount: scalar('PRAGMA page_count'),
        pageSize: scalar('PRAGMA page_size'),
        freelistCount: scalar('PRAGMA freelist_count'),
      };
      Object.assign(result, this.recordDiagnosticSample(result));
      result.durationMs = this.recordMaintenance('storage_diagnostics', started, true, {
        ...sizes,
        pageCount: result.pageCount,
        freelistCount: result.freelistCount,
      });
      return result;
    } catch (error) {
      this.recordMaintenance('storage_diagnostics', started, false);
      throw error;
    }
  }

  recordDiagnosticSample(diagnostics) {
    const sample = {
      sampledAt: Number.isFinite(diagnostics.sampledAt) ? diagnostics.sampledAt : Date.now(),
      databaseBytes: Number(diagnostics.databaseBytes || 0),
      walBytes: Number(diagnostics.walBytes || 0),
      shmBytes: Number(diagnostics.shmBytes || 0),
      availability: {
        database: diagnostics.availability?.database !== false,
        wal: diagnostics.availability?.wal !== false,
        shm: diagnostics.availability?.shm !== false,
      },
    };
    const previous = this.maintenanceSamples.at(-1);
    const change = (key, file) => (
      previous?.availability[file] && sample.availability[file]
        ? sample[key] - previous[key]
        : null
    );
    const growth = previous
      ? {
        databaseBytes: change('databaseBytes', 'database'),
        walBytes: change('walBytes', 'wal'),
        shmBytes: change('shmBytes', 'shm'),
      }
      : null;
    this.maintenanceSamples.push(sample);
    if (this.maintenanceSamples.length > MAINTENANCE_SAMPLE_LIMIT) {
      this.maintenanceSamples.splice(0, this.maintenanceSamples.length - MAINTENANCE_SAMPLE_LIMIT);
    }
    this.lastMaintenanceDiagnostics = {
      databaseBytes: sample.databaseBytes,
      walBytes: sample.walBytes,
      shmBytes: sample.shmBytes,
    };
    const oldest = this.maintenanceSamples[0];
    return {
      sampledAt: sample.sampledAt,
      growth,
      trend: {
        sampleCount: this.maintenanceSamples.length,
        from: oldest.sampledAt,
        to: sample.sampledAt,
        databaseBytesDelta: oldest.availability.database && sample.availability.database
          ? sample.databaseBytes - oldest.databaseBytes
          : null,
        walBytesDelta: oldest.availability.wal && sample.availability.wal
          ? sample.walBytes - oldest.walBytes
          : null,
        shmBytesDelta: oldest.availability.shm && sample.availability.shm
          ? sample.shmBytes - oldest.shmBytes
          : null,
      },
    };
  }

  async runMaintenanceAsync(tasks = {}, options = {}) {
    const requestedTasks = {
      quickCheck: tasks?.quickCheck === true,
      checkpoint: tasks?.checkpoint === true,
      shutdownCheckpoint: tasks?.shutdownCheckpoint === true,
      diagnostics: tasks?.diagnostics === true,
      cleanup: tasks?.cleanup === true,
    };
    if (this.closing && !requestedTasks.shutdownCheckpoint) {
      return {
        ok: false,
        error: { code: 'DATABASE_CLOSING', message: 'Database shutdown is in progress.' },
      };
    }
    if (!this.db.open) {
      if (requestedTasks.quickCheck) {
        this.integrityCheck = {
          ok: false,
          status: 'unavailable',
          verified: false,
          messages: [],
          error: { code: 'DATABASE_CLOSED', message: 'Database is closed.' },
        };
      }
      return { ok: false, error: { code: 'DATABASE_CLOSED', message: 'Database is closed.' } };
    }
    if (!Object.values(requestedTasks).some(Boolean)) return { ok: true, results: {} };
    if (this.filePath === ':memory:') {
      if (requestedTasks.quickCheck) {
        this.integrityCheck = {
          ok: false,
          status: 'unavailable',
          verified: false,
          messages: [],
          error: {
            code: 'MAINTENANCE_UNSUPPORTED',
            message: 'In-memory databases cannot be opened by an independent maintenance worker.',
          },
        };
      }
      return {
        ok: true,
        skipped: true,
        reason: 'In-memory databases cannot be opened by an independent maintenance worker.',
      };
    }
    if (this.maintenanceTask || this.maintenanceRunner.active) {
      if (requestedTasks.quickCheck) {
        this.integrityCheck = {
          ok: false,
          status: 'unavailable',
          verified: false,
          messages: [],
          error: { code: 'MAINTENANCE_BUSY', message: 'A maintenance run is already active.' },
        };
      }
      return {
        ok: false,
        busy: true,
        error: { code: 'MAINTENANCE_BUSY', message: 'A maintenance run is already active.' },
      };
    }

    const started = performance.now();
    this.maintenanceTask = this.maintenanceRunner.run({
      ...requestedTasks,
      ...(requestedTasks.cleanup
        ? { cleanupNowSeconds: tasks.cleanupNowSeconds }
        : {}),
    }, options);
    try {
      const result = await this.maintenanceTask;
      if (!result.ok) {
        if (requestedTasks.quickCheck) {
          this.integrityCheck = {
            ok: false,
            status: 'unavailable',
            verified: false,
            messages: [],
            error: result.error || { code: null, message: 'Maintenance worker failed.' },
          };
        }
        const failure = {
          code: result.error?.code || null,
          message: result.error?.message || 'Maintenance worker failed.',
          ...(result.terminationError ? { terminationError: result.terminationError } : {}),
        };
        for (const [taskName, maintenanceName] of [
          ['quickCheck', 'quick_check'],
          ['checkpoint', 'wal_checkpoint'],
          ['shutdownCheckpoint', 'shutdown_checkpoint'],
          ['diagnostics', 'storage_diagnostics'],
          ['cleanup', 'database_cleanup'],
        ]) {
          if (requestedTasks[taskName]) {
            this.recordMaintenance(maintenanceName, started, false, failure);
          }
        }
        this.recordMaintenance('maintenance_worker', started, false, {
          ...failure,
        });
        return result;
      }
      const completed = result.results
        && typeof result.results === 'object'
        && !Array.isArray(result.results)
        ? result.results
        : {};
      result.results = completed;
      for (const [taskName, maintenanceName] of [
        ['quickCheck', 'quick_check'],
        ['checkpoint', 'wal_checkpoint'],
        ['shutdownCheckpoint', 'shutdown_checkpoint'],
        ['diagnostics', 'storage_diagnostics'],
        ['cleanup', 'database_cleanup'],
      ]) {
        if (!requestedTasks[taskName]) continue;
        let outcome = completed[taskName];
        if (!outcome) {
          outcome = {
            ok: false,
            status: 'unavailable',
            verified: false,
            messages: [],
            error: {
              code: 'MAINTENANCE_RESULT_MISSING',
              message: `Maintenance worker omitted the ${taskName} result.`,
            },
          };
          completed[taskName] = outcome;
        }
        if (taskName === 'quickCheck') {
          const passed = outcome.ok === true
            && outcome.status === 'passed'
            && outcome.verified === true;
          const failed = outcome.ok === false
            && outcome.status === 'failed'
            && outcome.verified === true;
          if (!passed && !failed) {
            outcome.ok = false;
            outcome.status = 'unavailable';
            outcome.verified = false;
          }
        }
        const durationMs = Math.max(0, Number(outcome.durationMs) || 0);
        const details = outcome.error
          ? { code: outcome.error.code, message: outcome.error.message }
          : {};
        if (taskName === 'quickCheck') {
          this.integrityCheck = {
            ok: outcome.status === 'passed',
            status: outcome.status,
            verified: outcome.verified === true,
            messages: outcome.messages?.slice(0, 20) || [],
            ...(outcome.error ? { error: outcome.error } : {}),
          };
          details.status = this.integrityCheck.status;
          details.messageCount = outcome.messageCount ?? outcome.messages?.length ?? 0;
          details.messages = outcome.messages?.slice(0, 5) || [];
        } else if (taskName === 'checkpoint' || taskName === 'shutdownCheckpoint') {
          details.busy = outcome.busy;
          details.log = outcome.log;
          details.checkpointed = outcome.checkpointed;
          details.mode = outcome.mode;
        } else if (taskName === 'diagnostics' && outcome.ok) {
          details.databaseBytes = outcome.databaseBytes;
          details.walBytes = outcome.walBytes;
          details.shmBytes = outcome.shmBytes;
          details.pageCount = outcome.pageCount;
          details.freelistCount = outcome.freelistCount;
          Object.assign(outcome, this.recordDiagnosticSample(outcome));
        }
        this.recordMaintenance(
          maintenanceName,
          performance.now() - durationMs,
          outcome.ok,
          details,
        );
      }
      return result;
    } finally {
      this.maintenanceTask = null;
    }
  }

  stopMaintenance() {
    return this.maintenanceRunner.cancelActive().then((result) => {
      if (result?.terminationError) {
        this.recordMaintenance('maintenance_termination', performance.now(), false, {
          ...result.terminationError,
        });
      }
      return result;
    });
  }

  recordMaintenance(name, started, ok, details = {}) {
    const durationMs = Math.max(0, performance.now() - started);
    this.maintenanceHistory.push({
      name,
      at: Date.now(),
      durationMs,
      ok: Boolean(ok),
      ...details,
    });
    if (this.maintenanceHistory.length > MAINTENANCE_HISTORY_LIMIT) {
      this.maintenanceHistory.splice(0, this.maintenanceHistory.length - MAINTENANCE_HISTORY_LIMIT);
    }
    return durationMs;
  }

  close() {
    if (this.closePromise) return this.closePromise;
    if (!this.db.open) return;
    if (this.maintenanceRunner.active) {
      const closing = this.maintenanceRunner.stop().then((stopped) => {
        if (this.maintenanceRunner.active) {
          const error = new Error('Database cannot close while maintenance worker termination is unconfirmed.');
          error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
          throw error;
        }
        if (stopped?.terminationError) {
          this.recordMaintenance('maintenance_termination', performance.now(), false, {
            ...stopped.terminationError,
          });
        }
        this.closeConnection();
        return {
          closed: true,
          ...(stopped?.terminationError ? { terminationError: stopped.terminationError } : {}),
        };
      });
      this.closePromise = closing.finally(() => {
        if (this.db.open) this.closePromise = null;
      });
      return this.closePromise;
    }
    void this.maintenanceRunner.stop();
    return this.closeConnection();
  }

  closeAsync(options = {}) {
    if (!this.db.open) {
      return Promise.resolve({ ok: true, closed: false, checkpoint: null });
    }
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const closing = (async () => {
      const activeTask = this.maintenanceTask;
      const stopped = await this.maintenanceRunner.cancelActive();
      if (activeTask) await activeTask;
      if (this.maintenanceRunner.active) {
        const error = new Error('Database cannot close while maintenance worker termination is unconfirmed.');
        error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
        throw error;
      }

      let checkpoint = null;
      if (this.filePath !== ':memory:') {
        const result = await this.runMaintenanceAsync(
          { shutdownCheckpoint: true },
          { timeoutMs: 10_000, ...options },
        );
        if (this.maintenanceRunner.active) {
          const error = new Error('Database cannot close while the shutdown checkpoint worker remains active.');
          error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
          throw error;
        }
        checkpoint = result.results?.shutdownCheckpoint || {
          ok: false,
          status: 'unavailable',
          error: result.error || {
            code: 'SHUTDOWN_CHECKPOINT_RESULT_MISSING',
            message: 'Shutdown checkpoint returned no result.',
          },
        };
      }

      if (this.maintenanceRunner.active) {
        const error = new Error('Database cannot close while a maintenance worker remains active.');
        error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
        throw error;
      }
      if (stopped?.terminationError) {
        this.recordMaintenance('maintenance_termination', performance.now(), false, {
          ...stopped.terminationError,
        });
      }
      await this.maintenanceRunner.stop();
      this.closeConnection();
      return {
        ok: checkpoint ? checkpoint.ok === true : true,
        closed: true,
        checkpoint,
        ...(stopped?.terminationError ? { terminationError: stopped.terminationError } : {}),
      };
    })();
    this.closePromise = closing.finally(() => {
      if (this.db.open) this.closePromise = null;
    });
    return this.closePromise;
  }

  closeConnection() {
    if (!this.db.open) return;
    this.db.close();
  }

  ping() {
    return this.db.prepare('SELECT COUNT(*) AS tables FROM sqlite_schema').get().tables > 0;
  }

  transaction(fn) {
    return this.db.transaction(fn)();
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  getSettingBool(key, fallback = false) {
    const value = this.getSetting(key, null);
    if (value === null) return fallback;
    return value === '1' || value === 'true';
  }

  setSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(String(key), String(value), nowSeconds());
  }

  deleteSetting(key) {
    return this.db.prepare('DELETE FROM settings WHERE key = ?').run(String(key)).changes;
  }

  ensureGroup(jid, name = null) {
    const now = nowSeconds();
    this.db
      .prepare(
        `INSERT INTO groups (jid, name, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO NOTHING`,
      )
      .run(jid, name || null, now, now);
    if (name) {
      this.db
        .prepare(
          `UPDATE groups SET name = ?, updated_at = ?
           WHERE jid = ? AND (name IS NULL OR name <> ?)`,
        )
        .run(String(name).slice(0, 200), now, jid, String(name).slice(0, 200));
    }
    return this.getGroup(jid);
  }

  getGroup(jid) {
    return this.db.prepare('SELECT * FROM groups WHERE jid = ?').get(jid) || null;
  }

  updateGroup(jid, patch) {
    this.ensureGroup(jid);
    const entries = Object.entries(patch).filter(([key]) => GROUP_FIELDS.has(key));
    if (entries.length === 0) return this.getGroup(jid);
    const assignments = entries.map(([key]) => `${key} = ?`);
    const values = entries.map(([, value]) => value);
    assignments.push('updated_at = ?');
    values.push(nowSeconds(), jid);
    this.db.prepare(`UPDATE groups SET ${assignments.join(', ')} WHERE jid = ?`).run(...values);
    return this.getGroup(jid);
  }

  listGroups() {
    return this.db.prepare('SELECT * FROM groups ORDER BY name COLLATE NOCASE ASC, jid ASC').all();
  }

  addWarning(groupJid, userJid, reason, issuedBy) {
    this.db
      .prepare(
        'INSERT INTO warnings (group_jid, user_jid, reason, issued_by, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(groupJid, userJid, String(reason).slice(0, 500), issuedBy, nowSeconds());
    return this.countWarnings(groupJid, userJid);
  }

  countWarnings(groupJid, userJid) {
    return this.db
      .prepare('SELECT COUNT(*) AS count FROM warnings WHERE group_jid = ? AND user_jid = ?')
      .get(groupJid, userJid).count;
  }

  listWarnings(groupJid, userJid = null, limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    if (userJid) {
      return this.db
        .prepare(
          'SELECT * FROM warnings WHERE group_jid = ? AND user_jid = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        )
        .all(groupJid, userJid, safeLimit);
    }
    return this.db
      .prepare(
        'SELECT * FROM warnings WHERE group_jid = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      )
      .all(groupJid, safeLimit);
  }

  clearWarnings(groupJid, userJid = null) {
    if (userJid) {
      return this.db
        .prepare('DELETE FROM warnings WHERE group_jid = ? AND user_jid = ?')
        .run(groupJid, userJid).changes;
    }
    return this.db.prepare('DELETE FROM warnings WHERE group_jid = ?').run(groupJid).changes;
  }

  logModeration(groupJid, action, targetJid, actorJid, reason = '') {
    this.db
      .prepare(
        'INSERT INTO moderation (group_jid, action, target_jid, actor_jid, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(groupJid, action, targetJid || null, actorJid || null, String(reason || '').slice(0, 500), nowSeconds());
  }

  listModeration(groupJid, limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.db
      .prepare(
        'SELECT * FROM moderation WHERE group_jid = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      )
      .all(groupJid, safeLimit);
  }

  clearModeration(groupJid) {
    return this.db.prepare('DELETE FROM moderation WHERE group_jid = ?').run(groupJid).changes;
  }

  addOperator(userJid, addedBy) {
    this.db
      .prepare('INSERT OR IGNORE INTO operators (user_jid, added_by, created_at) VALUES (?, ?, ?)')
      .run(userJid, addedBy || null, nowSeconds());
    return this.isOperator(userJid);
  }

  removeOperator(userJid) {
    return this.db.prepare('DELETE FROM operators WHERE user_jid = ?').run(userJid).changes;
  }

  isOperator(userJid) {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM operators WHERE user_jid = ?').get(userJid));
  }

  listOperators() {
    return this.db.prepare('SELECT * FROM operators ORDER BY created_at ASC').all();
  }

  banGlobal(userJid, reason, bannedBy) {
    this.db
      .prepare(
        `INSERT INTO global_bans (user_jid, reason, banned_by, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_jid) DO UPDATE SET reason = excluded.reason, banned_by = excluded.banned_by`,
      )
      .run(userJid, String(reason || '').slice(0, 500), bannedBy, nowSeconds());
  }

  unbanGlobal(userJid) {
    return this.db.prepare('DELETE FROM global_bans WHERE user_jid = ?').run(userJid).changes;
  }

  isGloballyBanned(userJid) {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM global_bans WHERE user_jid = ?').get(userJid));
  }

  listGlobalBans() {
    return this.db.prepare('SELECT * FROM global_bans ORDER BY created_at DESC').all();
  }

  banFromGroup(groupJid, userJid, reason, bannedBy) {
    this.db
      .prepare(
        `INSERT INTO group_bans (group_jid, user_jid, reason, banned_by, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_jid, user_jid) DO UPDATE SET reason = excluded.reason, banned_by = excluded.banned_by`,
      )
      .run(groupJid, userJid, String(reason || '').slice(0, 500), bannedBy, nowSeconds());
  }

  unbanFromGroup(groupJid, userJid) {
    return this.db
      .prepare('DELETE FROM group_bans WHERE group_jid = ? AND user_jid = ?')
      .run(groupJid, userJid).changes;
  }

  isBannedFromGroup(groupJid, userJid) {
    return Boolean(
      this.db
        .prepare('SELECT 1 AS ok FROM group_bans WHERE group_jid = ? AND user_jid = ?')
        .get(groupJid, userJid),
    );
  }

  listGroupBans(groupJid) {
    return this.db.prepare('SELECT * FROM group_bans WHERE group_jid = ?').all(groupJid);
  }

  addAlly(groupJid, userJid, addedBy) {
    this.db
      .prepare('INSERT OR IGNORE INTO group_allies (group_jid, user_jid, added_by, created_at) VALUES (?, ?, ?, ?)')
      .run(groupJid, userJid, addedBy || null, nowSeconds());
  }

  removeAlly(groupJid, userJid) {
    return this.db
      .prepare('DELETE FROM group_allies WHERE group_jid = ? AND user_jid = ?')
      .run(groupJid, userJid).changes;
  }

  isAlly(groupJid, userJid) {
    return Boolean(
      this.db
        .prepare('SELECT 1 AS ok FROM group_allies WHERE group_jid = ? AND user_jid = ?')
        .get(groupJid, userJid),
    );
  }

  listAllies(groupJid) {
    return this.db.prepare('SELECT * FROM group_allies WHERE group_jid = ?').all(groupJid);
  }

  recordActivity(userJid, { groupJid = null, isCommand = false } = {}) {
    const now = nowSeconds();
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO users (user_jid, messages, commands, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_jid) DO UPDATE SET
             messages = messages + excluded.messages,
             commands = commands + excluded.commands,
             last_seen = excluded.last_seen`,
        )
        .run(userJid, isCommand ? 0 : 1, isCommand ? 1 : 0, now, now);
      if (groupJid) {
        this.db
          .prepare(
            `INSERT INTO group_activity (group_jid, user_jid, messages, commands, last_seen)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(group_jid, user_jid) DO UPDATE SET
               messages = messages + excluded.messages,
               commands = commands + excluded.commands,
               last_seen = excluded.last_seen`,
          )
          .run(groupJid, userJid, isCommand ? 0 : 1, isCommand ? 1 : 0, now);
      }
    });
  }

  getUser(userJid) {
    return this.db.prepare('SELECT * FROM users WHERE user_jid = ?').get(userJid) || null;
  }

  getUserStats(userJid) {
    const user = this.getUser(userJid);
    const warnings = this.db
      .prepare('SELECT COUNT(*) AS count FROM warnings WHERE user_jid = ?')
      .get(userJid).count;
    return {
      messages: user?.messages || 0,
      commands: user?.commands || 0,
      warnings,
      firstSeen: user?.first_seen || null,
      lastSeen: user?.last_seen || null,
    };
  }

  getGroupActivity(groupJid, limit = 10) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
    return this.db
      .prepare(
        `SELECT * FROM group_activity
         WHERE group_jid = ?
         ORDER BY (messages + commands * 2) DESC
         LIMIT ?`,
      )
      .all(groupJid, safeLimit);
  }

  ensureEconomy(userJid) {
    return this.economy.ensureEconomy(userJid);
  }

  getEconomy(userJid) {
    return this.economy.getEconomy(userJid);
  }

  claimEconomy(userJid, field, cooldownSeconds, amount, now) {
    return this.economy.claimEconomy(userJid, field, cooldownSeconds, amount, now);
  }

  creditBalance(userJid, amount) {
    return this.economy.creditBalance(userJid, amount);
  }

  debitBalance(userJid, amount) {
    return this.economy.debitBalance(userJid, amount);
  }

  transferBalance(fromJid, toJid, amount) {
    return this.economy.transferBalance(fromJid, toJid, amount);
  }

  depositToBank(userJid, amount) {
    return this.economy.depositToBank(userJid, amount);
  }

  withdrawFromBank(userJid, amount) {
    return this.economy.withdrawFromBank(userJid, amount);
  }

  topBalances(limit = 10) {
    return this.economy.topBalances(limit);
  }

  economyStats() {
    return this.economy.economyStats();
  }

  addConfession(groupJid, content) {
    const result = this.db
      .prepare('INSERT INTO confessions (group_jid, content, created_at) VALUES (?, ?, ?)')
      .run(groupJid, String(content).slice(0, 1000), nowSeconds());
    return Number(result.lastInsertRowid);
  }

  getConfession(groupJid, id) {
    return (
      this.db
        .prepare('SELECT * FROM confessions WHERE group_jid = ? AND id = ?')
        .get(groupJid, id) || null
    );
  }

  countConfessions(groupJid) {
    return this.db
      .prepare('SELECT COUNT(*) AS count FROM confessions WHERE group_jid = ?')
      .get(groupJid).count;
  }

  claimMessage(messageId, chatJid) {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO processed_messages (message_id, chat_jid, processed_at) VALUES (?, ?, ?)')
      .run(messageId, chatJid, nowSeconds());
    return result.changes === 1;
  }

  pruneProcessedMessages(maxAgeSeconds = 86400, now = nowSeconds()) {
    return this.db
      .prepare('DELETE FROM processed_messages WHERE processed_at < ?')
      .run(now - maxAgeSeconds).changes;
  }

  stats() {
    const scalar = (sql) => this.db.prepare(sql).get().count;
    const totals = this.db
      .prepare(
        'SELECT COALESCE(SUM(messages), 0) AS messages, COALESCE(SUM(commands), 0) AS commands FROM users',
      )
      .get();
    return {
      groups: scalar('SELECT COUNT(*) AS count FROM groups'),
      users: scalar('SELECT COUNT(*) AS count FROM users'),
      warnings: scalar('SELECT COUNT(*) AS count FROM warnings'),
      moderation: scalar('SELECT COUNT(*) AS count FROM moderation'),
      operators: scalar('SELECT COUNT(*) AS count FROM operators'),
      globalBans: scalar('SELECT COUNT(*) AS count FROM global_bans'),
      groupBans: scalar('SELECT COUNT(*) AS count FROM group_bans'),
      messages: totals.messages,
      commands: totals.commands,
    };
  }

  logAudit(actorJid, action, target = null, details = '') {
    this.db
      .prepare('INSERT INTO audits (actor_jid, action, target, details, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(actorJid || null, action, target || null, String(details || '').slice(0, 1000), nowSeconds());
  }
}
