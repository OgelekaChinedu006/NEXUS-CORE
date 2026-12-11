import { directResponse } from '../../lib/formatter.js';
import { CommandError, commandUsageError } from '../../lib/helpers.js';
import { evaluateEquation } from '../../lib/calculator.js';

export default {
  name: 'equation',
  aliases: ['calc'],
  description: 'Sever a mathematical equation down to its result.',
  category: 'utility',
  usage: 'equation <expression>',
  permissions: ['public'],
  cooldownMs: 1500,
  async execute(ctx) {
    if (!ctx.argsText) throw commandUsageError('Provide an equation to sever.');
    let result;
    try {
      result = evaluateEquation(ctx.argsText);
    } catch (error) {
      if (error instanceof CommandError) throw commandUsageError(error.message);
      throw error;
    }
    await ctx.reply(
      directResponse('EQUATION SEVERED', [
        `🩸 EXPRESSION: ${ctx.argsText.slice(0, 200)}`,
        `⚡ RESULT: ${result}`,
      ].join('\n')),
    );
  },
};
