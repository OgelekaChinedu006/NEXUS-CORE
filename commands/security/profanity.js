import { executeProfanityCommand } from '../../lib/profanity.js';

export default {
  name: 'profanity',
  aliases: ['cleanse'],
  description: 'Ward the domain against profane speech.',
  category: 'security',
  usage: 'profanity [on|off|mercy|grace|exile|punish kick|reset @user|status|help]',
  permissions: ['admin'],
  cooldownMs: 2000,
  async execute(ctx) {
    await executeProfanityCommand(ctx);
  },
};
