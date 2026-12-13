import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { NotificationEventType } from '@msync/shared';
import { Bell, CheckCircle2, Lock, Send, Sparkles } from 'lucide-react';
import { api, type AiConfigView, type NotificationChannelView } from '../lib/api';
import { useI18n } from '../lib/i18n';

const EVENT_OPTIONS: Array<{ id: NotificationEventType; label: string }> = [
  { id: 'sync_completed', label: 'Sync Run Completed' },
  { id: 'uncertain_matches', label: 'Uncertain Matches Need Review' },
  { id: 'sync_failed', label: 'Sync Run Failed' },
  { id: 'auth_expired', label: 'Platform Auth Expired' },
  { id: 'rate_limited', label: 'API Rate Limit Cooldown Triggered' },
];

export function NotificationsPage() {
  const { t } = useI18n();
  const [channels, setChannels] = useState<NotificationChannelView[]>([]);
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [events, setEvents] = useState<NotificationEventType[]>([]);
  const [hasSavedToken, setHasSavedToken] = useState(false);
  const [tokenMasked, setTokenMasked] = useState('');

  // Cloud AI matcher config
  const [aiBaseUrl, setAiBaseUrl] = useState('');
  const [aiApiKey, setAiApiKey] = useState('');
  const [aiModel, setAiModel] = useState('');
  const [aiHasKey, setAiHasKey] = useState(false);
  const [aiKeyMasked, setAiKeyMasked] = useState('');

  // Admin password change
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [res, aiRes] = await Promise.all([
        api<{ channels: NotificationChannelView[] }>('/api/notifications'),
        api<{ ai: AiConfigView }>('/api/settings/ai').catch(() => null),
      ]);
      setChannels(res.channels);
      const tg = res.channels.find((c) => c.id === 'telegram');
      if (tg) {
        setEnabled(tg.enabled);
        setEvents(tg.events);
        setChatId(tg.config.chatId ?? '');
        setHasSavedToken(Boolean(tg.config.hasBotToken));
        setTokenMasked(tg.config.botTokenMasked ?? '');
      }
      if (aiRes?.ai) {
        setAiBaseUrl(aiRes.ai.baseUrl);
        setAiModel(aiRes.ai.model);
        setAiHasKey(aiRes.ai.hasApiKey);
        setAiKeyMasked(aiRes.ai.apiKeyMasked);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleEvent = (evt: NotificationEventType) => {
    setEvents((prev) => (prev.includes(evt) ? prev.filter((e) => e !== evt) : [...prev, evt]));
  };

  const saveTelegram = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api('/api/notifications/telegram', {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          events,
          config: {
            chatId: chatId.trim(),
            ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
          },
        }),
      });
      setBotToken('');
      setNotice(t('Telegram notification settings saved.'));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api('/api/notifications/telegram/test', { method: 'POST' });
      setNotice(t('Test message sent to Telegram successfully!'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword('');
      setNewPassword('');
      setNotice(t('Admin password updated.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveAiConfig = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api('/api/settings/ai', {
        method: 'PUT',
        body: JSON.stringify({
          baseUrl: aiBaseUrl.trim(),
          model: aiModel.trim(),
          ...(aiApiKey.trim() ? { apiKey: aiApiKey.trim() } : {}),
        }),
      });
      setAiApiKey('');
      setNotice(t('Cloud AI matcher settings saved.'));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const testAiConfig = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api('/api/settings/ai/test', { method: 'POST' });
      setNotice(t('Cloud AI endpoint responded successfully!'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h2 className="text-xl font-semibold text-white">{t('Notifications & Admin Security')}</h2>
        <p className="text-xs text-zinc-400">
          {t('Push sync results, uncertain-match alerts, and rate-limit warnings to Telegram.')}
        </p>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* Telegram Configuration */}
      {channels.length > 0 && (
        <form
          onSubmit={saveTelegram}
          className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-semibold text-white">{t('Telegram Bot Channel')}</h3>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              {t('Enabled')}
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block text-zinc-300 mb-1">
                {t('Bot Token')}{' '}
                {hasSavedToken && <span className="text-emerald-400">({tokenMasked})</span>}
              </label>
              <input
                type="password"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder={
                  hasSavedToken ? t('Leave blank to keep saved token') : '123456:ABC-DEF...'
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="block text-zinc-300 mb-1">{t('Chat ID')}</label>
              <input
                type="text"
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                placeholder="e.g. 123456789 or -100..."
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
              />
            </div>
          </div>

          <div className="space-y-2 text-xs">
            <div className="text-zinc-400 font-medium">{t('Notify on events:')}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {EVENT_OPTIONS.map((opt) => (
                <label key={opt.id} className="flex items-center gap-2 text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={events.includes(opt.id)}
                    onChange={() => toggleEvent(opt.id)}
                  />
                  {t(opt.label)}
                </label>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={() => void sendTest()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-3.5 py-2 text-xs text-zinc-200 cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" />
              {t('Send Test Message')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
            >
              {t('Save Telegram Settings')}
            </button>
          </div>
        </form>
      )}

      {/* Cloud AI Matcher Card */}
      <form
        onSubmit={saveAiConfig}
        className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-violet-400" />
            <h3 className="text-sm font-semibold text-white">
              {t('Cloud AI Matcher (OpenAI-Compatible)')}
            </h3>
          </div>
          <span className="text-[11px] text-zinc-400">
            {t('Used only on sync rules with AI matching enabled')}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div>
            <label className="block text-zinc-300 mb-1">{t('Base URL')}</label>
            <input
              type="url"
              value={aiBaseUrl}
              onChange={(e) => setAiBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-zinc-300 mb-1">{t('Model')}</label>
            <input
              type="text"
              value={aiModel}
              onChange={(e) => setAiModel(e.target.value)}
              placeholder="gpt-4o-mini"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-zinc-300 mb-1">
              {t('API Key')} {aiHasKey && <span className="text-emerald-400">({aiKeyMasked})</span>}
            </label>
            <input
              type="password"
              value={aiApiKey}
              onChange={(e) => setAiApiKey(e.target.value)}
              placeholder={aiHasKey ? t('Leave blank to keep saved key') : 'sk-...'}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-1">
          <button
            type="button"
            onClick={() => void testAiConfig()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-3.5 py-2 text-xs text-zinc-200 cursor-pointer"
          >
            {t('Test AI Connection')}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-violet-500 hover:bg-violet-400 px-4 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
          >
            {t('Save AI Settings')}
          </button>
        </div>
      </form>

      {/* Admin Password Card */}
      <form
        onSubmit={changePassword}
        className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
      >
        <div className="flex items-center gap-2">
          <Lock className="h-4 w-4 text-emerald-400" />
          <h3 className="text-sm font-semibold text-white">{t('Admin Password')}</h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block text-zinc-300 mb-1">{t('Current Password')}</label>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              required
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-zinc-300 mb-1">{t('New Password (min 6 chars)')}</label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              minLength={6}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-white"
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            className="rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-4 py-2 text-xs font-medium text-white cursor-pointer"
          >
            {t('Update Password')}
          </button>
        </div>
      </form>
    </div>
  );
}
