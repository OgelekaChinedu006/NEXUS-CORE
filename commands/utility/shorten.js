import { fullFrame } from '../../lib/formatter.js';
import { CommandError, commandUsageError, isHttpUrl } from '../../lib/helpers.js';

export default {
  name: 'shorten',
  aliases: ['compress'],
  description: 'Compress a long gate into a shorter link.',
  category: 'utility',
  usage: 'shorten <url>',
  permissions: ['public'],
  cooldownMs: 5000,
  async execute(ctx) {
    const url = ctx.argsText.trim();
    if (!url) throw commandUsageError('Provide the full http(s) URL to compress.');
    if (!ctx.services.utilities) throw new CommandError('The link spirits are not bound to this vessel.');
    if (!isHttpUrl(url)) throw commandUsageError('Provide a full http(s) URL to shorten.');
    if (url.length > 2000) throw commandUsageError('That URL is too long.');
    const short = await ctx.services.utilities.shorten(url);
    await ctx.reply(fullFrame('🔗 SHORT GATE', [`🩸 ORIGINAL: ${url.slice(0, 500)}`, `⚡ SHORT: ${short}`]));
  },
};
