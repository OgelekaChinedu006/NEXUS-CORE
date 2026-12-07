import { CommandError } from '../../lib/helpers.js';

export default {
  name: 'resonate',
  aliases: ['soundsticker'],
  description: 'Turn a quoted video into an animated sticker with sound.',
  category: 'media',
  usage: 'Reply to a video with !resonate',
  permissions: ['public'],
  cooldownMs: 0,
  timeoutMs: 120000,
  async execute(ctx) {
    const service = ctx.services?.soundSticker;
    if (!service) throw new CommandError('Sound-sticker processing is unavailable.');
    if (typeof ctx.connection?.rememberSent !== 'function') {
      throw new CommandError('Sound-sticker resend protection is unavailable.');
    }

    await service.createAndSend({
      socket: ctx.sock,
      chatJid: ctx.chatJid,
      quoted: ctx.quoted,
      commandMessage: ctx.message,
      rememberSent: (id, message, key) => ctx.connection.rememberSent(id, message, key),
    });
  },
};
