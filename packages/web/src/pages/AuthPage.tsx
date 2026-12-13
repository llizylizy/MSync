import { useState, type FormEvent } from 'react';
import { Disc3, Lock, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { LanguageSwitcher, useI18n } from '../lib/i18n';

interface AuthPageProps {
  initialized: boolean;
  onAuthenticated: () => void;
}

export function AuthPage({ initialized, onAuthenticated }: AuthPageProps) {
  const { t } = useI18n();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!initialized && password !== confirmPassword) {
      setError(t('Passwords do not match'));
      return;
    }

    setLoading(true);
    try {
      const endpoint = initialized ? '/api/auth/login' : '/api/auth/setup';
      await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-950 p-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/70 p-8 shadow-2xl">
        <div className="flex items-start justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            <div className="h-11 w-11 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Disc3 className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">MSync</h1>
              <p className="text-xs text-zinc-400">
                {initialized ? t('Single-Admin Music Sync Server') : t('Create Single-Admin Account')}
              </p>
            </div>
          </div>
          <LanguageSwitcher />
        </div>

        {!initialized && (
          <div className="mb-5 rounded-lg border border-emerald-500/20 bg-emerald-500/10 p-3 text-xs text-emerald-200 flex items-start gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5 text-emerald-400" />
            <span>
              {t('First-time setup: create your single admin account. All platform plugins stay disabled until you enable them inside the Admin Panel.')}
            </span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">{t('Username')}</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoFocus
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">{t('Password')}</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={6}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          {!initialized && (
            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                {t('Confirm Password')}
              </label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                minLength={6}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-zinc-950 transition cursor-pointer"
          >
            <Lock className="h-4 w-4" />
            {loading
              ? t('Please wait...')
              : initialized
                ? t('Sign In to Admin Panel')
                : t('Initialize Admin & Continue')}
          </button>
        </form>
      </div>
    </div>
  );
}
