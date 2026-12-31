import {
  CommandError,
  commandUsageError,
  isUserJid,
  normalizeJid,
  sanitizeField,
  truncate,
  toUserJid,
} from './helpers.js';
import {
  canonicalUserJid,
  identityJids,
  participantAliases,
  resolveParticipantIdentity,
  sameUser,
} from './identity.js';
import { validateModerationTarget } from './permissions.js';

export function validateTargetArguments(ctx, targetArgIndex, usage) {
  const args = Array.isArray(ctx.args) ? ctx.args : [];
  const target = normalizeJid(ctx.targetJid);
  const replyParticipant = normalizeJid(ctx.quoted?.participant);
  const isReplyTarget = Boolean(
    target
    && target === replyParticipant
    && !(ctx.mentions || []).some((mention) => normalizeJid(mention) === target),
  );

  if (
    args.length < targetArgIndex
    || args.length > targetArgIndex + 1
    || (isReplyTarget && args.length !== targetArgIndex)
  ) {
    throw commandUsageError(usage);
  }

  if (args.length === targetArgIndex) {
    if (!target) throw commandUsageError(usage);
    return;
  }

  const argumentTarget = normalizeJid(toUserJid(args[targetArgIndex]));
  const mentionedTarget = String(args[targetArgIndex]).startsWith('@')
    && target
    && (ctx.mentions || []).some((mention) => normalizeJid(mention) === target);
  if (
    (!argumentTarget && !mentionedTarget)
    || (
      target
      && argumentTarget
      && argumentTarget !== target
      && !sameUser(ctx.groupMeta, argumentTarget, target)
    )
  ) {
    throw commandUsageError(usage);
  }
}

export function resolveProtectionTarget(ctx, targetArgument, usage) {
  const contextTarget = normalizeJid(ctx.targetJid)
    || normalizeJid(ctx.quoted?.participant)
    || (!ctx.isGroup ? normalizeJid(ctx.quoted?.remoteJid) : null);
  let argumentTarget = null;
  if (targetArgument !== undefined && targetArgument !== null) {
    const token = String(targetArgument);
    const mentionedContextTarget = token.startsWith('@')
      && contextTarget
      && (ctx.mentions || []).some((mention) => normalizeJid(mention) === contextTarget);
    argumentTarget = mentionedContextTarget
      ? contextTarget
      : normalizeJid(toUserJid(token));
    if (!argumentTarget) throw commandUsageError(usage);
  }

  if (
    contextTarget
    && argumentTarget
    && contextTarget !== argumentTarget
    && !sameUser(ctx.groupMeta, contextTarget, argumentTarget)
  ) {
    throw commandUsageError(usage);
  }

  const target = contextTarget || argumentTarget;
  if (!isUserJid(target)) throw commandUsageError(usage);
  return target;
}

export function cleanReason(text, fallback = 'The King found your conduct wanting.') {
  const cleaned = String(text || '')
    .replace(/@\d{5,20}/g, ' ')
    .replace(/\b\d{5,20}@[a-z.]+\b/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(sanitizeField(cleaned, 300), 300) || fallback;
}

export function moderationTarget(ctx) {
  if (!ctx.isGroup) throw new CommandError('This curse only works inside a group.');
  if (!ctx.targetJid) {
    throw commandUsageError('Mention the target, reply to their message, or pass their WhatsApp JID.');
  }
  const validation = validateModerationTarget({
    actorJid: ctx.senderJid,
    targetJid: ctx.targetJid,
    botJid: ctx.botJid,
    ownerJid: ctx.config.ownerJid,
    groupMeta: ctx.groupMeta,
    actorIsOwner: ctx.isOwner,
  });
  if (!validation.ok) {
    if (validation.code === 'COMMAND_USAGE') throw commandUsageError(validation.reason);
    throw new CommandError(validation.reason);
  }
  if (!isUserJid(validation.target)) {
    throw commandUsageError('Mention the target, reply to their message, or pass their WhatsApp JID.');
  }
  return validation.target;
}

export function moderationParticipant(ctx) {
  const target = moderationTarget(ctx);
  const resolution = resolveParticipantIdentity(ctx.groupMeta, target);
  if (resolution.ambiguous || !resolution.participant) {
    throw commandUsageError('That soul is not a current participant in this domain.');
  }
  return resolution.canonicalJid || target;
}

export function findParticipant(groupMeta, jid) {
  const resolution = resolveParticipantIdentity(groupMeta, jid);
  return resolution.ambiguous ? null : resolution.participant;
}

export function isParticipantAdmin(groupMeta, jid) {
  return Boolean(findParticipant(groupMeta, jid)?.admin);
}

export function apiFailure(action, error) {
  return new CommandError(
    `WhatsApp refused the ${action} operation. ${truncate(error?.message || 'Unknown failure.', 120)}`,
  );
}
