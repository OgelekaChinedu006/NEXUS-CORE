import { fullFrame } from './formatter.js';
import {
  generateWAMessageFromContent,
  isJidGroup,
  proto,
} from '@whiskeysockets/baileys';
import { displayMention, normalizeJid } from './helpers.js';
import { canonicalUserJid, identityJids, sameUser, sessionIdentityJids } from './identity.js';
import { isBotAdmin, isGroupAdmin, isGroupCreator, validateModerationTarget } from './permissions.js';
import { removeParticipant } from './moderation.js';
import {
  CRUSH_JOIN_WINDOW_MS,
  CRUSH_MASS_MENTION_COUNT,
  CRUSH_PREFIX_FLOOD_COUNT,
  CRUSH_PREFIX_WINDOW_MS,
  CRUSH_PREFIXES,
  GLOBAL_RUNE_SCOPE,
  GRACE_PUNISH_AT,
  INVITE_URL_PATTERN,
  LINK_URL_PATTERN,
  defaultSpamLimits,
  resolveRuneSetting,
} from './runes.js';
import {
  executeModerationAction,
  moderationGatewayDecision,
} from './moderation-gateway.js';

export {
  CRUSH_JOIN_WINDOW_MS,
  CRUSH_MASS_MENTION_COUNT,
  CRUSH_PREFIX_FLOOD_COUNT,
  CRUSH_PREFIX_WINDOW_MS,
  CRUSH_PREFIXES,
  GRACE_PUNISH_AT,
  INVITE_URL_PATTERN,
  LINK_URL_PATTERN,
  defaultSpamLimits,
};

export const CRUSH_REMOVAL_GUARD_TTL_MS = 60_000;

export const RUNE_OFFENSES = Object.freeze({
  link: 'Smuggling an outside link into the domain',
  mention: 'Mentioning a protected group',
  spam: 'Overwhelming cursed energy (message flood)',
  bot: 'Hostile vessel detected in the domain',
  call: 'Calling the Supreme Being without leave',
  groupstatus: 'Publishing a Group Status without leave',
  sticker: 'Sending a restricted sticker',
  image: 'Sending a restricted image',
  video: 'Sending a restricted video',
  audio: 'Sending restricted audio',
  document: 'Sending a restricted document',
});

export const STATUS_DELETION_UNSUPPORTED =
  'WhatsApp does not permit deleting another person\'s Status.';

export const MERCY_WARNING_COOLDOWN_MS = 2 * 60 * 1000;

const MEDIA_MESSAGE_TYPES = Object.freeze({
  stickerMessage: 'sticker',
  imageMessage: 'image',
  videoMessage: 'video',
  ptvMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
});

const MEDIA_MESSAGE_WRAPPERS = Object.freeze([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
  'futureProofMessage',
]);

export function detectMediaRuneCategory(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 8) return null;
  for (const [type, category] of Object.entries(MEDIA_MESSAGE_TYPES)) {
    if (message[type] && typeof message[type] === 'object') return category;
  }
  for (const wrapper of MEDIA_MESSAGE_WRAPPERS) {
    const nested = message[wrapper]?.message;
    if (nested && typeof nested === 'object') {
      const category = detectMediaRuneCategory(nested, depth + 1);
      if (category) return category;
    }
  }
  return null;
}

const GRACE_WARNING_LINES = Object.freeze({
  1: 'First mark. The Rune has seen you.',
  2: 'Second mark. The Rune grows impatient.',
  3: 'Third mark. One more violation and the configured punishment falls.',
});

function asList(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export function isExemptFromRunes({
  senderJid,
  botJid,
  ownerJid,
  groupMeta,
  groupJid = null,
  db = null,
  isOwner = false,
  isSudo = false,
  isAdmin = false,
  isAlly = false,
} = {}) {
  const sender = normalizeJid(senderJid);
  if (!sender) return true;
  if (isOwner || isSudo || isAdmin || isAlly) return true;
  const ids = identityJids(groupMeta, sender);
  const owner = normalizeJid(ownerJid);
  const bot = normalizeJid(botJid);
  if (owner && (ids.includes(owner) || sameUser(groupMeta, sender, owner))) return true;
  if (bot && (ids.includes(bot) || sameUser(groupMeta, sender, bot))) return true;
  if (isGroupAdmin(groupMeta, sender) || isGroupCreator(groupMeta, sender)) return true;
  if (db) {
    if (ids.some((id) => db.isOperator?.(id))) return true;
    if (groupJid && ids.some((id) => db.isAlly?.(groupJid, id))) return true;
  }
  return false;
}

const USER_FACING_TEXT_KEYS = new Set([
  'conversation',
  'text',
  'caption',
  'selectedDisplayText',
  'selectedButtonId',
  'title',
  'description',
  'contentText',
  'footerText',
  'displayName',
  'name',
  'buttonText',
  'hydratedTitleText',
  'hydratedContentText',
  'hydratedFooterText',
  'matchedText',
]);

const SKIP_SCAN_KEYS = new Set([
  'quotedMessage',
  'quoted',
  'contextInfo',
  'messageContextInfo',
  'jpegThumbnail',
  'scansSidecar',
  'fileEncSha256',
  'fileSha256',
  'mediaKey',
  'mediaKeyTimestamp',
  'directPath',
  'thumbnailDirectPath',
  'url',
  'mediaUrl',
  'thumbnailUrl',
]);

function collectUserFacingText(node, acc = [], depth = 0) {
  if (!node || depth > 8) return acc;
  if (typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) collectUserFacingText(item, acc, depth + 1);
    return acc;
  }
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_SCAN_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      if (USER_FACING_TEXT_KEYS.has(key)) acc.push(value);
      continue;
    }
    if (value && typeof value === 'object') collectUserFacingText(value, acc, depth + 1);
  }
  return acc;
}

function hasInvitePayload(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return false;
  if (Array.isArray(node)) {
    return node.some((item) => item && typeof item === 'object' && hasInvitePayload(item, depth + 1));
  }
  if (node.groupInviteMessage || node.groupInviteMessageV2) return true;
  if (node.inviteCode || node.inviteJid || node.inviteURL || node.inviteUrl) return true;
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_SCAN_KEYS.has(key)) continue;
    if (value && typeof value === 'object' && hasInvitePayload(value, depth + 1)) return true;
  }
  return false;
}

const WHATSAPP_MEDIA_HOST_PATTERN = /(?:^|\/\/)(?:[a-z0-9-]+\.)*(?:cdn\.)?whatsapp\.net\b/i;

function collectLinkCandidates(text) {
  const value = String(text || '');
  if (!value) return [];
  return value.match(new RegExp(LINK_URL_PATTERN.source, 'gi')) || [];
}

function isWhatsAppMediaUrl(url) {
  return WHATSAPP_MEDIA_HOST_PATTERN.test(String(url || ''));
}

export function hasProhibitedLink(text = '') {
  return collectLinkCandidates(text).some((url) => !isWhatsAppMediaUrl(url));
}

export function detectInvite(message, text = '') {
  if (INVITE_URL_PATTERN.test(String(text || ''))) return true;
  if (hasInvitePayload(message)) return true;
  return collectUserFacingText(message).some((value) => INVITE_URL_PATTERN.test(value));
}

export function detectLink(text = '', message = null) {
  if (hasProhibitedLink(text)) return true;
  if (!message) return false;
  if (hasInvitePayload(message)) return true;
  return collectUserFacingText(message).some(
    (value) => hasProhibitedLink(value) || INVITE_URL_PATTERN.test(value),
  );
}

export function detectKnownBotPrefix(text = '') {
  const value = String(text || '');
  if (!value) return false;
  return CRUSH_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export function countMentionedJids(mentions = []) {
  const unique = new Set();
  for (const mention of asList(mentions)) {
    const jid = normalizeJid(mention);
    if (jid) unique.add(jid);
  }
  return unique.size;
}

const GROUP_MENTION_WRAPPERS = [
  'groupMentionedMessage',
  'groupStatusMentionMessage',
];

function pushGroupJid(jids, value) {
  const jid = normalizeJid(value);
  if (jid && jid.endsWith('@g.us') && !jids.includes(jid)) jids.push(jid);
}

function collectGroupMentionData(node, acc, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return acc;
  if (Array.isArray(node)) {
    for (const item of node) collectGroupMentionData(item, acc, depth + 1);
    return acc;
  }
  for (const wrapper of GROUP_MENTION_WRAPPERS) {
    if (node[wrapper]) acc.wrappers.push(wrapper);
  }
  if (node.groupMentions) {
    for (const mention of asList(node.groupMentions)) {
      if (mention && typeof mention === 'object') {
        pushGroupJid(acc.jids, mention.groupJid || mention.jid);
      } else {
        pushGroupJid(acc.jids, mention);
      }
    }
  }
  if (node.mentionedJid) {
    for (const jid of asList(node.mentionedJid)) pushGroupJid(acc.jids, jid);
  }
  if (node.contextInfo) collectGroupMentionData(node.contextInfo, acc, depth + 1);
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_SCAN_KEYS.has(key)) continue;
    if (key === 'groupMentions' || key === 'mentionedJid' || key === 'contextInfo') continue;
    if (value && typeof value === 'object') collectGroupMentionData(value, acc, depth + 1);
  }
  return acc;
}

export function detectGroupMention(message, { groupJid = null } = {}) {
  const acc = { jids: [], wrappers: [] };
  collectGroupMentionData(message, acc);
  const target = normalizeJid(groupJid);
  const mentioned = acc.jids;
  const hasWrapper = acc.wrappers.length > 0;
  if (target) {
    const listed = mentioned.includes(target);
    const wrappedThisChat = hasWrapper && (listed || mentioned.length === 0);
    const ok = listed || wrappedThisChat;
    return {
      ok,
      groupJids: mentioned.length ? mentioned : (hasWrapper ? [target] : []),
      mentionedGroupJid: ok ? target : null,
      wrappers: acc.wrappers,
      viaWrapper: hasWrapper,
    };
  }
  return {
    ok: mentioned.length > 0 || hasWrapper,
    groupJids: mentioned,
    mentionedGroupJid: mentioned[0] || null,
    wrappers: acc.wrappers,
    viaWrapper: hasWrapper,
  };
}

export function isStatusBroadcastMessage(msg) {
  const remote = normalizeJid(msg?.key?.remoteJid);
  return remote === 'status@broadcast';
}

const GROUP_STATUS_CONTENT_TYPES = Object.freeze([
  'conversation',
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'audioMessage',
]);

function unwrapGroupStatusMessage(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 6) return message;
  for (const wrapper of [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
    'deviceSentMessage',
    'futureProofMessage',
  ]) {
    if (message[wrapper]?.message) {
      return unwrapGroupStatusMessage(message[wrapper].message, depth + 1);
    }
  }
  return message;
}

function groupStatusAuthorFromAttributions(message) {
  const contents = message && typeof message === 'object' ? Object.values(message) : [];
  const contexts = [
    message?.contextInfo,
    message?.messageContextInfo,
    ...contents.map((content) => content?.contextInfo),
  ];
  for (const context of contexts) {
    for (const attribution of context?.statusAttributions || []) {
      const author = normalizeJid(attribution?.groupStatus?.authorJid);
      if (author) return author;
    }
  }
  return null;
}

export function extractGroupStatusPublication(msg) {
  const message = unwrapGroupStatusMessage(msg?.message);
  const publication = message?.groupStatusMessageV2;
  if (!publication || typeof publication !== 'object') return null;

  const statusContent = unwrapGroupStatusMessage(publication.message);
  const contentType = GROUP_STATUS_CONTENT_TYPES.find((type) =>
    Object.prototype.hasOwnProperty.call(statusContent || {}, type),
  ) || null;
  const contextInfo = contentType
    ? statusContent?.[contentType]?.contextInfo
    : null;
  const groupJid = normalizeJid(msg?.key?.remoteJid);
  const authorJid = normalizeJid(
    msg?.key?.participant
      || msg?.key?.participantAlt
      || msg?.key?.participantPn
      || msg?.key?.senderPn
      || msg?.participant
      || groupStatusAuthorFromAttributions(statusContent)
      || groupStatusAuthorFromAttributions(message),
  );

  return {
    groupJid,
    messageId: typeof msg?.key?.id === 'string' ? msg.key.id : null,
    authorJid,
    contentType,
    contextInfo,
  };
}

export async function revokeGroupStatus(sock, {
  groupJid,
  messageId,
  authorJid,
  logger,
} = {}) {
  const group = normalizeJid(groupJid);
  const author = normalizeJid(authorJid);
  if (!isJidGroup(group) || !messageId || !author) {
    return {
      relaySucceeded: false,
      deletionConfirmed: false,
      reason: 'The Group Status revoke is missing a valid group, message ID, or author.',
    };
  }
  if (typeof sock?.relayMessage !== 'function') {
    return {
      relaySucceeded: false,
      deletionConfirmed: false,
      reason: 'The socket does not support protocol relays.',
    };
  }

  try {
    const revoke = generateWAMessageFromContent(group, {
      protocolMessage: {
        key: {
          remoteJid: group,
          id: messageId,
          fromMe: false,
          participant: author,
        },
        type: proto.Message.ProtocolMessage.Type.REVOKE,
      },
    }, { userJid: sock.user?.id });

    await sock.relayMessage(group, revoke.message, {
      messageId: revoke.key.id,
      additionalAttributes: { edit: '8' },
      additionalNodes: [{
        tag: 'meta',
        attrs: {
          is_group_status: 'true',
          origin: 'group_status',
        },
      }],
    });

    return {
      relaySucceeded: true,
      deletionConfirmed: false,
      revokeMessageId: revoke.key.id,
      reason: 'The revoke was relayed; Baileys does not expose confirmation that WhatsApp deleted the status.',
    };
  } catch (error) {
    logger?.warn?.(`Group Status revoke relay failed: ${error.message}`);
    return {
      relaySucceeded: false,
      deletionConfirmed: false,
      reason: error.message,
    };
  }
}

export function canDeleteIncomingContent(msg) {
  if (!msg?.key) return false;
  if (isStatusBroadcastMessage(msg)) return false;
  return true;
}

const STATUS_MENTION_WRAPPERS = [
  'statusMentionMessage',
  'groupStatusMentionMessage',
  'statusMentionedMessage',
];

export function isStatusMentionOfTarget(msg, { ownerJid, botJid, extraJids = [] } = {}) {
  const targets = [
    normalizeJid(ownerJid),
    normalizeJid(botJid),
    ...asList(extraJids).map(normalizeJid),
  ].filter(Boolean);
  if (!targets.length) return { ok: false, reason: 'no-target' };

  const key = msg?.key || {};
  const message = msg?.message;
  if (!message || typeof message !== 'object') return { ok: false, reason: 'no-payload' };

  const nested = unwrapForStatusMention(message);
  const info = nested.contextInfo;
  const protocolType = nested.protocolType;
  const hasWrapper = Boolean(nested.statusMentionMessage);
  const remoteJid = normalizeJid(info?.remoteJid);
  const keyRemote = normalizeJid(key.remoteJid);
  const participant = normalizeJid(info?.participant || key.participant);
  const mentioned = asList(info?.mentionedJid).map(normalizeJid).filter(Boolean);
  const statusJidList = asList(info?.statusJidList || info?.mentionedJidInStatus)
    .map(normalizeJid)
    .filter(Boolean);

  const protocolIsStatusMention =
    protocolType === 'STATUS_MENTION_MESSAGE' ||
    protocolType === 25 ||
    String(protocolType || '').toUpperCase() === 'STATUS_MENTION_MESSAGE';

  const quotedFromStatus = remoteJid === 'status@broadcast';
  const flag = Boolean(info?.statusMention || info?.isStatusMention);

  const isStatusSource = hasWrapper || protocolIsStatusMention || quotedFromStatus || flag;
  if (!isStatusSource) {
    return { ok: false, reason: 'not-status-mention' };
  }

  const pool = [...mentioned, ...statusJidList];
  if (quotedFromStatus || hasWrapper || protocolIsStatusMention || flag) {
    if (keyRemote && keyRemote !== 'status@broadcast') {
      pool.push(...mentioned);
    }
  }
  const hit = pool.find((jid) => targets.includes(jid));
  if (!hit) {
    return { ok: false, reason: 'target-not-mentioned' };
  }

  const eventId = info?.stanzaId || key.id || nested.protocolKey || null;
  if (!eventId) return { ok: false, reason: 'no-event-id' };

  return {
    ok: true,
    targetJid: hit,
    remoteJid: remoteJid || keyRemote,
    participant,
    eventId: String(eventId),
  };
}

function unwrapForStatusMention(message, depth = 0, acc = { contextInfo: null, statusMentionMessage: false }) {
  if (!message || typeof message !== 'object' || depth > 8) return acc;
  for (const wrapper of STATUS_MENTION_WRAPPERS) {
    if (message[wrapper]?.message) {
      return unwrapForStatusMention(message[wrapper].message, depth + 1, {
        ...acc,
        statusMentionMessage: true,
      });
    }
    if (message[wrapper]) {
      acc = { ...acc, statusMentionMessage: true };
    }
  }
  if (message.protocolMessage) {
    acc = {
      ...acc,
      protocolType: message.protocolMessage.type,
      protocolKey: message.protocolMessage.key?.id || null,
      contextInfo: message.protocolMessage.contextInfo || acc.contextInfo,
    };
  }
  for (const key of [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
    'deviceSentMessage',
    'futureProofMessage',
  ]) {
    if (message[key]?.message) {
      return unwrapForStatusMention(message[key].message, depth + 1, acc);
    }
  }
  for (const value of Object.values(message)) {
    if (value && typeof value === 'object' && value.contextInfo && !acc.contextInfo) {
      acc = { ...acc, contextInfo: value.contextInfo };
    }
  }
  if (message.contextInfo && !acc.contextInfo) acc = { ...acc, contextInfo: message.contextInfo };
  return acc;
}

export function classifyCall(callEvent) {
  const raw = Array.isArray(callEvent) ? callEvent[0] : callEvent;
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'empty' };
  const id = raw.id || raw.callId || null;
  const from = normalizeJid(raw.from || raw.chatId || raw.peerJid);
  const callerPn = normalizeJid(raw.callerPn || raw.caller_pn);
  const status = String(raw.status || '').toLowerCase();
  const isGroup = Boolean(raw.isGroup || raw.groupJid || (from && from.endsWith('@g.us')));
  if (!id) return { ok: false, reason: 'no-id' };
  if (!from) return { ok: false, reason: 'no-from' };
  if (isGroup || (from && from.endsWith('@g.us'))) return { ok: false, reason: 'group-call' };
  if (status !== 'offer') return { ok: false, reason: 'not-offer' };
  return { ok: true, id: String(id), from, callerPn, status };
}

export function crushSignals({ text = '', mentions = [], message = null, prefixTimestamps = [] } = {}) {
  const prefixFlood = prefixTimestamps.length >= CRUSH_PREFIX_FLOOD_COUNT;
  const massMention = countMentionedJids(mentions) >= CRUSH_MASS_MENTION_COUNT;
  const invite = detectInvite(message, text);
  return {
    prefixFlood,
    massMention,
    invite,
    matched: [prefixFlood, massMention, invite].filter(Boolean).length,
  };
}

export function canCrushRemove({
  joinedAt,
  now = Date.now(),
  signals,
} = {}) {
  if (!joinedAt || now - joinedAt > CRUSH_JOIN_WINDOW_MS) return false;
  return Number(signals?.matched) >= 2;
}

function warningText(rune, mode, count, extra = []) {
  const title = `${String(rune).toUpperCase()} RUNE`;
  const lines = [
    `🩸 MODE: ${String(mode).toUpperCase()}`,
    `⛓ OFFENSE: ${RUNE_OFFENSES[rune] || rune}`,
    ...extra,
  ];
  if (mode === 'grace') {
    lines.push(`👁 MARKS: ${count}/${GRACE_PUNISH_AT - 1}`);
    lines.push(GRACE_WARNING_LINES[count] || 'The Rune has marked this soul.');
  } else if (mode === 'mercy') {
    lines.push('👁 MARK: a single warning every two minutes. No further punishment in Mercy.');
  }
  return fullFrame(`🧿 ${title}`, lines);
}

function failureText(rune, failures) {
  return fullFrame(`⚠️ ${String(rune).toUpperCase()} RUNE FAILED`, [
    'The Rune acted, but not every operation succeeded.',
    ...failures.map((entry) => `▸ ${entry}`),
  ]);
}

function punishmentText(rune, punishment, extra = []) {
  return fullFrame(`☠️ ${String(rune).toUpperCase()} RUNE`, [
    `⛓ OFFENSE: ${RUNE_OFFENSES[rune] || rune}`,
    `🩸 VERDICT: ${String(punishment).toUpperCase()}`,
    ...extra,
  ]);
}

async function deleteMessage(sock, chatJid, msg, logger) {
  if (!msg?.key) return { ok: false, reason: 'no-key' };
  try {
    await sock.sendMessage(chatJid, { delete: msg.key });
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Rune deletion failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

export async function deleteRuneMessage(sock, chatJid, msg, logger) {
  return deleteMessage(sock, chatJid, msg, logger);
}

export function spamFailureText(failures) {
  return failureText('spam', failures);
}

function hasMentionToken(text, token) {
  const escapedToken = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escapedToken}(?![\\p{L}\\p{N}_])`, 'u').test(text);
}

async function sendNotice(sock, chatJid, content, mentions, logger) {
  try {
    const uniqueMentions = [...new Set((mentions || []).filter((jid) => typeof jid === 'string' && jid))];
    let text = content;
    for (const jid of uniqueMentions) {
      const token = displayMention(jid);
      if (token !== '@unknown' && !hasMentionToken(text, token)) {
        text = `${text}\n${token}`;
      }
    }
    await sock.sendMessage(chatJid, {
      text,
      ...(uniqueMentions.length ? { mentions: uniqueMentions } : {}),
    });
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Rune notice failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

async function applyKick({ sock, groupJid, targetJid, groupMeta, botJid, db, actorJid, reason, logger }) {
  if (!isBotAdmin(groupMeta, botJid)) {
    return { ok: false, reason: 'The vessel lacks admin power to banish this soul.' };
  }
  try {
    await removeParticipant({ sock, groupJid, targetJid });
    db?.logModeration?.(groupJid, 'rune-kick', targetJid, actorJid || botJid, reason);
    return { ok: true };
  } catch (error) {
    logger?.warn?.(`Rune kick failed: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

async function applyConfiguredPunishment({
  punishment = 'kick',
  sock,
  groupJid,
  targetJid,
  groupMeta,
  botJid,
  db,
  actorJid,
  reason,
  logger,
}) {
  const kind = String(punishment || '').trim().toLowerCase();
  if (kind === 'kick') {
    return applyKick({ sock, groupJid, targetJid, groupMeta, botJid, db, actorJid, reason, logger });
  }
  return { ok: false, reason: `Unsupported punishment "${kind}".` };
}

function runeIdentity(groupMeta, userJid) {
  const target = normalizeJid(userJid);
  const ids = identityJids(groupMeta, target);
  return {
    userJid: target,
    canonicalJid: canonicalUserJid(groupMeta, target) || target,
    ids: ids.length ? ids : (target ? [target] : []),
  };
}

function adoptIdentityViolations(db, scope, userJid, rune, groupMeta) {
  const identity = runeIdentity(groupMeta, userJid);
  const target = identity.userJid;
  if (!target || !db?.runes) return identity;
  let extra = 0;
  for (const id of identity.ids) {
    if (id === target) continue;
    extra += db.runes.getViolationCount(scope, id, rune);
    db.runes.resetViolation(scope, id, rune);
  }
  for (let index = 0; index < extra; index += 1) {
    db.runes.incrementViolation(scope, target, rune);
  }
  return identity;
}

export async function enforceRuneViolation(options = {}) {
  const {
    db,
    rune,
    chatJid,
    userJid,
    groupMeta = null,
  } = options;
  const execution = await executeModerationAction({
    db,
    feature: rune,
    targetJid: userJid,
    groupJid: chatJid,
    groupMeta,
    action: `${rune || 'rune'}-violation`,
  }, () => enforceRuneViolationConsequences(options));
  if (execution.exempt) {
    return {
      deleted: false,
      warned: false,
      punished: false,
      count: 0,
      failures: [],
      reset: false,
      exempt: true,
      exemption: execution.reason,
    };
  }
  if (execution.failed) {
    throw new Error(`Automated ${rune || 'Rune'} enforcement failed: ${execution.error}`);
  }
  return execution.result;
}

async function enforceRuneViolationConsequences({
  db,
  sock,
  logger,
  rune,
  scope,
  chatJid,
  userJid,
  mode,
  punishment = 'kick',
  msg = null,
  groupMeta = null,
  botJid = null,
  deleteOffending = true,
  notify = true,
  extraLines = [],
} = {}) {
  const identity = adoptIdentityViolations(db, scope, userJid, rune, groupMeta);
  const targetJid = identity.userJid || userJid;
  const failures = [];
  let deleted = false;
  let warned = false;
  let punished = false;
  let count = db.runes.getViolationCount(scope, targetJid, rune);

  if (deleteOffending && msg) {
    const deletion = await deleteMessage(sock, chatJid, msg, logger);
    deleted = deletion.ok;
    if (!deletion.ok) failures.push(`Delete failed: ${deletion.reason}`);
  }

  const noticeExtra = [
    ...extraLines,
    ...failures.map((entry) => `⚠️ ${entry}`),
  ];

  if (mode === 'mercy') {
    const now = db.runes.now();
    const cooldownSeconds = MERCY_WARNING_COOLDOWN_MS / 1000;
    const alreadyWarned = identity.ids.some((id) => {
      const warnedAt = db.runes.getEventTimestamp(`mercy:${scope}:${id}`, rune);
      return warnedAt != null && now - warnedAt < cooldownSeconds;
    });
    if (alreadyWarned) {
      return { deleted, warned: false, punished: false, count, failures, reset: false, alreadyWarned: true };
    }
    if (notify) {
      const notice = warningText(rune, mode, 1, noticeExtra);
      const sent = await sendNotice(sock, chatJid, notice, [targetJid], logger);
      warned = sent.ok;
      if (sent.ok) db.runes.recordEvent(`mercy:${scope}:${targetJid}`, rune);
      else failures.push(`Warning failed: ${sent.reason}`);
    }
    return { deleted, warned, punished: false, count, failures, reset: false };
  }

  const punishmentArgs = {
    punishment,
    sock,
    groupJid: chatJid,
    targetJid,
    groupMeta,
    botJid,
    db,
    actorJid: botJid,
    logger,
  };

  if (mode === 'exile') {
    const result = await applyConfiguredPunishment({
      ...punishmentArgs,
      reason: RUNE_OFFENSES[rune],
    });
    punished = result.ok;
    if (!result.ok) failures.push(`Punishment failed: ${result.reason}`);
    if (notify) {
      const text = punished
        ? punishmentText(rune, punishment, noticeExtra)
        : failureText(rune, failures);
      const sent = await sendNotice(sock, chatJid, text, [targetJid], logger);
      if (!sent.ok) failures.push(`Notice failed: ${sent.reason}`);
    }
    return { deleted, warned: false, punished, count, failures, reset: punished };
  }

  const next = db.runes.incrementViolation(scope, targetJid, rune);
  count = next.count;

  if (count < GRACE_PUNISH_AT) {
    const notice = warningText(rune, 'grace', count, noticeExtra);
    if (notify) {
      const sent = await sendNotice(sock, chatJid, notice, [targetJid], logger);
      warned = sent.ok;
      if (!sent.ok) failures.push(`Warning failed: ${sent.reason}`);
    }
    return { deleted, warned, punished: false, count, failures, reset: false };
  }

  const result = await applyConfiguredPunishment({
    ...punishmentArgs,
    reason: `${RUNE_OFFENSES[rune]} (Grace ${count})`,
  });
  punished = result.ok;
  if (!result.ok) {
    failures.push(`Punishment failed: ${result.reason}`);
  } else {
    for (const id of identity.ids) {
      db.runes.resetViolation(scope, id, rune);
    }
  }
  if (notify) {
    const text = punished
      ? punishmentText(rune, punishment, noticeExtra)
      : failureText(rune, failures);
    const sent = await sendNotice(sock, chatJid, text, [targetJid], logger);
    if (!sent.ok) failures.push(`Notice failed: ${sent.reason}`);
  }
  return { deleted, warned: false, punished, count, failures, reset: punished };
}

function asJidList(value) {
  if (value == null) return [];
  const unique = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    const jid = normalizeJid(entry);
    if (jid && !unique.includes(jid)) unique.push(jid);
  }
  return unique;
}

export function createJoinTracker({ ttlMs = CRUSH_JOIN_WINDOW_MS } = {}) {
  const joins = new Map();
  const maxEntries = 5000;

  function key(groupJid, userJid) {
    return `${groupJid}:${userJid}`;
  }

  return {
    record(groupJid, userJid, at = Date.now()) {
      const group = normalizeJid(groupJid);
      if (!group) return;
      for (const user of asJidList(userJid)) {
        joins.set(key(group, user), at);
      }
    },
    get(groupJid, userJid) {
      const group = normalizeJid(groupJid);
      if (!group) return null;
      for (const user of asJidList(userJid)) {
        const stamp = joins.get(key(group, user));
        if (stamp) return stamp;
      }
      return null;
    },
    prune(now = Date.now()) {
      for (const [entry, stamp] of joins) {
        if (now - stamp > ttlMs) joins.delete(entry);
      }
      while (joins.size > maxEntries) joins.delete(joins.keys().next().value);
    },
    get size() {
      return joins.size;
    },
  };
}

export function createPrefixFloodTracker({ windowMs = CRUSH_PREFIX_WINDOW_MS } = {}) {
  const buckets = new Map();
  const bucketOwners = new Map();
  const bucketIdsByUser = new Map();
  const maxEntries = 5000;

  function key(groupJid, userJid) {
    return `${groupJid}:${userJid}`;
  }

  function setBucket(id, user, stamps) {
    buckets.set(id, stamps);
    bucketOwners.set(id, user);
    const ids = bucketIdsByUser.get(user) || new Set();
    ids.add(id);
    bucketIdsByUser.set(user, ids);
  }

  function deleteBucket(id) {
    buckets.delete(id);
    const user = bucketOwners.get(id);
    bucketOwners.delete(id);
    if (!user) return;
    const ids = bucketIdsByUser.get(user);
    ids?.delete(id);
    if (ids?.size === 0) bucketIdsByUser.delete(user);
  }

  function stampsFor(group, user, at) {
    const id = key(group, user);
    const stamps = (buckets.get(id) || []).filter((stamp) => at - stamp < windowMs);
    if (stamps.length) setBucket(id, user, stamps);
    else deleteBucket(id);
    return stamps;
  }

  return {
    record(groupJid, userJid, at = Date.now()) {
      const group = normalizeJid(groupJid);
      if (!group) return [];
      const users = asJidList(userJid);
      let stamps = [];
      for (const user of users) {
        const current = stampsFor(group, user, at);
        if (current.length > stamps.length) stamps = current;
      }
      stamps = [...stamps, at];
      for (const user of users) {
        setBucket(key(group, user), user, stamps);
      }
      return stamps;
    },
    get(groupJid, userJid, at = Date.now()) {
      const group = normalizeJid(groupJid);
      if (!group) return [];
      let best = [];
      for (const user of asJidList(userJid)) {
        const stamps = stampsFor(group, user, at);
        if (stamps.length > best.length) best = stamps;
      }
      return best;
    },
    clearUsers(userJids) {
      for (const user of asJidList(userJids)) {
        for (const id of [...(bucketIdsByUser.get(user) || [])]) deleteBucket(id);
      }
    },
    prune(now = Date.now()) {
      for (const [id, stamps] of buckets) {
        const fresh = stamps.filter((stamp) => now - stamp < windowMs);
        if (fresh.length) setBucket(id, bucketOwners.get(id), fresh);
        else deleteBucket(id);
      }
      while (buckets.size > maxEntries) deleteBucket(buckets.keys().next().value);
    },
    get size() {
      return buckets.size;
    },
  };
}

export function normalizeSpamText(text = '') {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const SPAM_MEDIA_KEYS = Object.freeze([
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'stickerMessage',
  'documentMessage',
  'ptvMessage',
]);

function encodeFingerprintPart(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return value.toString('base64');
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (typeof value === 'object' && (Array.isArray(value.data) || value.type === 'Buffer')) {
    try {
      return Buffer.from(value.data || []).toString('base64');
    } catch {
      return null;
    }
  }
  return null;
}

function mediaNode(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.documentWithCaptionMessage?.message) {
    return mediaNode(message.documentWithCaptionMessage.message);
  }
  for (const key of SPAM_MEDIA_KEYS) {
    const node = message[key];
    if (node && typeof node === 'object') return node;
  }
  return null;
}

export function mediaFingerprint(message) {
  const media = mediaNode(message);
  if (!media) return null;
  const sha = encodeFingerprintPart(media.fileSha256);
  if (sha) return `sha:${sha}`;
  const enc = encodeFingerprintPart(media.fileEncSha256);
  if (enc) return `enc:${enc}`;
  const mediaKey = encodeFingerprintPart(media.mediaKey);
  const directPath = typeof media.directPath === 'string' && media.directPath ? media.directPath : null;
  if (mediaKey && directPath) return `key:${mediaKey}:${directPath}`;
  return null;
}

export function createSpamTracker() {
  const flood = new Map();
  const repeats = new Map();
  const incidents = new Map();
  const seen = new Map();
  const MAX_TRACK_MS = 60_000;
  const MAX_BUCKET = 80;
  const MAX_TRACK_ENTRIES = 5000;

  function scopeKey(group, user) {
    return `${group}:${user}`;
  }

  function pruneEntries(list, now, windowMs) {
    return (list || []).filter((entry) => now - entry.at < windowMs && !entry.expired);
  }

  function mergeRecord(map, group, users, now, windowMs, entry) {
    let chosen = [];
    for (const user of users) {
      const current = pruneEntries(map.get(scopeKey(group, user)), now, windowMs);
      if (current.length > chosen.length) chosen = current;
    }
    const next = [...chosen, entry].slice(-MAX_BUCKET);
    for (const user of users) map.set(scopeKey(group, user), next);
    return next;
  }

  function mergeRepeat(group, users, kind, fingerprint, now, windowMs, entry) {
    const mapKey = (user) => `${scopeKey(group, user)}:${kind}:${fingerprint}`;
    let chosen = [];
    for (const user of users) {
      const current = pruneEntries(repeats.get(mapKey(user)), now, windowMs);
      if (current.length > chosen.length) chosen = current;
    }
    const next = [...chosen, entry].slice(-MAX_BUCKET);
    for (const user of users) repeats.set(mapKey(user), next);
    return next;
  }

  function limitMap(map) {
    while (map.size > MAX_TRACK_ENTRIES) map.delete(map.keys().next().value);
  }

  function incidentActive(group, users, now) {
    for (const user of users) {
      const until = incidents.get(scopeKey(group, user));
      if (until && until > now) return true;
    }
    return false;
  }

  function markIncident(group, users, now, ttlMs) {
    const until = now + Math.max(1000, ttlMs);
    for (const user of users) incidents.set(scopeKey(group, user), until);
  }

  return {
    observe({
      groupJid,
      senderJids,
      msg,
      text = '',
      content = null,
      now = Date.now(),
      limits = defaultSpamLimits(),
      enableRepeat = true,
    } = {}) {
      const group = normalizeJid(groupJid);
      const users = asJidList(senderJids);
      const messageId = msg?.key?.id ? String(msg.key.id) : null;
      if (!group || !users.length || !messageId) {
        return { hit: false, duplicate: false, enforce: false, categories: [], extraDeletes: [] };
      }

      const seenKey = `${group}:${messageId}`;
      if (seen.has(seenKey)) {
        return { hit: false, duplicate: true, enforce: false, categories: [], extraDeletes: [] };
      }
      seen.set(seenKey, now);

      const floodWindow = Math.max(1000, Number(limits.floodCount > 0 ? limits.floodWindowMs : 0) || 0);
      const textWindow = Math.max(1000, Number(limits.repeatTextWindowMs) || 10_000);
      const mediaWindow = Math.max(1000, Number(limits.repeatMediaWindowMs) || 10_000);
      const floodCount = Math.max(0, Number(limits.floodCount) || 0);
      const textCount = Math.max(0, Number(limits.repeatTextCount) || 0);
      const mediaCount = Math.max(0, Number(limits.repeatMediaCount) || 0);

      const stub = { id: messageId, at: now, key: msg.key };
      const floodEntries = floodWindow && floodCount
        ? mergeRecord(flood, group, users, now, floodWindow, stub)
        : [];

      const normalized = enableRepeat && textCount ? normalizeSpamText(text) : '';
      const textEntries = normalized
        ? mergeRepeat(group, users, 'text', normalized, now, textWindow, stub)
        : [];

      const fingerprint = enableRepeat && mediaCount ? mediaFingerprint(content || msg?.message) : null;
      const mediaEntries = fingerprint
        ? mergeRepeat(group, users, 'media', fingerprint, now, mediaWindow, stub)
        : [];

      const categories = [];
      if (floodCount && floodEntries.length >= floodCount) categories.push('flood');
      if (textCount && textEntries.length >= textCount) categories.push('text');
      if (mediaCount && mediaEntries.length >= mediaCount) categories.push('media');
      if (!categories.length) {
        return { hit: false, duplicate: false, enforce: false, categories: [], extraDeletes: [] };
      }

      const extraDeletes = [];
      const seenKeys = new Set([messageId]);
      const collectCopies = (entries) => {
        for (const entry of entries.slice(1)) {
          if (!entry?.key?.id || seenKeys.has(entry.key.id) || entry.deleted) continue;
          seenKeys.add(entry.key.id);
          entry.deleted = true;
          extraDeletes.push({ key: entry.key });
        }
      };
      if (categories.includes('text')) collectCopies(textEntries);
      if (categories.includes('media')) collectCopies(mediaEntries);

      const enforce = !incidentActive(group, users, now);
      if (enforce) {
        const ttl = Math.max(
          categories.includes('flood') ? floodWindow : 0,
          categories.includes('text') ? textWindow : 0,
          categories.includes('media') ? mediaWindow : 0,
          1000,
        );
        markIncident(group, users, now, ttl);
      }
      return {
        hit: true,
        duplicate: false,
        enforce,
        categories,
        extraDeletes,
      };
    },
    prune(now = Date.now()) {
      for (const [key, stamp] of seen) {
        if (now - stamp > MAX_TRACK_MS) seen.delete(key);
      }
      for (const [key, entries] of flood) {
        const fresh = pruneEntries(entries, now, MAX_TRACK_MS);
        if (fresh.length) flood.set(key, fresh);
        else flood.delete(key);
      }
      for (const [key, entries] of repeats) {
        const fresh = pruneEntries(entries, now, MAX_TRACK_MS);
        if (fresh.length) repeats.set(key, fresh);
        else repeats.delete(key);
      }
      for (const [key, until] of incidents) {
        if (until <= now) incidents.delete(key);
      }
      limitMap(seen);
      limitMap(flood);
      limitMap(repeats);
      limitMap(incidents);
    },
  };
}

export async function applyBotLockdown({ sock, groupJid, db, actorJid, logger }) {
  const failures = [];
  try {
    await sock.groupSettingUpdate(groupJid, 'announcement');
  } catch (error) {
    logger?.warn?.(`Bot Rune lockdown announcement failed: ${error.message}`);
    failures.push(`Announcement mode failed: ${error.message}`);
  }
  try {
    await sock.groupMemberAddMode(groupJid, 'admin_add');
    db?.updateGroup?.(groupJid, { member_add_mode: 'admin_add' });
  } catch (error) {
    logger?.warn?.(`Bot Rune lockdown admission failed: ${error.message}`);
    failures.push(`Admission restriction failed: ${error.message}`);
  }
  db?.logModeration?.(groupJid, 'bot-rune-lockdown', null, actorJid, 'Bot Rune lockdown');
  return { ok: failures.length === 0, failures, removed: false };
}

export async function applyBotCrushZone(options = {}) {
  const { db, groupJid, groupMeta, targetJid } = options;
  const execution = await executeModerationAction({
    db,
    feature: 'bot',
    targetJid,
    groupJid,
    groupMeta,
    action: 'bot-rune-crush',
  }, () => applyBotCrushZoneConsequences(options));
  if (execution.exempt) {
    return {
      ok: true,
      failures: [],
      removed: false,
      exempt: true,
      exemption: execution.reason,
    };
  }
  if (execution.failed) {
    return {
      ok: false,
      failures: [`Bot Rune crush failed: ${execution.error}`],
      removed: false,
      reason: 'enforcement-failed',
    };
  }
  return execution.result;
}

async function applyBotCrushZoneConsequences({
  sock,
  db,
  logger,
  groupJid,
  groupMeta,
  botJid,
  ownerJid,
  targetJid,
  actorJid,
  msg,
  joinedAt,
  signals,
  now = Date.now(),
  removalGuard,
} = {}) {
  const failures = [];
  const target = normalizeJid(targetJid);
  const targetIds = identityJids(groupMeta, target);
  if (isExemptFromRunes({
    senderJid: target,
    botJid,
    ownerJid,
    groupMeta,
    groupJid,
    db,
  })) {
    return { ok: true, failures, removed: false, reason: 'protected-target' };
  }

  if (msg?.key) {
    const deletion = await deleteMessage(sock, groupJid, msg, logger);
    if (!deletion.ok) failures.push(`Delete failed: ${deletion.reason}`);
  }

  if (!canCrushRemove({ joinedAt, now, signals })) {
    return { ok: failures.length === 0, failures, removed: false, reason: 'criteria-unmet' };
  }

  const validation = validateModerationTarget({
    actorJid: actorJid || botJid,
    targetJid: target,
    botJid,
    ownerJid,
    groupMeta,
    actorIsOwner: false,
  });
  if (!validation.ok) {
    return { ok: false, failures: [...failures, validation.reason], removed: false, reason: 'invalid-target' };
  }

  if (!isBotAdmin(groupMeta, botJid)) {
    return {
      ok: false,
      failures: [...failures, 'The vessel lacks admin power to remove the attacker.'],
      removed: false,
      reason: 'not-bot-admin',
    };
  }

  const guardKey = `${groupJid}:${validation.target}`;
  const guardedUntil = removalGuard instanceof Map
    ? removalGuard.get(guardKey) || 0
    : removalGuard?.has(guardKey) ? Infinity : 0;
  if (guardedUntil > now) {
    return { ok: true, failures, removed: false, reason: 'duplicate-removal' };
  }
  if (removalGuard instanceof Map && guardedUntil) removalGuard.delete(guardKey);

  try {
    await removeParticipant({ sock, groupJid, targetJid: validation.target });
    if (removalGuard instanceof Map) {
      removalGuard.set(guardKey, now + CRUSH_REMOVAL_GUARD_TTL_MS);
    } else {
      removalGuard?.add(guardKey);
    }
    db?.logModeration?.(groupJid, 'bot-rune-crush', validation.target, botJid, 'Crush Zone removal');
    return { ok: failures.length === 0, failures, removed: true };
  } catch (error) {
    logger?.warn?.(`Bot Rune crush removal failed: ${error.message}`);
    return { ok: false, failures: [...failures, error.message], removed: false, reason: 'remove-failed' };
  }
}

export async function resolveCallIdentities({ sock, callerJid, extraJids = [], ownerJid, botJid, db } = {}) {
  const caller = normalizeJid(callerJid);
  const ids = [];
  const add = (value) => {
    const normalized = normalizeJid(value);
    if (normalized && !ids.includes(normalized)) ids.push(normalized);
  };
  add(caller);
  for (const extra of extraJids) add(extra);

  const mapping = { phoneJid: null, lidJid: null, mapped: false, source: null };
  const isLid = Boolean(caller && caller.endsWith('@lid'));
  const isPhone = Boolean(caller && caller.endsWith('@s.whatsapp.net'));
  for (const id of ids) {
    if (id.endsWith('@s.whatsapp.net') && !mapping.phoneJid) mapping.phoneJid = id;
    if (id.endsWith('@lid') && !mapping.lidJid) mapping.lidJid = id;
  }
  if (mapping.phoneJid && mapping.lidJid) {
    mapping.mapped = true;
    mapping.source = 'event';
  }

  const tryMap = async (fn, source) => {
    if (typeof fn !== 'function' || mapping.mapped) return;
    try {
      const result = await fn(caller);
      const resolved = Array.isArray(result) ? result[0] : result;
      const jid = normalizeJid(resolved?.jid || resolved?.pn || resolved?.phoneNumber || resolved);
      if (jid) {
        add(jid);
        if (jid.endsWith('@s.whatsapp.net')) mapping.phoneJid = jid;
        if (jid.endsWith('@lid')) mapping.lidJid = jid;
        mapping.mapped = true;
        mapping.source = source;
      }
    } catch {
      // Mapping is best-effort; absence is reported honestly later.
    }
  };

  const lidMapping = sock?.signalRepository?.lidMapping;
  if (lidMapping && typeof lidMapping.getPNForLID === 'function' && isLid) {
    await tryMap((lid) => lidMapping.getPNForLID(lid), 'lidMapping');
  }
  if (lidMapping && typeof lidMapping.getLIDForPN === 'function' && isPhone) {
    await tryMap((pn) => lidMapping.getLIDForPN(pn), 'lidMapping');
  }

  const protectedIds = [
    normalizeJid(ownerJid),
    normalizeJid(botJid),
    ...sessionIdentityJids(sock?.user),
  ].filter(Boolean);

  return {
    caller,
    ids,
    mapping,
    privileged: ids.some((id) => {
      if (protectedIds.includes(id)) return true;
      return Boolean(db?.isOperator?.(id));
    }),
  };
}

export async function handleCallRune({
  db,
  sock,
  logger,
  ownerJid,
  botJid,
  callEvent,
} = {}) {
  const classified = classifyCall(callEvent);
  if (!classified.ok) return { skipped: true, reason: classified.reason };

  const setting = resolveRuneSetting(db, GLOBAL_RUNE_SCOPE, 'call');
  if (!setting.enabled) return { skipped: true, reason: 'disabled' };

  const identity = await resolveCallIdentities({
    sock,
    callerJid: classified.from,
    extraJids: classified.callerPn ? [classified.callerPn] : [],
    ownerJid,
    botJid,
    db,
  });
  const caller = identity.mapping.phoneJid || identity.caller;
  const mappedGroupMeta = identity.mapping.mapped
    && identity.mapping.phoneJid
    && identity.mapping.lidJid
    ? {
        participants: [{
          id: identity.mapping.lidJid,
          jid: identity.mapping.phoneJid,
        }],
      }
    : null;
  const moderationRequest = {
    db,
    feature: 'call',
    targetJid: caller,
    extraAliases: identity.ids,
    groupMeta: mappedGroupMeta,
    action: 'call-rune',
  };
  const decision = moderationGatewayDecision(moderationRequest);
  if (identity.privileged && decision.reason !== 'global-ban') {
    return { skipped: true, reason: 'privileged-caller' };
  }
  const execution = await executeModerationAction(moderationRequest, async () => {
    if (!db.runes.claimEvent(classified.id, 'call')) {
      return { skipped: true, reason: 'duplicate' };
    }

    const failures = [];
    let rejected = false;
    let blocked = false;
    let warned = false;

    if (typeof sock.rejectCall !== 'function') {
      failures.push('rejectCall is not available on this socket.');
    } else {
      try {
        await sock.rejectCall(classified.id, classified.from);
        rejected = true;
      } catch (error) {
        logger?.warn?.(`Call Rune reject failed: ${error.message}`);
        failures.push(`Reject failed: ${error.message}`);
      }
    }

    const dm = (text) => sendNotice(sock, classified.from, text, null, logger);
    const mercyText = fullFrame('🧿 CALL RUNE', [
      'The Supreme Being is unavailable.',
      'Do not call again.',
    ]);

    if (setting.mode === 'mercy') {
      const alreadyWarned = identity.ids.some((id) => (
        db.runes.hasEvent(`mercy:${GLOBAL_RUNE_SCOPE}:${id}`, 'call')
      ));
      if (!alreadyWarned) {
        const sent = await dm(mercyText);
        warned = sent.ok;
        if (sent.ok) db.runes.claimEvent(`mercy:${GLOBAL_RUNE_SCOPE}:${caller}`, 'call');
        else failures.push(`Warning DM failed: ${sent.reason}`);
      }
      return { skipped: false, rejected, blocked: false, warned, failures, count: 0, mode: 'mercy' };
    }

    for (const id of identity.ids) {
      if (id === caller) continue;
      const extra = db.runes.getViolationCount(GLOBAL_RUNE_SCOPE, id, 'call');
      if (!extra) continue;
      for (let index = 0; index < extra; index += 1) {
        db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, caller, 'call');
      }
      db.runes.resetViolation(GLOBAL_RUNE_SCOPE, id, 'call');
    }
    const next = db.runes.incrementViolation(GLOBAL_RUNE_SCOPE, caller, 'call');
    const count = next.count;
    const shouldBlock = setting.mode === 'exile' || count >= GRACE_PUNISH_AT;

    if (!shouldBlock) {
      const sent = await dm(warningText('call', 'grace', count, [
        'The Supreme Being is unavailable.',
        'Private calls are forbidden.',
      ]));
      warned = sent.ok;
      if (!sent.ok) failures.push(`Warning DM failed: ${sent.reason}`);
      return { skipped: false, rejected, blocked: false, warned, failures, count, mode: 'grace' };
    }

    const blockJid = identity.mapping.phoneJid || (caller.endsWith('@s.whatsapp.net') ? caller : null);
    if (!blockJid) {
      failures.push('LID-to-phone mapping is unavailable; a phone-number block was not applied.');
    } else if (typeof sock.updateBlockStatus !== 'function') {
      failures.push('updateBlockStatus is not available on this socket.');
    } else {
      try {
        await sock.updateBlockStatus(blockJid, 'block');
        blocked = true;
        for (const id of identity.ids) {
          db.runes.resetViolation(GLOBAL_RUNE_SCOPE, id, 'call');
        }
      } catch (error) {
        logger?.warn?.(`Call Rune block failed: ${error.message}`);
        failures.push(`Block failed: ${error.message}`);
      }
    }

    const blockNotice = setting.mode === 'exile'
      ? 'The first call is the last. This number is now blocked.'
      : 'The fourth call is the last. This number is now blocked.';
    const sent = await dm(
      blocked
        ? fullFrame('☠️ CALL RUNE', [blockNotice])
        : failureText('call', failures),
    );
    if (!sent.ok) failures.push(`Notice DM failed: ${sent.reason}`);
    return { skipped: false, rejected, blocked, warned: false, failures, count, mode: setting.mode };
  });
  if (execution.exempt) {
    return { skipped: true, reason: execution.reason, exempt: true };
  }
  if (execution.failed) {
    logger?.error?.(`Call Rune enforcement failed: ${execution.error}`);
    return {
      skipped: false,
      rejected: false,
      blocked: false,
      warned: false,
      failures: [`Call Rune enforcement failed: ${execution.error}`],
    };
  }
  return execution.result;
}

export function groupRuneSetting(db, groupJid, rune) {
  return resolveRuneSetting(db, groupJid, rune);
}

export { displayMention, GLOBAL_RUNE_SCOPE };
