import { isUserJid, normalizeJid } from './helpers.js';
import {
  identityJids,
  participantAliases,
  resolveParticipantIdentity,
  sameUser,
} from './identity.js';

export const PERMISSION_LEVELS = Object.freeze({
  public: 0,
  group: 1,
  admin: 2,
  botAdmin: 3,
  sudo: 4,
  owner: 5,
});

export const PERMISSION_LABELS = Object.freeze({
  public: 'everyone',
  group: 'group members',
  admin: 'group admins',
  botAdmin: 'the vessel must be a group admin',
  sudo: 'NEXUS operators',
  owner: 'the Sovereign owner',
});

export function isGroupAdmin(groupMeta, jid) {
  const target = normalizeJid(jid);
  if (!groupMeta || !target) return false;
  const resolution = resolveParticipantIdentity(groupMeta, target);
  if (resolution.ambiguous || !resolution.participant) return false;
  const participantId = normalizeJid(resolution.participant.id);
  return Boolean(groupMeta.participants?.some((entry) => (
    entry?.admin
    && participantAliases(entry).includes(target)
    && (
      participantId
        ? normalizeJid(entry.id) === participantId
        : entry === resolution.participant
    )
  )));
}

export function isGroupCreator(groupMeta, jid) {
  const target = normalizeJid(jid);
  if (!groupMeta || !target) return false;
  if (resolveParticipantIdentity(groupMeta, target).ambiguous) return false;
  const creator = normalizeJid(groupMeta.owner);
  if (creator && (creator === target || sameUser(groupMeta, creator, target))) return true;
  return Boolean(
    groupMeta.participants?.some((entry) => {
      if (entry.admin !== 'superadmin') return false;
      return participantAliases(entry).includes(target) || normalizeJid(entry.id) === target;
    }),
  );
}

export function isBotAdmin(groupMeta, botJid) {
  return isGroupAdmin(groupMeta, botJid);
}

export function describePermissions(required = ['public']) {
  const list = Array.isArray(required) && required.length ? required : ['public'];
  return list.map((permission) => PERMISSION_LABELS[permission] || permission).join(' + ');
}

export function checkPermissions({
  required = ['public'],
  isGroup = false,
  groupMeta = null,
  senderJid,
  senderJids = [],
  botJid,
  isOwner = false,
  isSudo = false,
}) {
  const requirements = Array.isArray(required) && required.length ? required : ['public'];
  const missing = [];
  const actorJids = [senderJid, ...(Array.isArray(senderJids) ? senderJids : [])];

  for (const requirement of requirements) {
    switch (requirement) {
      case 'public':
        break;
      case 'group':
        if (!isGroup) missing.push('This curse only works inside a group.');
        break;
      case 'admin':
        if (!isGroup) {
          missing.push('This curse only works inside a group.');
        } else if (
          !isOwner
          && !isSudo
          && !actorJids.some((jid) => isGroupAdmin(groupMeta, jid))
        ) {
          missing.push('Only group admins may invoke this curse.');
        }
        break;
      case 'botAdmin':
        if (!isGroup) {
          missing.push('This curse only works inside a group.');
        } else if (!isBotAdmin(groupMeta, botJid)) {
          missing.push('The bot must be a group admin to perform this action.');
        }
        break;
      case 'sudo':
        if (!isOwner && !isSudo) missing.push('Only NEXUS operators may invoke this curse.');
        break;
      case 'owner':
        if (!isOwner) missing.push('Only the Sovereign owner may invoke this curse.');
        break;
      default:
        missing.push(`Unknown permission requirement: ${requirement}`);
    }
  }

  return {
    allowed: missing.length === 0,
    missing,
    reason: missing[0] || '',
  };
}

export function validateModerationTarget({
  actorJid,
  targetJid,
  botJid,
  ownerJid,
  groupMeta,
  actorIsOwner = false,
}) {
  const actor = normalizeJid(actorJid);
  const target = normalizeJid(targetJid);
  const bot = normalizeJid(botJid);
  const owner = normalizeJid(ownerJid);
  if (!isUserJid(target)) {
    return {
      ok: false,
      code: 'COMMAND_USAGE',
      reason: 'That soul cannot be identified. Mention or reply to a real member.',
    };
  }
  const targetIds = new Set(identityJids(groupMeta, target));

  if (target === actor || (actor && targetIds.has(actor))) {
    return { ok: false, reason: 'You cannot turn the curse on yourself.' };
  }
  if (bot && (target === bot || targetIds.has(bot) || sameUser(groupMeta, target, bot))) {
    return { ok: false, reason: 'The vessel cannot be shattered by its own curse.' };
  }
  if (owner && (target === owner || targetIds.has(owner) || sameUser(groupMeta, target, owner))) {
    return { ok: false, reason: 'The Sovereign cannot be targeted.' };
  }
  if (isGroupCreator(groupMeta, target) && !actorIsOwner) {
    return { ok: false, reason: 'The domain founder cannot be targeted by a lesser authority.' };
  }
  if (resolveParticipantIdentity(groupMeta, target).ambiguous) {
    return {
      ok: false,
      code: 'COMMAND_USAGE',
      reason: 'That target is ambiguous: it matches more than one group participant.',
    };
  }
  return { ok: true, target };
}
