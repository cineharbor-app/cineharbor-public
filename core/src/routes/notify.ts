import type { FastifyInstance } from 'fastify';
import type { Notifier, NotifyPrefs } from '../notify/notifier.ts';
import type { SecretsStore } from '../secrets.ts';
import { TelegramBot } from '../notify/telegram.ts';

export async function notifyRoutes(app: FastifyInstance, opts: { notifier: Notifier; secrets: SecretsStore }) {
  const { notifier, secrets } = opts;

  app.get('/api/telegram/status', async () => {
    const token = secrets.get().telegramToken;
    let bot: string | null = null;
    if (token) bot = await new TelegramBot(token).getMe().then((m) => m.username).catch(() => null);
    return { configured: !!token, bot, linked: notifier.linked(), prefs: notifier.prefs() };
  });

  /** Validates a BotFather token and stores it. */
  app.post<{ Body: { token: string } }>('/api/telegram/token', async (req, reply) => {
    const token = req.body?.token?.trim();
    if (!token) return reply.code(400).send({ error: 'token_required' });
    try {
      const me = await new TelegramBot(token).getMe();
      secrets.set({ telegramToken: token, telegramChatId: undefined });
      notifier.resetClient();
      return { bot: me.username };
    } catch {
      return reply.code(400).send({ error: 'telegram_token_invalid' });
    }
  });

  /** Polled by the UI while the user sends any message to the bot. */
  app.post('/api/telegram/link', async () => ({ linked: !!(await notifier.waitForLink()) }));

  app.post('/api/telegram/test', async () => {
    await notifier.send('✅ CineHarbor');
    return { ok: true };
  });

  app.put<{ Body: Partial<NotifyPrefs> }>('/api/telegram/prefs', async (req) => {
    notifier.setPrefs(req.body ?? {});
    return notifier.prefs();
  });

  app.post('/api/telegram/disconnect', async () => {
    secrets.set({ telegramToken: undefined, telegramChatId: undefined });
    notifier.resetClient();
    return { ok: true };
  });
}
