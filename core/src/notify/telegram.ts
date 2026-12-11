import { http, HttpError } from '../engines/http.ts';

/** Overridable for tests. */
const API = process.env.CINEHARBOR_TELEGRAM_API ?? 'https://api.telegram.org';

export interface TgUpdate {
  update_id: number;
  message?: { chat: { id: number; first_name?: string; username?: string }; text?: string; from?: { id: number } };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number }; from: { id: number } };
}

export type InlineKeyboard = { text: string; callback_data?: string; url?: string }[][];

/** Minimal Telegram Bot API client (https://core.telegram.org/bots/api). */
export class TelegramBot {
  constructor(private token: string) {}

  private call<T>(method: string, body: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    return http<{ ok: boolean; result: T; description?: string }>(`${API}/bot${this.token}/${method}`, { method: 'POST', json: body, timeoutMs }).then((r) => {
      if (!r.ok) throw new Error(r.description ?? 'telegram_error');
      return r.result;
    });
  }

  getMe() {
    return this.call<{ id: number; username: string; first_name: string }>('getMe');
  }

  /** Long polling: waits up to `timeout` seconds for new messages/button presses. */
  getUpdates(offset: number, timeout = 25) {
    return this.call<TgUpdate[]>('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] }, (timeout + 10) * 1000);
  }

  sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }

  /** Photo with caption; falls back to plain text if Telegram can't fetch the image. */
  async sendPhoto(chatId: number, photoUrl: string | null, caption: string, keyboard?: InlineKeyboard) {
    if (!photoUrl) return this.sendMessage(chatId, caption, keyboard);
    try {
      return await this.call('sendPhoto', {
        chat_id: chatId,
        photo: photoUrl,
        caption,
        parse_mode: 'HTML',
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    } catch (err) {
      if (err instanceof HttpError || err instanceof Error) return this.sendMessage(chatId, caption, keyboard);
      throw err;
    }
  }

  answerCallback(id: string, text?: string) {
    return this.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) });
  }

  editKeyboard(chatId: number, messageId: number, keyboard: InlineKeyboard) {
    return this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: keyboard } }).catch(() => {});
  }
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
