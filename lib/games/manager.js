import crypto from 'node:crypto';
import { CommandError, normalizeJid } from '../helpers.js';

const DEFAULT_MAX_PENDING_OPERATIONS = 500;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Per-chat game session manager.
 *
 * One session per chat. A session owns its timers, which are cleared when the
 * session ends or the manager shuts down, and which only fire while that exact
 * session (by id) is still the current one for its chat.
 *
 * A game object only needs `onText(session, input, api)`. `api` offers:
 *   api.send(content, options) -> resolves the socket at call time; never throws;
 *                                 returns null when nothing could be sent.
 *   api.end()                  -> ends this session (no-op if already replaced/ended).
 */
export class GameManager {
  constructor({
    getSocket = () => null,
    logger = null,
    maxSessions = 500,
    maxPendingOperations = DEFAULT_MAX_PENDING_OPERATIONS,
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  } = {}) {
    this.getSocket = typeof getSocket === 'function' ? getSocket : () => null;
    this.logger = logger;
    this.maxSessions = Math.max(1, Number(maxSessions) || 500);
    this.maxPendingOperations = Math.max(
      1,
      Number(maxPendingOperations) || DEFAULT_MAX_PENDING_OPERATIONS,
    );
    this.shutdownTimeoutMs = Math.max(1, Number(shutdownTimeoutMs) || DEFAULT_SHUTDOWN_TIMEOUT_MS);
    this.sessions = new Map();
    this.pendingOperations = new Set();
    this.shuttingDown = false;
    this.shutdownPromise = null;
  }

  start(chatJid, { type, game, starterJid = null, data = {}, socket = null } = {}) {
    if (this.shuttingDown) {
      throw new CommandError('Game sessions are shutting down. Try again after reconnecting.');
    }
    if (!chatJid || typeof chatJid !== 'string') {
      throw new TypeError('A game session needs a chat JID.');
    }
    if (!game || typeof game.onText !== 'function') {
      throw new TypeError('A game must provide an onText(session, input, api) function.');
    }
    const existing = this.sessions.get(chatJid);
    if (existing) {
      throw new CommandError(
        `A ${existing.type} game is already running in this chat. Finish it or end it with endgame first.`,
      );
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new CommandError('Too many active games are running. Try again after one finishes.');
    }

    const session = {
      id: crypto.randomUUID(),
      chatJid,
      type: String(type || 'game'),
      game,
      starterJid: normalizeJid(starterJid),
      data,
      startedAt: Date.now(),
      socket: socket || this.#currentSocket(),
      ended: false,
      timers: new Map(),
      operationTail: null,
      finalSendAllowed: false,
      operationActive: false,
    };
    session.setTimer = (name, ms, fn) => this.#setTimer(session, name, ms, fn);
    session.clearTimer = (name) => this.#clearTimer(session, name);
    session.api = {
      send: (content, options) => this.#send(session, content, options),
      end: () => {
        if (
          this.shuttingDown
          || session.ended
          || this.sessions.get(session.chatJid) !== session
        ) {
          session.finalSendAllowed = false;
          return false;
        }
        if (session.operationActive) {
          session.finalSendAllowed = true;
          return this.#finish(session, { preserveFinalSend: true });
        }
        session.finalSendAllowed = false;
        return this.#finish(session);
      },
    };

    this.sessions.set(chatJid, session);
    return session;
  }

  get(chatJid) {
    return this.sessions.get(chatJid) || null;
  }

  hasSession(chatJid) {
    return this.sessions.has(chatJid);
  }

  /** Ends the chat's session (clearing its timers). Returns it, or null if none. */
  end(chatJid) {
    const session = this.sessions.get(chatJid);
    if (!session) return null;
    this.#finish(session);
    return session;
  }

  /**
   * Routes a plain (non-command) message to the chat's game, if any.
   * Resolves true when a session handled it, false otherwise. Never rejects:
   * errors thrown by a game are logged and isolated.
   */
  async handleText(input) {
    if (this.shuttingDown) return false;
    const chatJid = input?.chatJid;
    const session = chatJid ? this.sessions.get(chatJid) : null;
    if (!session) return false;
    const operation = this.#trackOperation(session, 'handleText', () => (
      session.game.onText(session, input, session.api)
    ));
    if (!operation) return false;
    await operation;
    return true;
  }

  /**
   * Lets the chat's game react to a participant leaving the group.
   * Resolves true when a game handled the departure, false otherwise.
   * Errors thrown by a game are logged and isolated.
   */
  async handlePlayerLeave(chatJid, playerJid, input = {}) {
    if (this.shuttingDown) return false;
    const session = chatJid ? this.sessions.get(chatJid) : null;
    if (!session) return false;
    const handler = session.game?.onPlayerLeave || session.game?.onLeave;
    if (typeof handler !== 'function') return false;
    const operation = this.#trackOperation(session, 'handlePlayerLeave', () => (
      handler.call(session.game, session, playerJid, session.api, input)
    ));
    if (!operation) return false;
    await operation;
    return true;
  }

  handleParticipantLeave(chatJid, playerJid, input = {}) {
    return this.handlePlayerLeave(chatJid, playerJid, input);
  }

  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    for (const session of [...this.sessions.values()]) this.#finish(session);
    this.sessions.clear();
    const pending = [...this.pendingOperations];
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), this.shutdownTimeoutMs);
    });
    this.shutdownPromise = Promise.race([
      Promise.allSettled(pending).then(() => true),
      timeout,
    ]).then((idle) => {
      clearTimeout(timer);
      if (!idle) {
        this.#logError(
          `Game shutdown wait timed out after ${this.shutdownTimeoutMs}ms; ended sessions cannot send further messages.`,
        );
      }
      return idle;
    });
    return this.shutdownPromise;
  }

  #currentSocket() {
    try {
      return this.getSocket() || null;
    } catch {
      return null;
    }
  }

  #logError(message) {
    try {
      this.logger?.error?.(message);
    } catch {
      // Logging must never break game handling.
    }
  }

  #finish(session, { preserveFinalSend = false } = {}) {
    const wasCurrent = this.sessions.get(session.chatJid) === session;
    if (wasCurrent) this.sessions.delete(session.chatJid);
    session.ended = true;
    if (!preserveFinalSend || this.shuttingDown) session.finalSendAllowed = false;
    for (const timer of session.timers.values()) clearTimeout(timer);
    session.timers.clear();
    return wasCurrent;
  }

  #clearTimer(session, name) {
    const timer = session.timers.get(name);
    if (timer === undefined) return false;
    clearTimeout(timer);
    session.timers.delete(name);
    return true;
  }

  #setTimer(session, name, ms, fn) {
    if (typeof fn !== 'function') throw new TypeError('A session timer needs a callback.');
    if (!Number.isFinite(ms) || ms < 0) throw new TypeError('A session timer needs a non-negative delay.');
    if (session.ended) return false;
    this.#clearTimer(session, name);

    const timer = setTimeout(() => {
      if (session.timers.get(name) === timer) session.timers.delete(name);
      const current = this.sessions.get(session.chatJid);
      if (session.ended || !current || current.id !== session.id) return;
      this.#trackOperation(session, `timer "${name}"`, () => fn(session, session.api));
    }, ms);
    timer?.unref?.();
    session.timers.set(name, timer);
    return true;
  }

  async #send(session, content, options) {
    try {
      if (this.shuttingDown) return null;
      if (!session.ended) {
        if (this.sessions.get(session.chatJid) !== session) return null;
      } else if (session.finalSendAllowed) {
        const replacement = this.sessions.get(session.chatJid);
        if (replacement && replacement !== session) {
          session.finalSendAllowed = false;
          return null;
        }
      } else {
        return null;
      }
      if (session.ended) session.finalSendAllowed = false;
      const socket = this.#currentSocket() || session.socket;
      if (!socket || typeof socket.sendMessage !== 'function') return null;
      const payload = typeof content === 'string' ? { text: content } : content;
      if (!payload || typeof payload !== 'object') return null;
      return await socket.sendMessage(session.chatJid, payload, options ?? undefined);
    } catch (error) {
      try {
        this.logger?.warn?.(`Game message failed: ${error?.message}`);
      } catch {
        // Ignore logger failures.
      }
      return null;
    }
  }

  #trackOperation(session, label, work) {
    if (this.shuttingDown || session.ended
      || this.sessions.get(session.chatJid) !== session) return null;
    if (this.pendingOperations.size >= this.maxPendingOperations) {
      this.#logError(
        `Game operation capacity reached (${this.maxPendingOperations}); rejected ${label} for ${session.chatJid}.`,
      );
      return null;
    }

    const previous = session.operationTail;
    let resolveOperation;
    const operation = new Promise((resolve) => { resolveOperation = resolve; });
    const finish = (result) => {
      session.operationActive = false;
      session.finalSendAllowed = false;
      this.pendingOperations.delete(operation);
      if (session.operationTail === operation) session.operationTail = null;
      resolveOperation(result);
    };
    const execute = () => {
      if (this.shuttingDown || session.ended
        || this.sessions.get(session.chatJid) !== session) {
        finish(false);
        return;
      }
      session.operationActive = true;
      let result;
      try {
        result = work();
      } catch (error) {
        this.#logError(`Game "${session.type}" ${label} failed: ${error?.message}`);
        finish(false);
        return;
      }
      Promise.resolve(result).then(
        (value) => finish(value),
        (error) => {
          this.#logError(`Game "${session.type}" ${label} failed: ${error?.message}`);
          finish(false);
        },
      );
    };

    this.pendingOperations.add(operation);
    session.operationTail = operation;
    if (previous) previous.then(execute, execute);
    else execute();
    return operation;
  }
}

export function createGameManager(options = {}) {
  return new GameManager(options);
}