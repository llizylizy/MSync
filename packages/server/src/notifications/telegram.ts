import type { NotificationChannelDriver, NotificationPayload } from './types.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class TelegramChannelDriver implements NotificationChannelDriver {
  readonly type = 'telegram';
  readonly displayName = 'Telegram Bot';

  async send(config: Record<string, unknown>, payload: NotificationPayload): Promise<void> {
    const botToken = typeof config.botToken === 'string' ? config.botToken.trim() : '';
    const chatId = typeof config.chatId === 'string' ? config.chatId.trim() : '';
    if (!botToken || !chatId) {
      throw new Error('Telegram Bot Token and Chat ID are required');
    }

    const lines = [
      `<b>[MSync] ${escapeHtml(payload.title)}</b>`,
      escapeHtml(payload.summary),
    ];

    if (payload.details) {
      lines.push('');
      for (const [key, value] of Object.entries(payload.details)) {
        lines.push(`• <b>${escapeHtml(key)}:</b> <code>${escapeHtml(String(value))}</code>`);
      }
    }

    lines.push(`\n<i>${escapeHtml(payload.timestamp)}</i>`);

    const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });

    const data = (await res.json()) as { ok?: boolean; description?: string };
    if (!res.ok || !data.ok) {
      throw new Error(`Telegram API error (${res.status}): ${data.description ?? 'Unknown error'}`);
    }
  }

  async test(config: Record<string, unknown>): Promise<void> {
    await this.send(config, {
      event: 'sync_completed',
      title: 'Test Notification',
      summary: 'Your MSync Telegram notification channel is connected and working.',
      details: {
        Status: 'OK',
      },
      timestamp: new Date().toISOString(),
    });
  }
}
