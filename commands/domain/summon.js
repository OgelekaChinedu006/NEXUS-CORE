import { fullFrame } from '../../lib/formatter.js';
import { displayMention } from '../../lib/helpers.js';
import {
  broadcastMentions,
  listEligibleParticipants,
} from '../../lib/mention-broadcast.js';

export default {
  name: 'summon',
  aliases: ['tagall'],
  description: 'Summon every soul in the domain at once.',
  category: 'domain',
  usage: 'summon [message]',
  permissions: ['group'],
  cooldownMs: 10000,
  async execute(ctx) {
    const participants = listEligibleParticipants(ctx.groupMeta, ctx.botJid);

    if (!participants.length) {
      await ctx.reply(fullFrame('☠️ EMPTY DOMAIN', ['No souls answered the register.']));
      return;
    }

    const announcement = ctx.argsText
      ? `🩸 WORD: ${ctx.argsText.slice(0, 300)}`
      : '🩸 No words were given. Presence is demanded.';

    const result = await broadcastMentions(ctx, {
      participants,
      formatBatch(batch) {
        return {
          text: fullFrame(
            '📣 SUMMONING',
            [
              '👹 THE KING SUMMONS YOU.',
              announcement,
              '',
              ...chunkMentions(batch),
            ],
            { showFooter: true },
          ),
          mentions: batch,
        };
      },
    });

    if (result.failed > 0) {
      await ctx.reply(
        fullFrame('☠️ INCOMPLETE SUMMONING', [
          `🩸 NAMED: ${result.sent}`,
          `⛓ UNREACHED: ${result.failed}`,
          'The remaining souls were not mentioned.',
        ]),
      );
    }
  },
};

function chunkMentions(jids, perLine = 8) {
  const lines = [];
  for (let index = 0; index < jids.length; index += perLine) {
    lines.push(jids.slice(index, index + perLine).map(displayMention).join(' '));
  }
  return lines;
}
