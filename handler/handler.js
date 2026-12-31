import { getContentType, isJidGroup } from '@whiskeysockets/baileys';
import { errorResponse, compactFrame, fullFrame, welcomeMessage, goodbyeMessage } from '../lib/formatter.js';
import {
  CommandError,
  displayMention,
  formatTimestamp,
  normalizeJid,
  nowSeconds,
  randomInt,
  sanitizeField,
  truncate,
  withTimeout,
  isUserJid,
} from '../lib/helpers.js';
import { MALICE_SETTING_KEY } from '../lib/database.js';
import { isGroupAdmin, isBotAdmin, checkPermissions, describePermissions } from '../lib/permissions.js';
import { allowsAccess, getAccessMode } from '../lib/access-mode.js';
import { createGameManager } from '../lib/games/manager.js';
import { createHorusMonitor } from '../lib/horus.js';
import { createStatusCache, isStatusBroadcastJid } from '../lib/status-echo.js';
import { identityJids, participantAliases, sessionIdentityJids } from '../lib/identity.js';
import {
  applyBotCrushZone,
  canCrushRemove,
  createJoinTracker,
  createPrefixFloodTracker,
  createSpamTracker,
  crushSignals,
  defaultSpamLimits,
  deleteRuneMessage,
  detectKnownBotPrefix,
  spamFailureText,
  canDeleteIncomingContent,
  detectGroupMention,
  detectLink,
  detectMediaRuneCategory,
  enforceRuneViolation,
  extractGroupStatusPublication,
  handleCallRune,
  isExemptFromRunes,
  revokeGroupStatus,
  STATUS_DELETION_UNSUPPORTED,
} from '../lib/rune-engine.js';
import { GLOBAL_RUNE_SCOPE, resolveRuneSetting } from '../lib/runes.js';
import {
  containsProfanity,
  enforceProfanityViolation,
  resolveProfanitySetting,
} from '../lib/profanity.js';
import { resolveCategoryTrigger } from '../lib/registry.js';
import {
  executeModerationAction,
  moderationGatewayDecision,
} from '../lib/moderation-gateway.js';

const WRAPPER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
  'futureProofMessage',
];

const BAILEYS_MESSAGE_ID_PREFIX = '3EB0';

function isBaileysOutboundId(id) {
  return typeof id === 'string' && id.toUpperCase().startsWith(BAILEYS_MESSAGE_ID_PREFIX);
}

function isLinkedOwnerSession(ownerJid, user) {
  return Boolean(ownerJid && sessionIdentityJids(user).includes(ownerJid));
}

function participantJid(participant) {
  if (typeof participant === 'string') return normalizeJid(participant);
  if (!participant || typeof participant !== 'object') return null;
  return normalizeJid(participant.id || participant.jid || participant.lid);
}

function participantIdentities(participant) {
  if (typeof participant === 'string') {
    const jid = normalizeJid(participant);
    return jid ? [jid] : [];
  }
  const aliases = participantAliases(participant);
  const primary = participantJid(participant);
  if (primary && !aliases.includes(primary)) aliases.unshift(primary);
  return aliases;
}

export function unwrapMessage(message, depth = 0) {
  if (!message || depth > 6) return message;
  for (const key of WRAPPER_KEYS) {
    if (message[key]?.message) {
      return unwrapMessage(message[key].message, depth + 1);
    }
  }
  return message;
}

export function getMessageText(message) {
  const unwrapped = unwrapMessage(message);
  if (!unwrapped) return '';
  const type = getContentType(unwrapped);
  if (!type) return '';
  const content = unwrapped[type];
  if (typeof content === 'string') return content;
  return (
    content?.text ||
    content?.caption ||
    content?.conversation ||
    content?.selectedDisplayText ||
    content?.selectedButtonId ||
    ''
  );
}

export function getContextInfo(message) {
  const unwrapped = unwrapMessage(message);
  const type = getContentType(unwrapped || {});
  return unwrapped?.[type]?.contextInfo || null;
}

export function parseCommand(text, prefix) {
  if (typeof text !== 'string' || !prefix || !text.startsWith(prefix)) return null;
  const rest = text.slice(prefix.length).trimStart();
  if (!rest) return null;
  const match = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const argsText = (match[2] || '').trim();
  const args = argsText ? argsText.split(/\s+/) : [];
  return { name, args, argsText };
}

export function isCiphertextStub(msg) {
  return msg?.messageStubType === 2;
}

export function extractTargets({ message, text = '', mentions = [] }) {
  const found = [];
  const add = (value) => {
    const normalized = normalizeJid(value);
    if (!normalized) return;
    if (normalized.endsWith('@g.us') || normalized.endsWith('@broadcast')) return;
    if (normalized === '0@s.whatsapp.net') return;
    if (!found.includes(normalized)) found.push(normalized);
  };

  for (const mention of mentions || []) add(mention);

  const contextInfo = getContextInfo(message);
  if (contextInfo?.participant) add(contextInfo.participant);

  for (const token of String(text).split(/\s+/)) {
    if (!token) continue;
    const candidate = token.replace(/^@+/, '');
    if (candidate.includes('@')) add(candidate);
  }

  return found;
}

export function resolvePrefix({ group, db, config }) {
  return group?.prefix || db.getSetting('prefix', config.prefix) || config.prefix;
}

export function resolveSenderJid(msg, { isGroup = false } = {}) {
  const key = msg?.key || {};
  return normalizeJid(
    key.participant
      || key.participantAlt
      || key.participantPn
      || key.senderPn
      || (isGroup ? null : key.remoteJid),
  );
}

const RECENT_MESSAGE_MAX_AGE_MS = 5 * 60 * 1000;

const RUNTIME_CACHE_LIMITS = Object.freeze({
  metadata: 1000,
  rate: 2000,
  cooldown: 2000,
  notice: 2000,
  crushRemovals: 5000,
});

const MAINTENANCE_INTERVALS = Object.freeze({
  walCheckpointMs: 60 * 60 * 1000,
  diagnosticsMs: 6 * 60 * 60 * 1000,
  integrityCheckMs: 24 * 60 * 60 * 1000,
  tempCleanupMs: 30 * 60 * 1000,
  runtimeDiagnosticsMs: 15 * 60 * 1000,
  databaseCleanupMs: 60 * 1000,
});
const WAL_WARNING_BYTES = 64 * 1024 * 1024;
const MALICE_REACTIONS = Object.freeze({
  success: '✅',
  usage: '⚠️',
  failure: '❌',
});

function limitMap(map, maxEntries) {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function isRecentMessage(msg, { now = Date.now(), maxAgeMs = RECENT_MESSAGE_MAX_AGE_MS } = {}) {
  const raw = msg?.messageTimestamp;
  if (raw == null) return true;
  const value = Number(raw);
  if (!Number.isFinite(value)) return true;
  const ts = value > 1e12 ? value : value * 1000;
  return now - ts <= maxAgeMs;
}

function messageTimestampSeconds(msg) {
  const value = Number(msg?.messageTimestamp);
  if (!Number.isFinite(value)) return null;
  return Math.floor(value > 1e12 ? value / 1000 : value);
}

function isMessageEditProtocol(protocol) {
  if (!protocol) return false;
  const type = protocol.type;
  return type === 'MESSAGE_EDIT' || type === 14;
}

export function isProtocolRevokeMessage(message) {
  const unwrapped = unwrapMessage(message);
  const protocol = unwrapped?.protocolMessage;
  if (!protocol) return false;
  return protocol.type === 0 || protocol.type === 'REVOKE';
}

export function resolveIncomingContent(message) {
  const unwrapped = unwrapMessage(message);
  if (!unwrapped) return unwrapped;
  const protocol = unwrapped.protocolMessage;
  if (isMessageEditProtocol(protocol) && protocol.editedMessage) {
    return unwrapMessage(protocol.editedMessage);
  }
  return unwrapped;
}

function moderationTargetMessage(msg) {
  const unwrapped = unwrapMessage(msg?.message);
  const protocol = unwrapped?.protocolMessage;
  if (isMessageEditProtocol(protocol) && protocol.key) {
    return { ...msg, key: protocol.key, message: protocol.editedMessage || msg.message };
  }
  return msg;
}

function resolveMentionRuneSetting(db, groupJid) {
  let setting = resolveRuneSetting(db, groupJid, 'mention');
  if (setting.source === 'default') {
    const globalSetting = resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'mention');
    if (globalSetting.source === 'rune') setting = globalSetting;
  }
  return setting;
}

export function createHandler({ config, db, logger, registry, connection, services = {}, games }) {
  return new MessageHandler({ config, db, logger, registry, connection, services, games });
}

class MessageHandler {
  constructor({ config, db, logger, registry, connection, services, games }) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.registry = registry;
    this.connection = connection;
    this.services = services;
    this.socket = null;
    this.commandFeedback = new WeakMap();
    this.games = games || createGameManager({ getSocket: () => this.socket, logger });
    this.horus = createHorusMonitor({ db, config, logger });
    this.boundUpsert = null;
    this.boundParticipants = null;
    this.boundUpdates = null;
    this.boundCall = null;
    this.metadataCache = new Map();
    this.rateBuckets = new Map();
    this.cooldowns = new Map();
    this.sweepConfirmations = new Map();
    this.spamTracker = createSpamTracker();
    this.noticeBuckets = new Map();
    this.statusCache = createStatusCache();
    this.joinTracker = createJoinTracker();
    this.prefixFlood = createPrefixFloodTracker();
    this.unsubscribeProtection = this.db.protection?.subscribe?.((aliases) => {
      this.prefixFlood.clearUsers(aliases);
    }) || null;
    this.crushRemovals = new Map();
    this.pruning = false;
    this.shuttingDown = false;
    this.shutdownPromise = null;
    this.maintenanceRunning = false;
    this.maintenancePromise = null;
    this.maintenanceTempCleanupRunning = false;
    this.maintenanceTempCleanupPromise = null;
    this.runtimeDiagnosticsWarningActive = false;
    this.maintenanceLastCheckpoint = Date.now();
    this.maintenanceLastDiagnostics = Date.now();
    this.maintenanceLastIntegrity = Date.now();
    this.maintenanceLastTempCleanup = Date.now();
    this.maintenanceLastRuntimeDiagnostics = Date.now();
    this.maintenanceLastCleanup = Date.now();
    this.walWarningActive = false;
    this.integrityWarningActive = false;
    this.pruneTimer = setInterval(() => this.pruneCaches(), 60000);
    this.pruneTimer.unref?.();
    if (this.db?.integrityCheck && !this.db.integrityCheck.ok) {
      this.integrityWarningActive = true;
      try {
        const check = this.db.integrityCheck;
        const detail = check.status === 'unavailable'
          ? `SQLite quick_check could not complete during startup: ${check.error?.message || check.messages?.join('; ') || 'unknown error'}`
          : `SQLite quick_check reported integrity problems: ${check.messages?.join('; ') || 'no details returned'}`;
        this.logger?.error?.(detail);
      } catch {
        // Startup logging must not prevent connection startup.
      }
    }
  }

  attach(socket) {
    this.detach();
    this.socket = socket;
    this.boundUpsert = (event) => {
      this.handleUpsert(socket, event).catch((error) => {
        this.logger.error(`Unhandled message batch failure: ${error.message}`);
      });
    };
    this.boundParticipants = (event) => {
      this.handleParticipants(socket, event).catch((error) => {
        this.logger.error(`Participant event failure: ${error.message}`);
      });
    };
    this.boundUpdates = (updates) => {
      Promise.resolve(this.horus.handleUpdates(socket, updates))
        .then((result) => {
          if (result === false) {
            // Horus already logged rejected admissions; the source event is not retained for retry.
            return;
          }
        })
        .catch((error) => {
          this.logger.error(`Horus update failure: ${error.message}`);
        });
    };
    this.boundCall = (event) => {
      this.handleCall(socket, event).catch((error) => {
        this.logger.error(`Call event failure: ${error.message}`);
      });
    };
    socket.ev.on('messages.upsert', this.boundUpsert);
    socket.ev.on('messages.update', this.boundUpdates);
    socket.ev.on('group-participants.update', this.boundParticipants);
    socket.ev.on('call', this.boundCall);
  }

  detach() {
    if (this.socket && this.boundUpsert) {
      try {
        this.socket.ev.off('messages.upsert', this.boundUpsert);
      } catch {
        // Socket already disposed.
      }
    }
    if (this.socket && this.boundParticipants) {
      try {
        this.socket.ev.off('group-participants.update', this.boundParticipants);
      } catch {
        // Socket already disposed.
      }
    }
    if (this.socket && this.boundUpdates) {
      try {
        this.socket.ev.off('messages.update', this.boundUpdates);
      } catch {
        // Socket already disposed.
      }
    }
    if (this.socket && this.boundCall) {
      try {
        this.socket.ev.off('call', this.boundCall);
      } catch {
        // Socket already disposed.
      }
    }
    this.socket = null;
    this.boundUpsert = null;
    this.boundParticipants = null;
    this.boundUpdates = null;
    this.boundCall = null;
  }

  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      const gamesIdle = this.games.shutdown();
      this.detach();
      this.unsubscribeProtection?.();
      this.unsubscribeProtection = null;
      this.sweepConfirmations.clear();
      if (this.pruneTimer) {
        clearInterval(this.pruneTimer);
        this.pruneTimer = null;
      }
      try {
        const stopped = await this.db?.stopMaintenance?.();
        if (stopped?.terminationError) {
          try {
            this.logger?.warn?.(
              `Maintenance worker termination rejected but exit was confirmed: ${stopped.terminationError.message}`,
            );
          } catch {
            // Shutdown must continue even if maintenance logging fails.
          }
        }
        if (this.maintenancePromise) await this.maintenancePromise;
      } catch (error) {
        try {
          this.logger?.warn?.(`SQLite maintenance shutdown failed: ${error.message}`);
        } catch {
          // Shutdown must continue even if maintenance logging fails.
        }
      }
      try {
        if (gamesIdle && typeof gamesIdle.then === 'function') await gamesIdle;
      } catch (error) {
        this.logger?.warn?.(`Game shutdown wait failed: ${error.message}`);
      }
      let horusIdle = true;
      try {
        horusIdle = this.horus.shutdown
          ? await this.horus.shutdown(5000)
          : await this.horus.waitForIdle?.(5000);
      } catch (error) {
        this.logger?.warn?.(`Horus shutdown wait failed: ${error.message}`);
      }
      if (!horusIdle) {
        this.logger?.warn?.('Horus shutdown wait timed out; continuing shutdown.');
      }
      if (this.maintenanceTempCleanupRunning && this.maintenanceTempCleanupPromise) {
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), 5000);
          timer?.unref?.();
        });
        await Promise.race([
          this.maintenanceTempCleanupPromise.then(() => true),
          timeout,
        ]);
        clearTimeout(timer);
      }
      this.horus.cache?.clear?.();
      this.horus.vanishSeen?.clear?.();
      this.horus.eraseSeen?.clear?.();
      this.statusCache.clear?.();
    })();
    return this.shutdownPromise;
  }

  pruneCaches() {
    if (this.pruning || this.shuttingDown) return;
    this.pruning = true;
    const now = Date.now();
    const run = (label, cleanup) => {
      try {
        cleanup();
      } catch (error) {
        try {
          this.logger.debug(`${label} failed: ${error.message}`);
        } catch {
          // A logger failure must not stop unrelated cleanup jobs.
        }
      }
    };
    try {
      run('Metadata cache prune', () => {
        for (const [key, entry] of this.metadataCache) {
          if (entry.expiresAt <= now) this.metadataCache.delete(key);
        }
        limitMap(this.metadataCache, RUNTIME_CACHE_LIMITS.metadata);
      });
      run('Cooldown prune', () => {
        for (const [key, expiresAt] of this.cooldowns) {
          if (expiresAt <= now) this.cooldowns.delete(key);
        }
        limitMap(this.cooldowns, RUNTIME_CACHE_LIMITS.cooldown);
      });
      run('Notice bucket prune', () => {
        for (const [key, expiresAt] of this.noticeBuckets) {
          if (expiresAt <= now) this.noticeBuckets.delete(key);
        }
        limitMap(this.noticeBuckets, RUNTIME_CACHE_LIMITS.notice);
      });
      run('Rate-limit prune', () => {
        for (const [key, timestamps] of this.rateBuckets) {
          const fresh = timestamps.filter((stamp) => now - stamp < this.config.rateLimit.windowMs);
          if (fresh.length) this.rateBuckets.set(key, fresh);
          else this.rateBuckets.delete(key);
        }
        limitMap(this.rateBuckets, RUNTIME_CACHE_LIMITS.rate);
      });
      run('Sweep confirmation prune', () => {
        for (const [token, confirmation] of this.sweepConfirmations) {
          if (confirmation.expiresAt <= now) this.sweepConfirmations.delete(token);
        }
      });
      run('Crush-removal guard prune', () => {
        for (const [key, expiresAt] of this.crushRemovals) {
          if (expiresAt <= now) this.crushRemovals.delete(key);
        }
        limitMap(this.crushRemovals, RUNTIME_CACHE_LIMITS.crushRemovals);
      });
      run('Horus cache prune', () => this.horus.prune(now));
      run('Status cache prune', () => this.statusCache.prune(now));
      run('Join tracker prune', () => this.joinTracker.prune(now));
      run('Prefix flood prune', () => this.prefixFlood.prune(now));
      run('Spam tracker prune', () => this.spamTracker.prune(now));
      void this.runMaintenance(now);
    } finally {
      this.pruning = false;
    }
  }

  runMaintenance(now = Date.now()) {
    if (this.shuttingDown || this.maintenanceRunning || !this.db?.db?.open) {
      return Promise.resolve(false);
    }
    this.maintenanceRunning = true;
    const safeLog = (level, message) => {
      try {
        this.logger?.[level]?.(message);
      } catch {
        // Maintenance logging must never affect message handling.
      }
    };
    const task = (field, taskName, interval) => {
      if (!this[field] || now - this[field] >= interval) {
        this[field] = now;
        return taskName;
      }
      return null;
    };

    this.maintenancePromise = (async () => {
      const tasks = {};
      const quickCheck = task(
        'maintenanceLastIntegrity',
        'quickCheck',
        MAINTENANCE_INTERVALS.integrityCheckMs,
      );
      const checkpoint = task(
        'maintenanceLastCheckpoint',
        'checkpoint',
        MAINTENANCE_INTERVALS.walCheckpointMs,
      );
      const diagnostics = task(
        'maintenanceLastDiagnostics',
        'diagnostics',
        MAINTENANCE_INTERVALS.diagnosticsMs,
      );
      const cleanup = task(
        'maintenanceLastCleanup',
        'cleanup',
        MAINTENANCE_INTERVALS.databaseCleanupMs,
      );
      if (quickCheck) tasks[quickCheck] = true;
      if (checkpoint) tasks[checkpoint] = true;
      if (diagnostics) tasks[diagnostics] = true;
      if (cleanup) {
        tasks[cleanup] = true;
        tasks.cleanupNowSeconds = Math.floor(now / 1000);
      }

      const runLocal = (label, operation, markAttempt) => {
        try {
          markAttempt();
          operation();
        } catch (error) {
          safeLog('warn', `${label} failed: ${error.message}`);
        }
      };

      if (!this.maintenanceLastTempCleanup
        || now - this.maintenanceLastTempCleanup >= MAINTENANCE_INTERVALS.tempCleanupMs) {
        runLocal('Orphaned sound-sticker cleanup', () => {
          if (this.maintenanceTempCleanupRunning) return;
          this.maintenanceTempCleanupRunning = true;
          this.maintenanceTempCleanupPromise = Promise.resolve(
            this.services?.soundSticker?.cleanupOrphanedWorkDirs?.(),
          ).catch((error) => {
            safeLog('warn', `Orphaned sound-sticker cleanup failed: ${error.message}`);
          }).finally(() => {
            this.maintenanceTempCleanupRunning = false;
          });
        }, () => { this.maintenanceLastTempCleanup = now; });
      }
      if (!this.maintenanceLastRuntimeDiagnostics
        || now - this.maintenanceLastRuntimeDiagnostics >= MAINTENANCE_INTERVALS.runtimeDiagnosticsMs) {
        runLocal('Runtime diagnostics', () => {
          const memory = process.memoryUsage();
          const collections = {
            metadata: this.metadataCache.size,
            rate: this.rateBuckets.size,
            cooldowns: this.cooldowns.size,
            sweepConfirmations: this.sweepConfirmations.size,
            crushRemovals: this.crushRemovals.size,
            horusPending: this.horus.pending.size,
            horusQueued: this.horus.pendingQueue?.length || 0,
            horusCapacityRejected: this.horus.capacityRejectedCount || 0,
            status: this.statusCache.size,
            games: this.games.sessions.size,
            soundStickerJobs: this.services?.soundSticker?.activeJobs?.size || 0,
          };
          safeLog('debug',
            `Runtime: rss=${memory.rss} heapUsed=${memory.heapUsed} external=${memory.external} `
            + `arrayBuffers=${memory.arrayBuffers} `
            + `collections=${JSON.stringify(collections)}`);
          const overThreshold = memory.rss >= 1024 * 1024 * 1024 || memory.heapUsed >= 512 * 1024 * 1024;
          if (overThreshold && !this.runtimeDiagnosticsWarningActive) {
            safeLog('warn', 'NEXUS CORE is using elevated process memory; inspect active jobs and collection sizes.');
            this.runtimeDiagnosticsWarningActive = true;
          } else if (!overThreshold) {
            this.runtimeDiagnosticsWarningActive = false;
          }
        }, () => { this.maintenanceLastRuntimeDiagnostics = now; });
      }

      if (Object.keys(tasks).length === 0) return true;
      let outcome;
      try {
        outcome = await this.db.runMaintenanceAsync(tasks);
      } catch (error) {
        outcome = { ok: false, error: { message: error.message } };
      }
      if (this.shuttingDown) return false;
      if (outcome?.skipped) return true;
      if (!outcome?.ok) {
        const reason = outcome?.error?.message || 'maintenance worker returned no result';
        for (const [name, label] of [
          ['quickCheck', 'SQLite quick_check'],
          ['checkpoint', 'SQLite passive WAL checkpoint'],
          ['diagnostics', 'SQLite storage diagnostics'],
          ['cleanup', 'SQLite database cleanup'],
        ]) {
          if (tasks[name]) safeLog('warn', `${label} failed: ${reason}`);
        }
        return false;
      }

      const results = outcome.results || {};
      if (tasks.quickCheck) {
        const result = results.quickCheck;
        if (!result?.ok) {
          if (!this.integrityWarningActive) {
            const detail = result?.status === 'failed'
              ? `reported integrity problems: ${result.messages?.join('; ') || 'no details returned'}`
              : `could not complete: ${result?.error?.message || 'no result returned'}`;
            safeLog('error', `SQLite quick_check ${detail}`);
            this.integrityWarningActive = true;
          }
        } else {
          this.integrityWarningActive = false;
        }
      }
      if (tasks.checkpoint) {
        const result = results.checkpoint;
        if (!result?.ok) {
          safeLog('warn', `SQLite passive WAL checkpoint failed: ${result?.error?.message || 'no result returned'}`);
        } else {
          if (result.busy) {
            safeLog('debug', 'SQLite passive WAL checkpoint remained busy; no retry was forced.');
          }
          safeLog(
            'debug',
            `SQLite PASSIVE checkpoint: duration=${result.durationMs?.toFixed(1) ?? 'unknown'}ms `
            + `log=${result.log} checkpointed=${result.checkpointed}.`,
          );
        }
      }
      if (tasks.diagnostics) {
        const result = results.diagnostics;
        if (!result?.ok) {
          safeLog('warn', `SQLite storage diagnostics failed: ${result?.error?.message || 'no result returned'}`);
        } else {
          safeLog(
            'debug',
            `SQLite storage: db=${result.databaseBytes}B wal=${result.walBytes}B `
            + `shm=${result.shmBytes}B pages=${result.pageCount} free=${result.freelistCount} `
            + `duration=${result.durationMs?.toFixed(1) ?? 'unknown'}ms `
            + `growth=${JSON.stringify(result.growth)} trend=${JSON.stringify(result.trend)}`,
          );
          const overWalLimit = result.walBytes >= WAL_WARNING_BYTES;
          if (overWalLimit && !this.walWarningActive) {
            safeLog(
              'warn',
              `SQLite WAL is ${result.walBytes} bytes; passive checkpointing will continue during maintenance. `
              + 'Do not delete the WAL or database file while NEXUS CORE is running.',
            );
            this.walWarningActive = true;
          } else if (!overWalLimit) {
            this.walWarningActive = false;
          }
        }
      }
      if (tasks.cleanup) {
        const result = results.cleanup;
        if (!result?.ok) {
          safeLog('warn', `SQLite database cleanup failed: ${result?.error?.message || 'no result returned'}`);
        } else {
          safeLog(
            'debug',
            `SQLite database cleanup: processed=${result.processedMessages} history=${result.messageHistory} `
            + `silences=${result.individualSilences} runeEvents=${result.runeEvents} `
            + `profanityEvents=${result.profanityEvents}`,
          );
        }
      }
      return true;
    })().catch((error) => {
      safeLog('warn', `SQLite maintenance run failed: ${error.message}`);
      return false;
    }).finally(() => {
      this.maintenanceRunning = false;
      this.maintenancePromise = null;
    });
    return this.maintenancePromise;
  }

  async handleUpsert(socket, { messages, type }) {
    if (!Array.isArray(messages)) return;
    for (const message of messages) {
      try {
        this.connection?.rememberMessageKey?.(message?.key, { socket });
        const groupStatus = extractGroupStatusPublication(message);
        if (groupStatus) {
          if (isJidGroup(groupStatus.groupJid)
            && (type === 'notify' || (type === 'append' && isRecentMessage(message)))) {
            await this.handleGroupStatus(socket, message, groupStatus);
          } else if (isJidGroup(groupStatus.groupJid) && type === 'append') {
            this.logger.debug?.(
              `Stale Group Status message ${message?.key?.id || 'unknown'} skipped.`,
            );
          } else if (!isJidGroup(groupStatus.groupJid)) {
            this.logger.warn(
              `Group Status ignored because its original group JID is missing (message ${message?.key?.id || 'unknown'}).`,
            );
          }
          continue;
        }
        if (isStatusBroadcastJid(message?.key?.remoteJid)) {
          this.statusCache.observe(message);
          await this.handleStatusGroupMention(socket, message);
          continue;
        }
        if (type !== 'notify' && !(type === 'append' && isRecentMessage(message))) {
          this.logger.debug?.(
            `Stale message ${message?.key?.id || 'unknown'} skipped from ${message?.key?.remoteJid || 'unknown chat'}.`,
          );
          continue;
        }
        await this.processMessage(socket, message, { upsertType: type });
      } catch (error) {
        this.logger.error(`Message processing failure: ${error.message}`);
      }
    }
  }

  async handleGroupStatus(socket, msg, publication) {
    const { groupJid, messageId, authorJid } = publication;
    if (!groupJid || !messageId || !authorJid) {
      this.logger.warn(
        `Group Status ignored because its group, message ID, or author is missing (message ${msg?.key?.id || 'unknown'}).`,
      );
      return;
    }

    const setting = resolveRuneSetting(this.db, groupJid, 'groupstatus');
    if (!setting.enabled) return;

    const groupMeta = await this.getGroupMetadata(socket, groupJid, {
      force: true,
      allowStaleOnError: false,
      operation: 'group status enforcement',
    });
    if (!groupMeta || !Array.isArray(groupMeta.participants)) {
      this.logger.warn(`Group Status ignored because metadata for ${groupJid} is unavailable.`);
      return;
    }

    const senderIds = identityJids(groupMeta, authorJid, [
      msg?.key?.participantAlt,
      msg?.key?.participantPn,
      msg?.key?.senderPn,
    ]);
    const isOwner = Boolean(
      this.config.ownerJid && senderIds.includes(normalizeJid(this.config.ownerJid)),
    );
    const isSudo = senderIds.some((id) => this.db.isOperator(id));
    const isAdmin = senderIds.some((id) => isGroupAdmin(groupMeta, id));
    const isAlly = senderIds.some((id) => this.db.isAlly(groupJid, id));
    const botJid = normalizeJid(socket.user?.id);

    const gatewayDecision = moderationGatewayDecision({
      db: this.db,
      feature: 'groupstatus',
      targetJid: authorJid,
      groupJid,
      groupMeta,
    });
    const explicitBan = gatewayDecision.reason === 'global-ban'
      || gatewayDecision.reason === 'group-ban';
    if (gatewayDecision.exempt || (!explicitBan && isExemptFromRunes({
      senderJid: authorJid,
      botJid,
      ownerJid: this.config.ownerJid,
      groupMeta,
      groupJid,
      db: this.db,
      isOwner,
      isSudo,
      isAdmin,
      isAlly,
    }))) return;

    const eventId = `groupstatus:${groupJid}:${messageId}`;
    if (!this.db.runes.claimEvent(eventId, 'groupstatus')) return;

    let revokeResult;
    if (!isBotAdmin(groupMeta, botJid)) {
      revokeResult = {
        relaySucceeded: false,
        deletionConfirmed: false,
        reason: 'The vessel is not a group admin and cannot revoke Group Status publications.',
      };
    } else {
      const execution = await executeModerationAction({
        db: this.db,
        feature: 'groupstatus',
        targetJid: authorJid,
        groupJid,
        groupMeta,
        action: 'group-status-revocation',
      }, () => revokeGroupStatus(socket, {
        groupJid,
        messageId,
        authorJid,
        logger: this.logger,
      }));
      if (execution.exempt) return;
      revokeResult = execution.failed
        ? {
            relaySucceeded: false,
            deletionConfirmed: false,
            reason: `Group Status revoke failed: ${execution.error}`,
          }
        : execution.result;
    }

    const extraLines = revokeResult.relaySucceeded
      ? ['The revoke was relayed; WhatsApp deletion confirmation is unavailable.']
      : [`Group Status revoke failed: ${revokeResult.reason}`];

    const result = await enforceRuneViolation({
      db: this.db,
      sock: socket,
      logger: this.logger,
      rune: 'groupstatus',
      scope: setting.scope,
      chatJid: groupJid,
      userJid: authorJid,
      mode: setting.mode,
      punishment: setting.punishment,
      msg,
      groupMeta,
      botJid,
      deleteOffending: false,
      extraLines,
    });
  }

  async handleCall(socket, event) {
    await handleCallRune({
      db: this.db,
      sock: socket,
      logger: this.logger,
      ownerJid: this.config.ownerJid,
      botJid: normalizeJid(socket.user?.id),
      callEvent: event,
    });
  }

  async handleStatusGroupMention(socket, msg) {
    const hit = detectGroupMention(msg.message);
    if (!hit.ok) return;
    const mentioned = hit.groupJids;
    if (!mentioned.length) return;

    let setting = null;
    let protectedGroup = null;
    for (const gid of mentioned) {
      const candidate = resolveMentionRuneSetting(this.db, gid);
      if (candidate.enabled) {
        setting = candidate;
        protectedGroup = gid;
        break;
      }
    }
    if (!setting?.enabled || !protectedGroup) return;

    const senderJid = resolveSenderJid(msg, { isGroup: true })
      || normalizeJid(msg.key?.participant);
    if (!senderJid) return;

    const groupMeta = await this.getGroupMetadata(socket, protectedGroup, {
      operation: 'status mention authorization',
    });
    this.db.ensureGroup(protectedGroup, groupMeta?.subject || null);
    const botJid = normalizeJid(socket.user?.id);
    const senderIds = identityJids(groupMeta, senderJid, [
      msg.key?.participantAlt,
      msg.key?.participantPn,
      msg.key?.senderPn,
    ]);
    const isOwner = Boolean(this.config.ownerJid && senderIds.includes(this.config.ownerJid));
    const isSudo = senderIds.some((id) => this.db.isOperator(id));
    const isAdmin = senderIds.some((id) => isGroupAdmin(groupMeta, id));
    const isAlly = senderIds.some((id) => this.db.isAlly(protectedGroup, id));
    const protection = moderationGatewayDecision({
      db: this.db,
      feature: 'mention',
      targetJid: senderJid,
      groupJid: protectedGroup,
      groupMeta,
    });
    if (protection.exempt) return;
    const explicitBan = protection.reason === 'global-ban' || protection.reason === 'group-ban';
    if (!explicitBan && isExemptFromRunes({
      senderJid,
      botJid,
      ownerJid: this.config.ownerJid,
      groupMeta,
      groupJid: protectedGroup,
      db: this.db,
      isOwner,
      isSudo,
      isAdmin,
      isAlly,
    })) return;

    const eventId = `mention:status:${msg.key?.id || hit.mentionedGroupJid || protectedGroup}`;
    if (!this.db.runes.claimEvent(eventId, 'mention')) return;

    this.logger.warn(
      `Mention Rune detected a Status mention of ${protectedGroup}; ${STATUS_DELETION_UNSUPPORTED}`,
    );

    await enforceRuneViolation({
      db: this.db,
      sock: socket,
      logger: this.logger,
      rune: 'mention',
      scope: setting.scope,
      chatJid: protectedGroup,
      userJid: senderJid,
      mode: setting.mode,
      punishment: setting.punishment,
      msg,
      groupMeta,
      botJid,
      deleteOffending: false,
      extraLines: [STATUS_DELETION_UNSUPPORTED],
    });
  }

  async processMessage(socket, msg, { upsertType = 'notify' } = {}) {
    const key = msg?.key;
    if (!key?.remoteJid) return;

    const chatJid = key.remoteJid;
    if (isStatusBroadcastJid(chatJid)) {
      this.statusCache.observe(msg);
      return;
    }
    if (chatJid.endsWith('@broadcast') || chatJid.endsWith('@newsletter')) {
      return;
    }
    if (!key.id) return;
    if (isCiphertextStub(msg)) {
      this.logger.debug?.(
        `Ciphertext stub skipped because decrypted content is unavailable (message ${key.id}).`,
      );
      return;
    }
    this.logger.debug?.(
      `Incoming ${isJidGroup(key.remoteJid) ? 'group' : 'direct'} message ${key.id} received.`,
    );

    const botJid = normalizeJid(socket.user?.id);
    const ownerJid = this.config.ownerJid;
    const fromLinkedOwner = Boolean(
      key.fromMe &&
        isLinkedOwnerSession(ownerJid, socket.user) &&
        !isBaileysOutboundId(key.id),
    );
    if (key.fromMe && !fromLinkedOwner) return;
    if (!this.db.claimMessage(key.id, chatJid)) return;

    const isGroup = isJidGroup(chatJid);
    const senderJid = fromLinkedOwner
      ? ownerJid
      : resolveSenderJid(msg, { isGroup });
    if (!senderJid) return;
    if (!fromLinkedOwner && botJid && senderJid === botJid) return;

    let groupMeta = null;
    if (isGroup) {
      groupMeta = await this.getGroupMetadata(socket, chatJid, {
        operation: 'message authorization',
      });
    }

    const senderAliases = isGroup
      ? [key.participantAlt, key.participantPn, key.senderPn]
      : [key.remoteJidAlt];
    const senderIds = identityJids(groupMeta, senderJid, senderAliases);
    if (isGroup
      && !isProtocolRevokeMessage(msg.message)
      && typeof key.id === 'string'
      && key.id.trim()
      && messageTimestampSeconds(msg) !== null) {
      try {
        this.db.messageHistory?.index({
          groupJid: chatJid,
          senderJid,
          senderAliases: senderIds,
          key: {
            id: key.id,
            remoteJid: key.remoteJid,
            participant: key.participant
              || key.participantAlt
              || key.participantPn
              || key.senderPn,
            participantAlt: key.participantAlt,
            participantPn: key.participantPn,
            senderPn: key.senderPn,
            fromMe: Boolean(key.fromMe),
          },
          messageTimestamp: msg.messageTimestamp,
        });
      } catch (error) {
        this.logger.warn(
          `Message history indexing failed for ${key.id} in ${chatJid}: ${error.message}`,
        );
      }
    }

    if (isGroup) {
      const silence = this.db.individualSilences.getActive(chatJid, senderIds);
      const messageAt = messageTimestampSeconds(msg);
      const replayedBeforeSilence = Boolean(silence)
        && upsertType === 'append'
        && messageAt !== null
        && messageAt < silence.created_at;
      if (silence && !replayedBeforeSilence) {
        if (!canDeleteIncomingContent(msg)) {
          this.logger.warn(
            `Individual silence could not delete message ${key.id} from ${senderJid} in ${chatJid}: content is not deletable.`,
          );
          return;
        }
        const deletion = await deleteRuneMessage(socket, chatJid, msg, this.logger);
        if (!deletion.ok) {
          this.logger.warn(
            `Individual silence enforcement failed for message ${key.id} from ${senderJid} in ${chatJid}: ${deletion.reason || 'unknown deletion failure'}.`,
          );
        }
        return;
      }
    }

    const horusAdmission = this.horus.observeUpsert(socket, msg, {
      chatJid,
      senderJid,
      fromMe: Boolean(key.fromMe),
    });
    // A false admission is already logged by Horus and is intentionally not queued for retry.
    if (horusAdmission !== false) {
      void Promise.resolve(horusAdmission).catch((error) => {
        this.logger.error(`Horus observation failure: ${error.message}`);
      });
    }

    const isOwner = Boolean(ownerJid && senderIds.includes(normalizeJid(ownerJid)));
    const isSudo = senderIds.some((id) => this.db.isOperator(id));

    const group = isGroup
      ? this.db.ensureGroup(chatJid, groupMeta?.subject || null)
      : null;

    const resolved = resolveIncomingContent(msg.message);
    const text = getMessageText(resolved);
    const prefix = resolvePrefix({ group, db: this.db, config: this.config });
    let parsed = parseCommand(text, prefix);
    const mentions = getContextInfo(resolved)?.mentionedJid || [];
    const targets = extractTargets({ message: msg.message, text: parsed?.argsText || text, mentions });
    const targetJid = targets[0] || null;

    const isAdmin = isGroup && senderIds.some((id) => isGroupAdmin(groupMeta, id));
    const privileged = isOwner
      || isSudo
      || isAdmin
      || (isGroup && senderIds.some((id) => this.db.isAlly(chatJid, id)));

    if (isGroup && !privileged) {
      const filtered = await this.applySecurityFilters({
        socket,
        msg,
        chatJid,
        senderJid,
        group,
        groupMeta,
        botJid,
        text,
        isCommand: Boolean(parsed),
      });
      if (filtered) return;
    }

    if (!allowsAccess(getAccessMode(this.db), { isOwner, isSudo })) {
      this.logger.debug?.(
        `Access mode rejected message ${key.id}; owner=${isOwner}, operator=${isSudo}.`,
      );
      return;
    }

    if (!isOwner && senderIds.some((id) => this.db.isGloballyBanned(id))) {
      this.logger.debug?.(`Globally banned identity rejected message ${key.id}.`);
      return;
    }

    this.db.recordActivity(senderJid, { groupJid: isGroup ? chatJid : null });

    if (
      isGroup
      && senderIds.some((id) => this.db.isBannedFromGroup(chatJid, id))
      && !isOwner
      && !isSudo
    ) {
      this.logger.debug?.(`Group-banned identity rejected message ${key.id} in ${chatJid}.`);
      if (isBotAdmin(groupMeta, botJid)) {
        try {
          await socket.groupParticipantsUpdate(chatJid, [senderJid], 'remove');
          this.db.logModeration(chatJid, 'exile-enforced', senderJid, botJid, 'Banned soul re-entered');
        } catch (error) {
          this.logger.warn(`Failed to enforce group exile: ${error.message}`);
        }
      }
      return;
    }

    if (!parsed) {
      await this.routeGameText({
        socket,
        msg,
        chatJid,
        isGroup,
        senderJid,
        botJid,
        group,
        groupMeta,
        text,
        isOwner,
        isSudo,
        isAdmin,
      });
      return;
    }

    const categoryTrigger = parsed.args.length === 0
      ? parsed.name
      : parsed.name === 'the' && parsed.args.length === 1
        ? `${parsed.name} ${parsed.args[0]}`
        : null;
    const categoryId = resolveCategoryTrigger(categoryTrigger);
    if (categoryId) {
      parsed = {
        name: 'arise',
        args: [categoryId],
        argsText: categoryId,
      };
    }

    const command = this.registry.get(parsed.name);
    if (!command) {
      if (this.throttleNotice(`unknown:${chatJid}:${senderJid}`, 10000)) {
        await this.safeReply(socket, chatJid, msg, compactFrame('☠️ UNKNOWN CURSE', [
          `No curse named "${truncate(parsed.name, 40)}" exists.`,
          `Use ${prefix}arise to witness the bound curses.`,
        ]));
      }
      return;
    }

    if (this.db.getSettingBool('absence_enabled', false) && !isOwner && !isSudo) {
      if (this.throttleNotice(`absence:${senderJid}`, 60000)) {
        const message = this.db.getSetting(
          'absence_message',
          `${this.config.botName} is absent from the domain. Do not mistake silence for weakness.`,
        );
        await this.safeReply(socket, chatJid, msg, compactFrame('🌑 ABSENCE', [sanitizeField(message, 300)]));
      }
      return;
    }

    if (isGroup && group?.sealed && !isOwner && !isSudo && !isAdmin) {
      return;
    }

    if (!isOwner && !isSudo && this.isRateLimited(senderJid)) {
      if (this.throttleNotice(`rate:${chatJid}:${senderJid}`, 10000)) {
        await this.safeReply(socket, chatJid, msg, compactFrame('⛓ THROTTLED', [
          'Too many curses. The domain will not answer until your energy settles.',
        ]));
      }
      return;
    }

    const cooldownKey = `${senderJid}:${command.name}`;
    const cooldownUntil = this.cooldowns.get(cooldownKey) || 0;
    if (command.cooldownMs > 0 && cooldownUntil > Date.now()) {
      const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000);
      await this.safeReply(socket, chatJid, msg, compactFrame('⏳ CURSE SEALED', [
        `${prefix}${command.name} is sealed for another ${seconds}s.`,
      ]));
      return;
    }

    const permission = checkPermissions({
      required: command.permissions,
      isGroup,
      groupMeta,
      senderJid,
      senderJids: senderIds,
      botJid,
      isOwner,
      isSudo,
    });

    if (!permission.allowed) {
      await this.safeReply(socket, chatJid, msg, compactFrame('⛔ AUTHORITY DENIED', [
        truncate(permission.reason, 300),
        `Required: ${describePermissions(command.permissions)}.`,
      ]));
      return;
    }

    if (command.cooldownMs > 0) {
      this.cooldowns.set(cooldownKey, Date.now() + command.cooldownMs);
    }

    const ctx = this.createContext({
      socket,
      msg,
      chatJid,
      originalText: text,
      isGroup,
      senderJid,
      botJid,
      group,
      groupMeta,
      prefix,
      parsed,
      mentions,
      targets,
      targetJid,
      isOwner,
      isSudo,
      isAdmin,
      command,
    });

    const startedAt = Date.now();
    const executionTimeoutMs =
      Number.isFinite(Number(command.timeoutMs)) && Number(command.timeoutMs) > 0
        ? Number(command.timeoutMs)
        : this.config.executionTimeoutMs;
    try {
      await withTimeout(
        Promise.resolve().then(() => command.execute(ctx)),
        executionTimeoutMs,
        `The curse ${command.name} exceeded its execution limit.`,
        () => ctx.abort?.(),
      );
      this.db.recordActivity(senderJid, { groupJid: isGroup ? chatJid : null, isCommand: true });
      this.logger.debug(`Executed ${command.name} in ${Date.now() - startedAt}ms (${isGroup ? 'group' : 'direct'})`);
      const feedback = this.commandFeedback.get(ctx);
      await this.finalizeCommandFeedback(ctx, feedback?.outcome || 'success');
    } catch (error) {
      const feedback = this.commandFeedback.get(ctx);
      if (error instanceof CommandError && error.expose) {
        const response = errorResponse(error.message);
        if (feedback?.enabled) {
          await this.finalizeCommandFeedback(
            ctx,
            error.code === 'COMMAND_USAGE' ? 'usage' : 'failure',
            { content: { text: response }, sendOptions: undefined },
          );
        } else {
          await this.safeReply(socket, chatJid, msg, response);
        }
      } else {
        this.logger.error(`Command ${command.name} failed: ${error.message}`);
        const response = errorResponse(
          'The curse collapsed before completion. Nothing was silently accepted.',
        );
        if (feedback?.enabled) {
          await this.finalizeCommandFeedback(
            ctx,
            'failure',
            { content: { text: response }, sendOptions: undefined },
          );
        } else {
          await this.safeReply(socket, chatJid, msg, response);
        }
      }
    }
  }

  async finalizeCommandFeedback(ctx, outcome, finalResponse = null) {
    const feedback = this.commandFeedback.get(ctx);
    if (!feedback?.enabled || feedback.finalized) return;

    feedback.outcome = outcome;
    feedback.finalized = true;
    this.sendCommandReaction(feedback, outcome);
    if (outcome === 'success') {
      feedback.responses.length = 0;
      return;
    }

    if (finalResponse) feedback.responses.push(finalResponse);
    for (const response of feedback.responses) {
      this.queueOwnerFeedback(feedback, response);
    }
    feedback.responses.length = 0;
    await feedback.delivery;
  }

  sendCommandReaction(feedback, outcome) {
    if (feedback.reactionSent) return;
    feedback.reactionSent = true;

    const emoji = MALICE_REACTIONS[outcome];
    if (!emoji || !feedback.chatJid || !feedback.messageKey?.id) {
      this.logger.warn('MALICE reaction skipped because the outcome or original message context is unavailable.');
      return;
    }

    try {
      Promise.resolve(feedback.socket.sendMessage(feedback.chatJid, {
        react: { text: emoji, key: feedback.messageKey },
      })).catch((error) => {
        this.logger.warn(`MALICE reaction delivery failed: ${error.message}`);
      });
    } catch (error) {
      this.logger.warn(`MALICE reaction delivery failed: ${error.message}`);
    }
  }

  queueOwnerFeedback(feedback, response) {
    feedback.delivery = feedback.delivery.then(async () => {
      const ownerJid = normalizeJid(feedback.config.ownerJid);
      if (!ownerJid || !isUserJid(ownerJid)) {
        this.logger.warn('MALICE owner delivery skipped because OWNER_JID is missing or invalid.');
        return;
      }

      if (!feedback.contextSent) {
        feedback.contextSent = true;
        try {
          await feedback.socket.sendMessage(ownerJid, {
            text: feedback.contextText(feedback.outcome),
          });
        } catch (error) {
          this.logger.warn(`MALICE context delivery failed: ${error.message}`);
        }
      }

      const sendOptions = { ...response.sendOptions };
      delete sendOptions.quoted;
      try {
        await feedback.socket.sendMessage(
          ownerJid,
          response.content,
          Object.keys(sendOptions).length ? sendOptions : undefined,
        );
      } catch (error) {
        this.logger.warn(`MALICE response delivery failed: ${error.message}`);
      }
    });
  }

  createContext({
    socket,
    msg,
    chatJid,
    originalText,
    isGroup,
    senderJid,
    botJid,
    group,
    groupMeta,
    prefix,
    parsed,
    mentions,
    targets,
    targetJid,
    isOwner,
    isSudo,
    isAdmin,
    command,
  }) {
    const contextInfo = getContextInfo(msg.message);
    const quotedRemoteJid =
      normalizeJid(contextInfo?.remoteJid) || normalizeJid(chatJid);
    const quotedKey =
      contextInfo?.stanzaId && quotedRemoteJid
        ? this.connection?.getMessageKey?.({
            id: contextInfo.stanzaId,
            remoteJid: quotedRemoteJid,
            participant: normalizeJid(contextInfo.participant),
          })
        : undefined;
    let aborted = false;
    const feedback = {
      enabled: this.db.getSettingBool(MALICE_SETTING_KEY, false),
      outcome: null,
      finalized: false,
      responses: [],
      delivery: Promise.resolve(),
      contextSent: false,
      socket,
      chatJid,
      messageKey: msg?.key,
      reactionSent: false,
      config: this.config,
      contextText: (outcome) => fullFrame('☥ MALICE FEEDBACK', [
        `⚡ OUTCOME: ${outcome.toUpperCase()}`,
        `🌐 ORIGIN: ${isGroup ? `${sanitizeField(group?.name || groupMeta?.subject || 'unknown group', 100)} (${chatJid})` : `Private chat (${chatJid})`}`,
        `👁 INITIATOR: ${sanitizeField(senderJid, 100)}`,
        `🔑 MESSAGE ID: ${sanitizeField(msg?.key?.id, 100)}`,
        `🩸 COMMAND: ${sanitizeField(originalText, 500)}`,
        'Original response payloads follow in order.',
      ]),
    };
    const captureResponse = (content, sendOptions) => {
      if (feedback.finalized) return Promise.resolve(null);

      const response = {
        content: { ...content },
        sendOptions: { ...sendOptions },
      };
      feedback.responses.push(response);
      return Promise.resolve(null);
    };
    const ctx = {
      sock: socket,
      message: msg,
      db: this.db,
      config: this.config,
      logger: this.logger,
      registry: this.registry,
      connection: this.connection,
      services: this.services,
      games: this.games,
      chatJid,
      isGroup,
      senderJid,
      botJid,
      group,
      groupMeta,
      prefix,
      command,
      commandName: parsed.name,
      args: parsed.args,
      argsText: parsed.argsText,
      mentions,
      targetJids: targets,
      targetJid,
      isOwner,
      isSudo,
      isAdmin,
      isBotAdmin: isBotAdmin(groupMeta, botJid),
      statusCache: this.statusCache,
      sweepConfirmations: this.sweepConfirmations,
      quoted: contextInfo
        ? {
            ...(quotedKey ? { key: quotedKey } : {}),
            message: contextInfo.quotedMessage || null,
            participant: normalizeJid(contextInfo.participant),
            stanzaId: contextInfo.stanzaId || null,
            remoteJid: normalizeJid(contextInfo.remoteJid),
            text: contextInfo.quotedMessage ? getMessageText(contextInfo.quotedMessage) : '',
          }
        : null,
      abort: () => {
        aborted = true;
      },
      isAborted: () => aborted,
      markUsage: () => {
        if (!aborted && !feedback.finalized) feedback.outcome = 'usage';
      },
      reply: (text, options = {}) => {
        if (aborted) return Promise.resolve(null);
        if (feedback.enabled) {
          return captureResponse({ text, ...options }, msg ? { quoted: msg } : undefined);
        }
        return this.safeReply(socket, chatJid, msg, text, options);
      },
      replyContent: (content, options = {}) => {
        if (aborted) return Promise.resolve(null);
        if (feedback.enabled) {
          return captureResponse(content, { quoted: msg, ...options });
        }
        return socket.sendMessage(chatJid, content, { quoted: msg, ...options });
      },
      refreshGroupMeta: () => this.getGroupMetadata(socket, chatJid, { force: true }),
    };
    this.commandFeedback.set(ctx, feedback);
    return ctx;
  }

  // Routes a plain (non-command) message to the chat's active game, if any.
  // Runs after the ban, security-filter and parsing steps in processMessage, so
  // it only re-applies the absence and sealed-group gates that normally sit
  // after command lookup. Never throws.
  async routeGameText({
    socket,
    msg,
    chatJid,
    isGroup,
    senderJid,
    botJid,
    group,
    groupMeta,
    text,
    isOwner,
    isSudo,
    isAdmin,
  }) {
    try {
      if (!this.games.hasSession(chatJid)) return false;
      if (typeof text !== 'string' || !text.trim()) return false;
      if (this.db.getSettingBool('absence_enabled', false) && !isOwner && !isSudo) return false;
      if (isGroup && group?.sealed && !isOwner && !isSudo && !isAdmin) return false;
      return await this.games.handleText({
        socket,
        message: msg,
        chatJid,
        isGroup,
        senderJid,
        botJid,
        group,
        groupMeta,
        text,
        isOwner,
        isSudo,
        isAdmin,
      });
    } catch (error) {
      this.logger.error(`Game routing failure: ${error.message}`);
      return false;
    }
  }

  async safeReply(socket, chatJid, msg, text, options = {}) {
    try {
      const sendOptions = msg ? { quoted: msg } : undefined;
      return await socket.sendMessage(chatJid, { text, ...options }, sendOptions);
    } catch (error) {
      this.logger.warn(`Reply failed: ${error.message}`);
      return null;
    }
  }

  async getGroupMetadata(
    socket,
    groupJid,
    { force = false, allowStaleOnError = true, operation = 'group operation' } = {},
  ) {
    const now = Date.now();
    const cached = this.metadataCache.get(groupJid);
    if (!force && cached && cached.expiresAt > now) return cached.meta;
    try {
      const meta = await socket.groupMetadata(groupJid);
      this.metadataCache.set(groupJid, {
        meta,
        expiresAt: now + this.config.groupMetadataTtlMs,
      });
      return meta;
    } catch {
      this.logger.debug?.(
        `Group metadata retrieval failed for ${groupJid} during ${operation}; the existing stale-cache policy applies.`,
      );
      return allowStaleOnError ? cached?.meta || null : null;
    }
  }

  isRateLimited(senderJid) {
    const now = Date.now();
    const windowMs = this.config.rateLimit.windowMs;
    const bucket = (this.rateBuckets.get(senderJid) || []).filter((stamp) => now - stamp < windowMs);
    if (bucket.length >= this.config.rateLimit.maxCommands) {
      this.rateBuckets.set(senderJid, bucket);
      return true;
    }
    bucket.push(now);
    this.rateBuckets.set(senderJid, bucket);
    return false;
  }

  throttleNotice(key, ms) {
    const now = Date.now();
    const until = this.noticeBuckets.get(key) || 0;
    if (until > now) return false;
    this.noticeBuckets.set(key, now + ms);
    return true;
  }

  async applySecurityFilters({ socket, msg, chatJid, senderJid, group, groupMeta, botJid, text, isCommand }) {
    if (!group) return false;

    const senderKeys = identityJids(groupMeta, senderJid);
    const now = Date.now();

    const mentions = getContextInfo(msg.message)?.mentionedJid || [];
    const botHandled = await this.applyBotRune({
      socket,
      msg,
      chatJid,
      senderJid,
      groupMeta,
      botJid,
      text,
      mentions,
      now,
    });
    if (botHandled) return true;

    const spamSetting = resolveRuneSetting(this.db, chatJid, 'spam');
    if (spamSetting.enabled) {
      const handled = await this.applySpamRune({
        socket,
        msg,
        chatJid,
        senderJid,
        senderKeys,
        groupMeta,
        botJid,
        text,
        now,
        setting: spamSetting,
      });
      if (handled) return true;
    }

    const unwrapped = resolveIncomingContent(msg.message);
    const mentionHit = detectGroupMention(unwrapped);
    if (mentionHit.ok) {
      const targets = mentionHit.groupJids.length ? mentionHit.groupJids : [chatJid];
      for (const gid of targets) {
        const mentionSetting = resolveMentionRuneSetting(this.db, gid);
        if (!mentionSetting.enabled) continue;
        const exemption = moderationGatewayDecision({
          db: this.db,
          feature: 'mention',
          targetJid: senderJid,
          groupJid: chatJid,
          groupMeta,
        });
        if (exemption.exempt || isExemptFromRunes({
          senderJid,
          botJid,
          ownerJid: this.config.ownerJid,
          groupMeta,
          groupJid: chatJid,
          db: this.db,
        })) return false;
        const eventId = `mention:${chatJid}:${msg.key?.id || ''}`;
        if (!this.db.runes.claimEvent(eventId, 'mention')) return true;
        const targetMsg = moderationTargetMessage(msg);
        const result = await enforceRuneViolation({
          db: this.db,
          sock: socket,
          logger: this.logger,
          rune: 'mention',
          scope: mentionSetting.scope,
          chatJid,
          userJid: senderJid,
          mode: mentionSetting.mode,
          punishment: mentionSetting.punishment,
          msg: targetMsg,
          groupMeta,
          botJid,
          deleteOffending: canDeleteIncomingContent(targetMsg),
        });
        return !result.exempt;
      }
    }

    const linkSetting = resolveRuneSetting(this.db, chatJid, 'link');
    if (linkSetting.enabled && detectLink(text, unwrapped)) {
      const exemption = moderationGatewayDecision({
        db: this.db,
        feature: 'link',
        targetJid: senderJid,
        groupJid: chatJid,
        groupMeta,
      });
      if (exemption.exempt || isExemptFromRunes({
        senderJid,
        botJid,
        ownerJid: this.config.ownerJid,
        groupMeta,
        groupJid: chatJid,
        db: this.db,
      })) return false;
      const eventId = `link:${chatJid}:${msg.key?.id || ''}`;
      if (!this.db.runes.claimEvent(eventId, 'link')) return true;
      return this.enforceGroupRune({
        socket,
        msg: moderationTargetMessage(msg),
        chatJid,
        senderJid,
        groupMeta,
        botJid,
        setting: linkSetting,
      });
    }

    const mediaCategory = detectMediaRuneCategory(unwrapped);
    if (mediaCategory) {
      const mediaSetting = resolveRuneSetting(this.db, chatJid, mediaCategory);
      const exempt = isExemptFromRunes({
        senderJid,
        botJid,
        ownerJid: this.config.ownerJid,
        groupMeta,
        groupJid: chatJid,
        db: this.db,
      }) || moderationGatewayDecision({
        db: this.db,
        feature: `media:${mediaCategory}`,
        targetJid: senderJid,
        groupJid: chatJid,
        groupMeta,
      }).exempt;
      if (mediaSetting.enabled && !exempt) {
        const eventId = `media:${chatJid}:${msg.key?.id || ''}`;
        if (msg.key?.id && !this.db.runes.claimEvent(eventId, mediaCategory)) return true;
        return this.enforceGroupRune({
          socket,
          msg: moderationTargetMessage(msg),
          chatJid,
          senderJid,
          groupMeta,
          botJid,
          setting: mediaSetting,
        });
      }
    }

    if (isCommand) return false;

    const profanitySetting = resolveProfanitySetting(this.db, chatJid);
    if (profanitySetting.enabled && containsProfanity(text, this.config.security.profanityWords)) {
      const exemption = moderationGatewayDecision({
        db: this.db,
        feature: 'profanity',
        targetJid: senderJid,
        groupJid: chatJid,
        groupMeta,
      });
      if (exemption.exempt || isExemptFromRunes({
        senderJid,
        botJid,
        ownerJid: this.config.ownerJid,
        groupMeta,
        groupJid: chatJid,
        db: this.db,
      })) return false;
      const eventId = `profanity:${chatJid}:${msg.key?.id || ''}`;
      if (!this.db.profanity.claimEvent(eventId)) return true;
      const result = await enforceProfanityViolation({
        db: this.db,
        sock: socket,
        logger: this.logger,
        chatJid,
        userJid: senderJid,
        mode: profanitySetting.mode,
        punishment: profanitySetting.punishment,
        msg: moderationTargetMessage(msg),
        groupMeta,
        botJid,
      });
      return !result.exempt;
    }

    return false;
  }

  async enforceGroupRune({ socket, msg, chatJid, senderJid, groupMeta, botJid, setting }) {
    const result = await enforceRuneViolation({
      db: this.db,
      sock: socket,
      logger: this.logger,
      rune: setting.rune,
      scope: setting.scope,
      chatJid,
      userJid: senderJid,
      mode: setting.mode,
      punishment: setting.punishment,
      msg,
      groupMeta,
      botJid,
      deleteOffending: true,
    });
    return !result.exempt;
  }

  async applySpamRune({
    socket,
    msg,
    chatJid,
    senderJid,
    senderKeys,
    groupMeta,
    botJid,
    text,
    now,
    setting,
  }) {
    const spamExempt = moderationGatewayDecision({
      db: this.db,
      feature: 'spam',
      targetJid: senderJid,
      groupJid: chatJid,
      groupMeta,
    }).exempt || isExemptFromRunes({
      senderJid,
      botJid,
      ownerJid: this.config.ownerJid,
      groupMeta,
      groupJid: chatJid,
      db: this.db,
    });
    if (spamExempt) return false;
    const legacy = setting.source === 'legacy';
    const limits = legacy
      ? {
          floodCount: this.config.security.spamThreshold,
          floodWindowMs: this.config.security.spamWindowMs,
          repeatTextCount: 0,
          repeatTextWindowMs: this.config.security.spamWindowMs,
          repeatMediaCount: 0,
          repeatMediaWindowMs: this.config.security.spamWindowMs,
        }
      : (setting.spamLimits || defaultSpamLimits());
    const eventId = `spam:${chatJid}:${msg.key?.id || ''}`;
    if (this.db.runes.hasEvent(eventId, 'spam')) return true;
    const observed = this.spamTracker.observe({
      groupJid: chatJid,
      senderJids: senderKeys.length ? senderKeys : [senderJid],
      msg,
      text,
      content: resolveIncomingContent(msg.message),
      now,
      limits,
      enableRepeat: !legacy,
    });
    if (observed.duplicate) return false;
    if (!observed.hit) return false;
    if (!this.db.runes.claimEvent(eventId, 'spam')) return true;

    const deleteSpamMessage = async (targetMsg) => {
      const execution = await executeModerationAction({
        db: this.db,
        feature: 'spam',
        targetJid: senderJid,
        groupJid: chatJid,
        groupMeta,
        action: 'spam-message-deletion',
      }, () => deleteRuneMessage(socket, chatJid, targetMsg, this.logger));
      if (execution.exempt) return { ok: true, exempt: true };
      if (execution.failed) return { ok: false, reason: execution.error };
      return execution.result;
    };

    const extraLines = [];
    for (const copy of observed.extraDeletes || []) {
      const result = await deleteSpamMessage(copy);
      if (result.exempt) return false;
      if (!result.ok) extraLines.push(`Repeat delete failed: ${result.reason}`);
    }

    if (!observed.enforce) {
      const deletion = await deleteSpamMessage(msg);
      if (deletion.exempt) return false;
      if (!deletion.ok) extraLines.push(`Delete failed: ${deletion.reason}`);
      if (extraLines.length) {
        try {
          await socket.sendMessage(chatJid, { text: spamFailureText(extraLines) });
        } catch (error) {
          this.logger.warn(`Spam rune continued-burst notice failed: ${error.message}`);
        }
      }
      return true;
    }

    const result = await enforceRuneViolation({
      db: this.db,
      sock: socket,
      logger: this.logger,
      rune: setting.rune,
      scope: setting.scope,
      chatJid,
      userJid: senderJid,
      mode: setting.mode,
      punishment: setting.punishment,
      msg,
      groupMeta,
      botJid,
      deleteOffending: true,
      extraLines,
    });
    return !result.exempt;
  }

  async applyBotRune({ socket, msg, chatJid, senderJid, groupMeta, botJid, text, mentions, now }) {
    const setting = resolveRuneSetting(this.db, chatJid, 'bot');
    if (!setting.enabled) return false;

    const senderKeys = identityJids(groupMeta, senderJid);
    const protection = moderationGatewayDecision({
      db: this.db,
      feature: 'bot',
      targetJid: senderJid,
      groupJid: chatJid,
      groupMeta,
    });
    if (protection.exempt) {
      this.prefixFlood.clearUsers(senderKeys);
      return false;
    }

    let prefixTimestamps = [];
    if (detectKnownBotPrefix(text)) {
      prefixTimestamps = this.prefixFlood.record(chatJid, senderKeys, now);
    } else {
      prefixTimestamps = this.prefixFlood.get(chatJid, senderKeys, now);
    }

    const signals = crushSignals({
      text,
      mentions,
      message: unwrapMessage(msg.message),
      prefixTimestamps,
    });
    if (setting.mode !== 'crush') return false;
    if (!signals.matched) return false;

    const joinedAt = this.joinTracker.get(chatJid, senderKeys);
    if (!canCrushRemove({ joinedAt, now, signals })) return false;

    const result = await applyBotCrushZone({
      sock: socket,
      db: this.db,
      logger: this.logger,
      groupJid: chatJid,
      groupMeta,
      botJid,
      ownerJid: this.config.ownerJid,
      targetJid: senderJid,
      actorJid: botJid,
      msg,
      joinedAt,
      signals,
      now,
      removalGuard: this.crushRemovals,
    });
    if (result.failures?.length) {
      this.logger.warn(`Bot Rune crush incomplete: ${result.failures.join('; ')}`);
    }
    if (result.exempt) return false;
    return true;
  }

  async handleParticipants(socket, event) {
    const { id: groupJid, participants = [], action } = event || {};
    if (!groupJid || !Array.isArray(participants) || !participants.length) return;
    if (!['add', 'remove'].includes(action)) return;

    const groupMeta = await this.getGroupMetadata(socket, groupJid, { force: true });
    const group = this.db.ensureGroup(groupJid, groupMeta?.subject || null);
    const botJid = normalizeJid(socket.user?.id);

    if (action === 'remove' && typeof this.games?.handlePlayerLeave === 'function') {
      for (const participant of participants) {
        const target = participantJid(participant);
        if (!target) continue;
        await this.games.handlePlayerLeave(groupJid, target, { socket, groupMeta });
      }
    }

    if (action === 'add') {
      for (const participant of participants) {
        const target = participantJid(participant);
        if (!target) continue;
        const identities = participantIdentities(participant);
        this.joinTracker.record(groupJid, identities);

        const isBanned = identities.some((identity) => this.db.isBannedFromGroup(groupJid, identity));
        if (isBanned && isBotAdmin(groupMeta, botJid)) {
          try {
            await socket.groupParticipantsUpdate(groupJid, [target], 'remove');
            this.db.logModeration(groupJid, 'exile-enforced', target, botJid, 'Banned soul tried to re-enter');
          } catch (error) {
            this.logger.warn(`Failed to enforce exile on join: ${error.message}`);
          }
          continue;
        }

        if (target === botJid) {
          const prefix = resolvePrefix({ group, db: this.db, config: this.config });
          await this.safeReply(socket, groupJid, null, fullFrame('👹 DOMAIN CLAIMED', [
            `${this.config.botName} has taken residence.`,
            `Prefix: ${prefix}`,
            `Use ${prefix}arise to witness the bound curses.`,
          ]));
          continue;
        }

        if (!group?.welcome_enabled) continue;
        const template = group.welcome_text || this.config.welcome.defaultText;
        const text = welcomeMessage({
          userJid: target,
          groupName: groupMeta?.subject || group.name || 'this domain',
          memberCount: groupMeta?.size || (groupMeta?.participants?.length ?? 0),
          rules: group.rules || groupMeta?.desc || '',
          time: formatTimestamp(nowSeconds(), {
            locale: this.config.locale,
            timezone: this.config.timezone,
          }),
          template,
          footer: this.config.footer,
        });
        try {
          await socket.sendMessage(groupJid, { text, mentions: [target] });
        } catch (error) {
          this.logger.warn(`Welcome message failed: ${error.message}`);
        }
      }
    }

    if (action === 'remove' && group?.goodbye_enabled) {
      for (const participant of participants) {
        const target = participantJid(participant);
        if (!target || target === botJid) continue;
        const template = group.goodbye_text || this.config.welcome.defaultGoodbyeText;
        const text = goodbyeMessage({
          userJid: target,
          groupName: groupMeta?.subject || group.name || 'this domain',
          memberCount: groupMeta?.size || (groupMeta?.participants?.length ?? 0),
          rules: group.rules || groupMeta?.desc || '',
          time: formatTimestamp(nowSeconds(), {
            locale: this.config.locale,
            timezone: this.config.timezone,
          }),
          template,
          footer: this.config.footer,
        });
        try {
          await socket.sendMessage(groupJid, { text, mentions: [target] });
        } catch (error) {
          this.logger.warn(`Goodbye message failed: ${error.message}`);
        }
      }
    }
  }
}

export { MessageHandler, describePermissions, displayMention, randomInt };
