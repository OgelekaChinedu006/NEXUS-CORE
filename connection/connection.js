import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { BOT_NAME } from '../config/config.js';
import { isUserJid, normalizeJid } from '../lib/helpers.js';

const PERMANENT_CLOSE_CODES = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.connectionReplaced,
]);
const OWNER_NOTIFY_SHUTDOWN_TIMEOUT_MS = 5000;

const CONNECTION_STATES = new Set([
  'idle',
  'connecting',
  'pairing',
  'qr',
  'open',
  'reconnecting',
  'closed',
  'logged_out',
  'conflict',
  'failed',
]);

function isValidWhatsAppVersion(version) {
  return Array.isArray(version)
    && version.length === 3
    && [...version].every((part) => Number.isSafeInteger(part) && part > 0);
}

const WA_VERSION_FETCH_TIMEOUT_MS = 10_000;
const LAST_KNOWN_GOOD_VERSION_FILE = 'wa-web-version.json';
const BAILEYS_VERSION_SOURCE_URL =
  'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';

export async function resolveWhatsAppWebVersion({
  fetchVersion = fetchLatestWaWebVersion,
  fetchBaileysVersion = fetchLatestBaileysVersionAbortable,
  persistedVersion = null,
  timeoutMs = WA_VERSION_FETCH_TIMEOUT_MS,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('The WhatsApp Web version fetch timeout must be a positive safe integer.');
  }

  const live = await fetchVersionWithTimeout(fetchVersion, timeoutMs);
  if (isLatestVersionResult(live.result)) {
    return { version: [...live.result.version], isLatest: true, source: 'live' };
  }

  const liveWarning = live.warning || describeVersionFailure(live.result, 'Live version lookup failed');
  if (isUsableFallbackVersion(persistedVersion)) {
    return {
      version: [...persistedVersion],
      isLatest: false,
      source: 'last-known-good',
      warning: liveWarning,
    };
  }

  const baileys = await fetchVersionWithTimeout(fetchBaileysVersion, timeoutMs);
  if (isLatestVersionResult(baileys.result) && isUsableFallbackVersion(baileys.result.version)) {
    return {
      version: [...baileys.result.version],
      isLatest: false,
      source: 'baileys',
      warning: liveWarning,
    };
  }

  const baileysWarning = baileys.warning
    || describeVersionFailure(baileys.result, 'Baileys version lookup failed');
  throw new Error(
    `No usable WhatsApp Web version is available. Live lookup: ${liveWarning}; Baileys fallback: ${baileysWarning}.`,
  );
}

async function fetchLatestBaileysVersionAbortable({ signal } = {}) {
  try {
    const response = await fetch(BAILEYS_VERSION_SOURCE_URL, {
      method: 'GET',
      signal,
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch latest Baileys version: ${response.statusText}`);
    }

    const text = await response.text();
    const versionMatch = text.match(/const version = \[(\d+),\s*(\d+),\s*(\d+)\]/);
    if (!versionMatch) {
      throw new Error('Could not parse version from Defaults/index.ts');
    }

    return {
      version: versionMatch.slice(1).map(Number),
      isLatest: true,
    };
  } catch (error) {
    return {
      version: [...DEFAULT_CONNECTION_CONFIG.version],
      isLatest: false,
      error,
    };
  }
}

function isLatestVersionResult(result) {
  return Boolean(
    result
      && typeof result === 'object'
      && !Array.isArray(result)
      && result.isLatest === true
      && isValidWhatsAppVersion(result.version),
  );
}

function isUsableFallbackVersion(version) {
  return isValidWhatsAppVersion(version)
    && !version.every((part, index) => part === DEFAULT_CONNECTION_CONFIG.version[index]);
}

function describeVersionFailure(result, fallback) {
  return typeof result?.error?.message === 'string' && result.error.message
    ? result.error.message
    : fallback;
}

async function fetchVersionWithTimeout(fetchVersion, timeoutMs) {
  const controller = new AbortController();
  const timedOut = Symbol('timedOut');
  let timeout;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fetchVersion({ signal: controller.signal })),
      new Promise((resolve) => {
        timeout = setTimeout(() => {
          resolve(timedOut);
          controller.abort();
        }, timeoutMs);
      }),
    ]);
    return result === timedOut
      ? { warning: `Version lookup timed out after ${timeoutMs}ms` }
      : { result };
  } catch (error) {
    return { warning: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timeout);
  }
}

function lastKnownGoodVersionPath(sessionDir) {
  return path.join(sessionDir, LAST_KNOWN_GOOD_VERSION_FILE);
}

function readLastKnownGoodVersion(sessionDir, logger) {
  try {
    const stored = JSON.parse(fs.readFileSync(lastKnownGoodVersionPath(sessionDir), 'utf8'));
    if (isUsableFallbackVersion(stored?.version)) return [...stored.version];
    logger.warn('Persisted WhatsApp Web version is invalid; ignoring it.');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn('Persisted WhatsApp Web version could not be read; ignoring it.');
    }
  }
  return null;
}

function persistLastKnownGoodVersion(sessionDir, version, logger) {
  if (!isValidWhatsAppVersion(version)) return;
  const target = lastKnownGoodVersionPath(sessionDir);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version }), { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The persistence failure is reported below.
    }
    logger.warn(`Could not persist the successful WhatsApp Web version: ${error.message}`);
  }
}

export function resolvePrivateOwnerJid(value) {
  const jid = normalizeJid(value);
  if (!jid || !isUserJid(jid)) return null;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) {
    return null;
  }
  return jid;
}

export function buildConnectionSuccessMessage({
  botName = BOT_NAME,
  prefix = '!',
  version,
  commandCount,
} = {}) {
  const lines = [
    `╭━━━〔 ${botName || BOT_NAME} 〕━━━╮`,
    '┃ STATUS: ONLINE',
    '┃ CONNECTION: SUCCESSFUL',
    `┃ PREFIX: ${prefix || '!'}`,
  ];
  if (version) lines.push(`┃ VERSION: ${version}`);
  if (commandCount != null && Number.isFinite(Number(commandCount))) {
    lines.push(`┃ COMMANDS: ${Number(commandCount)}`);
  }
  lines.push('┃ SYSTEM: READY', '╰━━━━━━━━━━━━━━━━━━━━╯');
  return lines.join('\n');
}

export async function notifyOwnerConnectionSuccess({
  socket,
  config,
  logger,
  commandCount,
} = {}) {
  const ownerJid = resolvePrivateOwnerJid(config?.ownerJid);
  if (!ownerJid) {
    logger?.warn('Owner JID is missing or invalid; connection notification skipped.');
    return { sent: false, reason: 'invalid-owner' };
  }
  if (!socket || typeof socket.sendMessage !== 'function') {
    logger?.warn('No socket available for owner connection notification.');
    return { sent: false, reason: 'no-socket' };
  }

  const text = buildConnectionSuccessMessage({
    botName: config?.botName,
    prefix: config?.prefix,
    version: config?.version,
    commandCount,
  });

  try {
    await socket.sendMessage(ownerJid, { text });
    return { sent: true, jid: ownerJid };
  } catch (error) {
    logger?.warn(`Owner connection notification failed: ${error.message}`);
    return { sent: false, reason: 'send-failed' };
  }
}

export function computeBackoff(attempt, {
  baseDelayMs = 3000,
  maxDelayMs = 60000,
  jitter = 0.2,
  random = Math.random,
} = {}) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (safeAttempt - 1));
  const spread = exponential * Math.max(0, Math.min(1, jitter));
  const value = exponential - spread + random() * spread * 2;
  return Math.min(maxDelayMs, Math.max(0, Math.round(value)));
}

function closeCode(lastDisconnect) {
  return (
    lastDisconnect?.error?.output?.statusCode ??
    lastDisconnect?.error?.statusCode ??
    lastDisconnect?.error?.output?.payload?.statusCode ??
    null
  );
}

function messageKeyCacheId(key, participant = key?.participant) {
  const remoteJid = normalizeJid(key?.remoteJid);
  if (!key?.id || !remoteJid) return null;
  if (remoteJid.endsWith('@g.us')) {
    const groupParticipant = normalizeJid(participant);
    return groupParticipant
      ? JSON.stringify([remoteJid, groupParticipant, key.id])
      : null;
  }
  return JSON.stringify([remoteJid, key.id]);
}

function sentMessageCacheId(key) {
  const remoteJid = normalizeJid(key?.remoteJid);
  if (!key?.id || !remoteJid || typeof key.fromMe !== 'boolean') return null;
  // RC14 uses a group retry's participant field for the retry requester.
  return JSON.stringify([remoteJid, key.fromMe, key.id]);
}

export function createSentMessageCache({
  maxEntries = 200,
  ttlMs = 60 * 60 * 1000,
  now = Date.now,
} = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive integer');
  }
  if (!Number.isFinite(ttlMs) || ttlMs < 1) {
    throw new RangeError('ttlMs must be a positive number');
  }

  const entries = new Map();
  const cleanup = () => {
    const time = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= time) entries.delete(id);
    }
    return entries.size;
  };

  return {
    get(id) {
      const entry = entries.get(id);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(id);
        return undefined;
      }
      return entry.message;
    },
    set(id, message) {
      if (!id || !message) return false;
      cleanup();
      entries.delete(id);
      entries.set(id, { message, expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return true;
    },
    cleanup,
    clear() {
      entries.clear();
    },
    get size() {
      cleanup();
      return entries.size;
    },
  };
}

export class ConnectionManager extends EventEmitter {
  constructor({
    config,
    logger,
    getCommandCount,
    ownerNotifyTimeoutMs = OWNER_NOTIFY_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.ownerNotifyTimeoutMs = Math.max(1, Number(ownerNotifyTimeoutMs) || OWNER_NOTIFY_SHUTDOWN_TIMEOUT_MS);
    this.getCommandCount = typeof getCommandCount === 'function' ? getCommandCount : null;
    this.socket = null;
    this.socketVersion = null;
    this.pendingCredentialWrites = new Set();
    this.credentialWriteTail = Promise.resolve();
    this.sentMessages = createSentMessageCache({
      maxEntries: config?.soundSticker?.resendCacheSize ?? 200,
      ttlMs: config?.soundSticker?.resendCacheTtlMs ?? 60 * 60 * 1000,
    });
    this.messageKeys = createSentMessageCache({
      maxEntries: 5000,
      ttlMs: 14 * 24 * 60 * 60 * 1000,
    });
    this.state = 'idle';
    this.started = false;
    this.stopping = false;
    this.credentialWriteAdmissionClosed = false;
    this.starting = false;
    this.reconnectTimer = null;
    this.pairingTimer = null;
    this.pairingRequested = false;
    this.pairingFailed = false;
    this.reconnectAttempt = 0;
    this.openedAt = null;
    this.socketGeneration = 0;
    this.lifecycleGeneration = 0;
    this.stopPromise = null;
    this.restartPromise = null;
    this._ownerNotifySentForOpen = false;
    this._ownerNotifyInFlight = false;
    this._ownerNotifyPromise = null;
    this.baileysLogger = pino({ level: 'silent' });
  }

  get isOpen() {
    return this.state === 'open' && Boolean(this.socket);
  }

  get uptimeMs() {
    return this.openedAt ? Date.now() - this.openedAt : 0;
  }

  _setState(next) {
    if (!CONNECTION_STATES.has(next)) throw new Error(`Unknown connection state: ${next}`);
    if (this.state === next) return;
    const previous = this.state;
    this.state = next;
    this.emit('state', { state: next, previous });
  }

  async start() {
    if (this.stopping) return;
    if (this.starting || ['connecting', 'pairing', 'qr', 'open', 'reconnecting'].includes(this.state)) {
      return;
    }
    this.started = true;
    this.starting = true;
    this._setState('connecting');
    try {
      await this._connect();
    } catch (error) {
      this.logger.error(`Socket creation failed: ${error.message}`);
      this._scheduleReconnect(false);
    } finally {
      this.starting = false;
    }
  }

  async _connect() {
    if (this.stopping) return;
    const lifecycleGeneration = this.lifecycleGeneration;
    const socketGeneration = ++this.socketGeneration;
    this.logger.info(`Starting connection attempt for socket generation ${socketGeneration}.`);
    this._replaceSocket(null);
    fs.mkdirSync(this.config.sessionDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.config.sessionDir);
    if (this.stopping || lifecycleGeneration !== this.lifecycleGeneration) return;

    const persistedVersion = readLastKnownGoodVersion(this.config.sessionDir, this.logger);
    let versionResolution;
    try {
      versionResolution = await resolveWhatsAppWebVersion({ persistedVersion });
    } catch (error) {
      this.logger.error(
        `Socket generation ${socketGeneration}: WA Web version resolution failed: ${error.message}`,
      );
      throw error;
    }
    const { version } = versionResolution;
    if (versionResolution.source === 'live') {
      this.logger.info(
        `Socket generation ${socketGeneration}: live WA Web version resolved ([${version.join(',')}]).`,
      );
    } else {
      this.logger.warn(
        `Socket generation ${socketGeneration}: ${versionResolution.source} version fallback selected ([${version.join(',')}]); live lookup failed: ${versionResolution.warning}.`,
      );
    }

    if (this.stopping || lifecycleGeneration !== this.lifecycleGeneration) return;

    const socket = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: state.keys,
      },
      logger: this.baileysLogger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      emitOwnEvents: false,
      defaultQueryTimeoutMs: 60000,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      getMessage: async (key) => this.getMessage(key),
    });

    if (this.stopping) {
      try {
        socket.end(undefined);
      } catch {
        // Abandoned before listeners were attached.
      }
      return;
    }
    this._trackSocketMessageKeys(socket);
    this._replaceSocket(socket);
    this.socketVersion = [...version];
    this.pairingRequested = false;
    this.pairingFailed = false;

    socket.ev.on('creds.update', () => this._trackCredentialWrite(saveCreds));
    socket.ev.on('connection.update', (update) => this._handleUpdate(socket, update));
    this.emit('socket', socket);

    if (
      this.config.auth.method === 'pairing' &&
      this.config.auth.pairingNumber &&
      !state.creds.registered
    ) {
      this._requestPairingCode(socket);
    }
  }

  _requestPairingCode(socket) {
    if (this.pairingRequested || this.pairingTimer) return;
    this.pairingRequested = true;
    this._setState('pairing');
    this.pairingTimer = setTimeout(async () => {
      this.pairingTimer = null;
      if (this.socket !== socket || this.state === 'open' || this.stopping) return;
      try {
        const code = await socket.requestPairingCode(this.config.auth.pairingNumber);
        if (!code) throw new Error('empty pairing code');
        process.stdout.write(
          [
            '',
            '╭━━━〔 PAIRING CODE 〕━━━╮',
            `┃ ${code}`,
            '╰━━━━━━━━━━━━━━━━━━━━╯',
            'Enter this code in WhatsApp > Linked Devices.',
            'This code is shown once and is never written to logs or disk.',
            '',
          ].join('\n'),
        );
        this.emit('pairing-code');
      } catch (error) {
        this.pairingFailed = true;
        this.logger.warn(`Pairing-code request failed: ${error.message}`);
        this.emit('pairing-failed');
      }
    }, 3000);
  }

  _handleUpdate(socket, { connection, lastDisconnect, qr, isNewLogin }) {
    // Ignore events from a socket that is no longer the current one.
    if (this.socket !== socket) return;

    if (qr) {
      this.emit('qr');
      if (this.config.auth.method === 'qr' || this.pairingFailed) {
        this._setState('qr');
        qrcode.generate(qr, { small: true }, (rendered) => {
          process.stdout.write(`\n${rendered}\nScan with WhatsApp > Linked Devices.\n\n`);
        });
      }
    }

    if (connection === 'open') {
      this.reconnectAttempt = 0;
      this.openedAt = Date.now();
      this.pairingFailed = false;
      if (this.socketVersion) {
        persistLastKnownGoodVersion(this.config.sessionDir, this.socketVersion, this.logger);
      }
      if (this.pairingTimer) {
        clearTimeout(this.pairingTimer);
        this.pairingTimer = null;
      }
      this._setState('open');
      this.logger.info('Connection opened.');
      if (isNewLogin) this.logger.info('New WhatsApp session registered.');
      this._notifyOwnerOnOpen(socket);
      this.emit('ready', this.socket);
      return;
    }

    if (connection === 'close') {
      const code = closeCode(lastDisconnect);
      const rawError = lastDisconnect?.error?.message;
      const details = rawError ? `; error=${rawError}` : '';
      const attemptedVersion = this.socketVersion
        ? `[${this.socketVersion.join(',')}]`
        : 'unknown';
      this.openedAt = null;
      this._resetOwnerNotifyGate();
      this._disposeSocket();
      if (this.stopping) {
        this._setState('closed');
        return;
      }

      if (code === DisconnectReason.loggedOut) {
        this._setState('logged_out');
        this.logger.error(
          `WhatsApp session logged out while using WA Web version ${attemptedVersion}. Manual reauthentication is required; no reconnect will be attempted.`,
        );
        this.emit('logged-out', { code });
        return;
      }

      if (code === DisconnectReason.forbidden) {
        this._setState('failed');
        this.logger.error(
          `WhatsApp rejected this session (403) while using WA Web version ${attemptedVersion}. No reconnect loop will be started.`,
        );
        this.emit('failed', { code, permanent: true });
        return;
      }

      if (code === DisconnectReason.connectionReplaced) {
        this._setState('conflict');
        this.logger.error(
          `Connection replaced by another session while using WA Web version ${attemptedVersion}. This socket will stay closed to prevent duplicates.`,
        );
        this.emit('conflict', { code });
        return;
      }

      if (PERMANENT_CLOSE_CODES.has(code)) {
        this._setState('failed');
        this.emit('failed', { code, permanent: true });
        return;
      }

      this.logger.warn(
        `Socket generation ${this.socketGeneration} closed (raw code ${code ?? 'unknown'}${details}; WA Web version ${attemptedVersion}); scheduling recovery.`,
      );
      this._scheduleReconnect(code === DisconnectReason.restartRequired);
    }
  }

  _scheduleReconnect(immediate = false) {
    if (this.stopping || this.reconnectTimer) return;
    if (this.reconnectAttempt >= this.config.reconnect.maxAttempts) {
      this._setState('failed');
      this.logger.error(
        `Reconnect limit reached (${this.config.reconnect.maxAttempts} attempts). Awaiting manual reawakening.`,
      );
      this.emit('failed', { code: null, permanent: false, exhausted: true });
      return;
    }

    this.reconnectAttempt += 1;
    const delay = immediate
      ? 0
      : computeBackoff(this.reconnectAttempt, this.config.reconnect);

    this._setState('reconnecting');
    this.logger.info(`Reconnect attempt ${this.reconnectAttempt}/${this.config.reconnect.maxAttempts} in ${delay}ms.`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      this.starting = true;
      this._connect()
        .catch((error) => {
          this.logger.error(`Reconnect failed: ${error.message}`);
          this._scheduleReconnect(false);
        })
        .finally(() => {
          this.starting = false;
        });
    }, delay);
  }

  _endSocket(socket) {
    if (!socket) return;
    try {
      socket.end(undefined);
    } catch (error) {
      this.logger?.debug?.(`Socket end failed: ${error.message}`);
    }
  }

  _disposeSocket() {
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.socketVersion = null;
    if (!socket) return;
    this.messageKeys.clear();
    try {
      socket.ev.removeAllListeners();
    } catch {
      // Already disposed.
    }
    this.emit('socket-disposed', socket);
  }

  _replaceSocket(nextSocket) {
    const previous = this.socket;
    if (previous && previous !== nextSocket) {
      this._disposeSocket();
      this._endSocket(previous);
    }
    this.socket = nextSocket;
  }

  _clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = null;
    }
  }

  async _awaitOwnerNotify() {
    if (!this._ownerNotifyPromise) return;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), this.ownerNotifyTimeoutMs);
    });
    try {
      const completed = await Promise.race([
        this._ownerNotifyPromise.then(() => true, () => true),
        timeout,
      ]);
      if (!completed) {
        this.logger.warn(
          `Owner connection notification did not settle within ${this.ownerNotifyTimeoutMs}ms; continuing shutdown.`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  _trackCredentialWrite(saveCreds) {
    if (this.credentialWriteAdmissionClosed) {
      return Promise.resolve();
    }
    const write = this.credentialWriteTail
      .then(() => saveCreds())
      .catch((error) => {
        try {
          this.logger.error(`Authentication credential save failed: ${error.message}`);
        } catch {
          // A logging failure must not break serialized credential persistence.
        }
      });
    this.credentialWriteTail = write;
    this.pendingCredentialWrites.add(write);
    void write.then(() => this.pendingCredentialWrites.delete(write));
    return write;
  }

  async _awaitCredentialWrites() {
    while (this.pendingCredentialWrites.size) {
      await Promise.all([...this.pendingCredentialWrites]);
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.lifecycleGeneration += 1;
      this.stopping = true;
      this.credentialWriteAdmissionClosed = true;
      this.started = false;
      this._clearTimers();
      this.sentMessages.clear();
      this.messageKeys.clear();
      await this._awaitOwnerNotify();
      const socket = this.socket;
      this._disposeSocket();
      this._endSocket(socket);
      await this._awaitCredentialWrites();
      this._setState('closed');
      this.logger.info('Connection stopped.');
    })();
    return this.stopPromise;
  }

  async restart() {
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = (async () => {
      if (this.stopPromise) await this.stopPromise;
      const lifecycleGeneration = ++this.lifecycleGeneration;
      this.stopping = true;
      this.credentialWriteAdmissionClosed = true;
      this._clearTimers();
      await this._awaitOwnerNotify();
      const socket = this.socket;
      this._disposeSocket();
      this._endSocket(socket);
      await this._awaitCredentialWrites();
      if (lifecycleGeneration !== this.lifecycleGeneration) return;
      this.credentialWriteAdmissionClosed = false;
      this.stopping = false;
      this.started = false;
      this.starting = false;
      this.reconnectAttempt = 0;
      this.openedAt = null;
      this._resetOwnerNotifyGate();
      this._setState('idle');
      await this.start();
    })();
    try {
      await this.restartPromise;
    } finally {
      this.restartPromise = null;
    }
  }

  rememberSent(id, message, key) {
    const cacheId = sentMessageCacheId(key && { ...key, id });
    if (!cacheId) {
      this.logger.debug('Skipped sent-message caching because the message key is incomplete.');
      return false;
    }
    return this.sentMessages.set(cacheId, message);
  }

  getMessage(key) {
    const cacheId = sentMessageCacheId(key);
    const message = cacheId ? this.sentMessages.get(cacheId) : undefined;
    if (!message && key?.id) {
      this.logger.debug(`Message resend cache miss for message ${key.id}.`);
    }
    return message;
  }

  rememberMessageKey(key, { participant = key?.participant, socket } = {}) {
    if (socket && this.socket !== socket) return false;
    const cacheId = messageKeyCacheId(key, participant);
    if (!cacheId) return false;
    return this.messageKeys.set(cacheId, { ...key, remoteJid: normalizeJid(key.remoteJid) });
  }

  getMessageKey(key) {
    const cacheId = messageKeyCacheId(key);
    return cacheId ? this.messageKeys.get(cacheId) : undefined;
  }

  _trackSocketMessageKeys(socket) {
    if (typeof socket?.sendMessage === 'function') {
      const sendMessage = socket.sendMessage.bind(socket);
      socket.sendMessage = async (jid, content, ...args) => {
        const sent = await sendMessage(jid, content, ...args);
        if (this.socket === socket) {
          const key = sent?.key;
          this.rememberMessageKey(key, {
            participant: key?.participant || (key?.fromMe === true ? socket.user?.id : undefined),
            socket,
          });
          if (key?.id && sent?.message) {
            this.rememberSent(key.id, sent.message, key);
          }
        }
        return sent;
      };
    }

    if (typeof socket?.relayMessage === 'function') {
      const relayMessage = socket.relayMessage.bind(socket);
      socket.relayMessage = async (jid, message, options) => {
        const result = await relayMessage(jid, message, options);
        if (this.socket === socket && options?.messageId && message) {
          this.rememberSent(options.messageId, message, {
            id: options.messageId,
            remoteJid: jid,
            fromMe: true,
          });
        }
        return result;
      };
    }
  }

  _resolveCommandCount() {
    if (typeof this.getCommandCount !== 'function') return null;
    try {
      const value = this.getCommandCount();
      const count = Number(value);
      return Number.isFinite(count) ? count : null;
    } catch {
      return null;
    }
  }

  _resetOwnerNotifyGate() {
    this._ownerNotifySentForOpen = false;
    this._ownerNotifyInFlight = false;
  }

  _notifyOwnerOnOpen(socket) {
    if (this.stopping) return;
    if (this._ownerNotifySentForOpen || this._ownerNotifyInFlight) return;
    this._ownerNotifySentForOpen = true;
    this._ownerNotifyInFlight = true;
    this._ownerNotifyPromise = notifyOwnerConnectionSuccess({
      socket,
      config: this.config,
      logger: this.logger,
      commandCount: this._resolveCommandCount(),
    })
      .catch((error) => {
        this.logger.warn(`Owner connection notification failed: ${error.message}`);
        return { sent: false, reason: 'send-failed' };
      })
      .finally(() => {
        this._ownerNotifyInFlight = false;
      });
  }
}