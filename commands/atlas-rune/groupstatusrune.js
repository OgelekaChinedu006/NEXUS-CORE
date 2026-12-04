import { executeRuneCommand } from '../../lib/rune-commands.js';

export default {
  name: 'groupstatusrune',
  aliases: [],
  description: 'Configure the Group Status Rune against group status publications.',
  category: 'atlas-rune',
  usage: 'groupstatusrune [on|off|mercy|grace|exile|status|help]',
  permissions: ['admin'],
  cooldownMs: 2000,
  async execute(ctx) {
    await executeRuneCommand(ctx, 'groupstatus');
  },
};
