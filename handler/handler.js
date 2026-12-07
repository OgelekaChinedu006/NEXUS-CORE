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
} from '../lib/helpers.js';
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
    this.crushRemovals = new Set();
    this.pruneTimer = setInterval(() => this.pruneCaches(), 60000);
    this.pruneTimer.unref?.();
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
      this.horus.handleUpdates(socket, updates).catch((error) => {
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
    this.games.shutdown();
    this.detach();
    this.sweepConfirmations.clear();
    clearInterval(this.pruneTimer);
  }

  pruneCaches() {
    const now = Date.now();
    for (const [key, entry] of this.metadataCache) {
      if (entry.expiresAt < now) this.metadataCache.delete(key);
    }
    for (const [key, expiresAt] of this.cooldowns) {
      if (expiresAt < now) this.cooldowns.delete(key);
    }
    for (const [key, expiresAt] of this.noticeBuckets) {
      if (expiresAt < now) this.noticeBuckets.delete(key);
    }
    for (const [key, timestamps] of this.rateBuckets) {
      const fresh = timestamps.filter((stamp) => now - stamp < this.config.rateLimit.windowMs);
      if (fresh.length) this.rateBuckets.set(key, fresh);
      else this.rateBuckets.delete(key);
    }
    try {
      this.db.pruneProcessedMessages(86400);
    } catch (error) {
      this.logger.debug(`Message dedupe prune failed: ${error.message}`);
    }
    try {
      this.horus.prune(now);
    } catch (error) {
      this.logger.debug(`Horus cache prune failed: ${error.message}`);
    }
    try {
      this.statusCache.prune(now);
    } catch (error) {
      this.logger.debug(`Status cache prune failed: ${error.message}`);
    }
    try {
      this.joinTracker.prune(now);
      this.prefixFlood.prune(now);
      this.spamTracker.prune(now);
    } catch (error) {
      this.logger.debug(`Rune tracker prune failed: ${error.message}`);
    }
    try {
      this.db.runes?.pruneEvents?.(86400);
    } catch (error) {
      this.logger.debug(`Rune event prune failed: ${error.message}`);
    }
    try {
      this.db.profanity?.pruneEvents?.(86400);
    } catch (error) {
      this.logger.debug(`Profanity event prune failed: ${error.message}`);
    }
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

    if (isExemptFromRunes({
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
    })) return;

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
      revokeResult = await revokeGroupStatus(socket, {
        groupJid,
        messageId,
        authorJid,
        logger: this.logger,
      });
    }

    const extraLines = revokeResult.relaySucceeded
      ? ['The revoke was relayed; WhatsApp deletion confirmation is unavailable.']
      : [`Group Status revoke failed: ${revokeResult.reason}`];

    await enforceRuneViolation({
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
    if (isExemptFromRunes({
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

    this.horus.observeUpsert(socket, msg, {
      chatJid,
      senderJid,
      fromMe: Boolean(key.fromMe),
    });

    const isOwner = Boolean(ownerJid && (senderJid === ownerJid || senderIds.includes(ownerJid)));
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
    } catch (error) {
      if (error instanceof CommandError && error.expose) {
        await this.safeReply(socket, chatJid, msg, errorResponse(error.message));
      } else {
        this.logger.error(`Command ${command.name} failed: ${error.message}`);
        await this.safeReply(socket, chatJid, msg, errorResponse(
          'The curse collapsed before completion. Nothing was silently accepted.',
        ));
      }
    }
  }

  createContext({
    socket,
    msg,
    chatJid,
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
    return {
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
      reply: (text, options = {}) => {
        if (aborted) return Promise.resolve(null);
        return this.safeReply(socket, chatJid, msg, text, options);
      },
      replyContent: (content, options = {}) => {
        if (aborted) return Promise.resolve(null);
        return socket.sendMessage(chatJid, content, { quoted: msg, ...options });
      },
      refreshGroupMeta: () => this.getGroupMetadata(socket, chatJid, { force: true }),
    };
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
        const eventId = `mention:${chatJid}:${msg.key?.id || ''}`;
        if (!this.db.runes.claimEvent(eventId, 'mention')) return true;
        const targetMsg = moderationTargetMessage(msg);
        await enforceRuneViolation({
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
        return true;
      }
    }

    const linkSetting = resolveRuneSetting(this.db, chatJid, 'link');
    if (linkSetting.enabled && detectLink(text, unwrapped)) {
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
      });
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
      const eventId = `profanity:${chatJid}:${msg.key?.id || ''}`;
      if (!this.db.profanity.claimEvent(eventId)) return true;
      await enforceProfanityViolation({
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
      return true;
    }

    return false;
  }

  async enforceGroupRune({ socket, msg, chatJid, senderJid, groupMeta, botJid, setting }) {
    await enforceRuneViolation({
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
    return true;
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

    const extraLines = [];
    for (const copy of observed.extraDeletes || []) {
      const result = await deleteRuneMessage(socket, chatJid, copy, this.logger);
      if (!result.ok) extraLines.push(`Repeat delete failed: ${result.reason}`);
    }

    if (!observed.enforce) {
      const deletion = await deleteRuneMessage(socket, chatJid, msg, this.logger);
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

    await enforceRuneViolation({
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
    return true;
  }

  async applyBotRune({ socket, msg, chatJid, senderJid, groupMeta, botJid, text, mentions, now }) {
    const setting = resolveRuneSetting(this.db, chatJid, 'bot');
    if (!setting.enabled) return false;

    const senderKeys = identityJids(groupMeta, senderJid);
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
