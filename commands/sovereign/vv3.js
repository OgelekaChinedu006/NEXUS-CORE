import {
  CommandError,
  commandUsageError,
  isGroupJid,
  isUserJid,
  normalizeJid,
} from '../../lib/helpers.js';
import { participantAliases } from '../../lib/identity.js';
import {
  recoverQuotedViewOnce,
  requireQuotedViewOnce,
  toSendContent,
} from '../../lib/view-once.js';

const MAX_RECIPIENTS = 3;
const NO_RECIPIENTS = 'Mention 1 to 3 current group members. Usage: vv3 @user1 @user2';
const TOO_MANY = 'VV3 accepts at most 3 unique recipients.';
const INVALID_RECIPIENT = 'Every recipient must be a valid, resolvable individual WhatsApp user in this group.';

function findParticipant(groupMeta, mention) {
  const participants = Array.isArray(groupMeta?.participants) ? groupMeta.participants : [];
  return participants.find((participant) =>
    participantAliases(participant).includes(mention),
  ) || null;
}

function phoneAliases(participant) {
  return participantAliases(participant).filter((jid) => jid.endsWith('@s.whatsapp.net'));
}

async function resolvePhoneFromLid(ctx, lidJid) {
  const lidMapping = ctx?.sock?.signalRepository?.lidMapping;
  if (!lidMapping || typeof lidMapping.getPNForLID !== 'function') return null;
  try {
    const resolved = await lidMapping.getPNForLID(lidJid);
    const jid =
      typeof resolved === 'string'
        ? normalizeJid(resolved)
        : normalizeJid(resolved?.jid || resolved?.pn || resolved?.phoneNumber);
    return jid && jid.endsWith('@s.whatsapp.net') ? jid : null;
  } catch {
    return null;
  }
}

export async function resolveVV3Recipients(ctx) {
  if (!ctx?.mentions) throw commandUsageError(NO_RECIPIENTS);
  if (!Array.isArray(ctx.mentions)) throw commandUsageError(INVALID_RECIPIENT);

  const normalizedMentions = [];
  for (const mention of ctx.mentions) {
    const normalized = normalizeJid(mention);
    if (!normalized) throw commandUsageError(INVALID_RECIPIENT);
    if (normalized.endsWith('@broadcast') || isGroupJid(normalized)) {
      throw commandUsageError(INVALID_RECIPIENT);
    }
    if (!isUserJid(normalized)) throw commandUsageError(INVALID_RECIPIENT);
    if (!normalizedMentions.includes(normalized)) normalizedMentions.push(normalized);
  }

  if (normalizedMentions.length === 0) throw commandUsageError(NO_RECIPIENTS);

  const recipients = [];
  for (const mention of normalizedMentions) {
    const participant = findParticipant(ctx.groupMeta, mention);
    if (!participant) throw commandUsageError(INVALID_RECIPIENT);

    let recipient = null;
    if (mention.endsWith('@s.whatsapp.net')) {
      recipient = mention;
    } else if (mention.endsWith('@lid')) {
      const aliases = phoneAliases(participant);
      recipient = aliases[0] || await resolvePhoneFromLid(ctx, mention);
    }

    if (!recipient || !isUserJid(recipient) || recipient.endsWith('@lid')) {
      throw commandUsageError(INVALID_RECIPIENT);
    }
    if (recipient.endsWith('@broadcast') || isGroupJid(recipient)) {
      throw commandUsageError(INVALID_RECIPIENT);
    }
    if (!recipients.includes(recipient)) recipients.push(recipient);
  }

  if (recipients.length > MAX_RECIPIENTS) throw commandUsageError(TOO_MANY);
  return recipients;
}

export async function deliverVV3Media(ctx, recipients, content) {
  if (!ctx?.sock || typeof ctx.sock.sendMessage !== 'function') {
    throw new CommandError('Private view-once delivery failed.');
  }

  const successful = [];
  const failed = [];
  for (const recipient of recipients) {
    try {
      const result = await ctx.sock.sendMessage(recipient, content);
      if (result == null) {
        failed.push(recipient);
      } else {
        successful.push(recipient);
      }
    } catch {
      failed.push(recipient);
    }
  }

  return { successful, failed };
}

export default {
  name: 'vv3',
  aliases: [],
  description: 'Send a quoted view-once media privately to up to three mentioned group members.',
  category: 'sovereign',
  usage: 'vv3 @user1 @user2',
  permissions: ['group', 'owner'],
  cooldownMs: 3000,
  timeoutMs: 45000,
  async execute(ctx) {
    if (!ctx?.isGroup) {
      throw new CommandError('VV3 only works inside a group.');
    }
    if (!ctx?.isOwner) {
      throw new CommandError('Only the Sovereign owner may invoke this curse.');
    }

    const recipients = await resolveVV3Recipients(ctx);
    try {
      requireQuotedViewOnce(ctx);
    } catch (error) {
      if (error instanceof CommandError) throw commandUsageError(error.message);
      throw error;
    }

    const recovered = await recoverQuotedViewOnce(ctx);
    const content = toSendContent(recovered);
    const outcome = await deliverVV3Media(ctx, recipients, content);

    if (outcome.successful.length > 0 && outcome.failed.length === 0) {
      const count = outcome.successful.length;
      await ctx.reply(
        `Private view-once media was sent to ${count} recipient${count === 1 ? '' : 's'}.`,
      );
      return outcome;
    }

    if (outcome.successful.length > 0) {
      await ctx.reply(
        `Private view-once delivery: ${outcome.successful.length} sent, ${outcome.failed.length} failed.`,
      );
      return outcome;
    }

    throw new CommandError('Private view-once delivery failed for all recipients.');
  },
};
