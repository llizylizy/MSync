import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  CheckCircle2,
  ExternalLink,
  KeyRound,
  ListMusic,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { PlatformBadge, StatusBadge } from '../components/Badges';
import { api, formatRelativeTime, type AccountView, type Playlist, type PluginView } from '../lib/api';
import { useI18n } from '../lib/i18n';

export function AccountsPage() {
  const { t } = useI18n();
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add / renew account modal state
  const [showAdd, setShowAdd] = useState(false);
  const [renewingAccount, setRenewingAccount] = useState<AccountView | null>(null);
  const [platformChoice, setPlatformChoice] = useState<'netease' | 'qq-music' | 'spotify'>('netease');
  const [authChoice, setAuthChoice] = useState<'qr' | 'cookie'>('qr');
  const [label, setLabel] = useState('');
  const [cookieInput, setCookieInput] = useState('');
  const [qrKey, setQrKey] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrStatus, setQrStatus] = useState<string>('');
  const [spotifyStatus, setSpotifyStatus] = useState<string>('');
  const [spotifyAuthUrl, setSpotifyAuthUrl] = useState<string | null>(null);
  const [spotifyRedirectUri, setSpotifyRedirectUri] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const oauthCleanupRef = useRef<(() => void) | null>(null);

  // Playlist browser drawer
  const [browsingAccount, setBrowsingAccount] = useState<AccountView | null>(null);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [playlistsLoading, setPlaylistsLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      const [acctRes, plugRes] = await Promise.all([
        api<{ accounts: AccountView[] }>('/api/accounts'),
        api<{ plugins: PluginView[] }>('/api/plugins'),
      ]);
      setAccounts(acctRes.accounts);
      setPlugins(plugRes.plugins);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const params = new URLSearchParams(window.location.search);
    const oauth = params.get('oauth');
    if (oauth === 'success') {
      setNotice(t('Spotify account connected successfully.'));
      window.history.replaceState({}, '', window.location.pathname);
    } else if (oauth === 'error') {
      setError(params.get('message') ?? 'Spotify OAuth failed');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [load, t]);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (oauthCleanupRef.current) {
      oauthCleanupRef.current();
      oauthCleanupRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => stopPolling();
  }, [stopPolling]);

  const resetAuthDrafts = () => {
    stopPolling();
    setQrKey(null);
    setQrDataUrl(null);
    setQrStatus('');
    setCookieInput('');
    setSpotifyStatus('');
    setSpotifyAuthUrl(null);
    setSpotifyRedirectUri(null);
    setError(null);
  };

  const closeAddModal = () => {
    resetAuthDrafts();
    setShowAdd(false);
    setRenewingAccount(null);
  };

  const openRenewModal = (acct: AccountView) => {
    resetAuthDrafts();
    setRenewingAccount(acct);
    setPlatformChoice(acct.pluginId as 'netease' | 'qq-music');
    setAuthChoice('cookie');
    setShowAdd(true);
  };

  const startQr = async (platform: 'netease' | 'qq-music') => {
    stopPolling();
    setBusy(true);
    setError(null);
    const isQQ = platform === 'qq-music';
    const targetAccountId = renewingAccount?.id;
    const targetLabel = renewingAccount?.label;
    setQrStatus(isQQ ? t('Generating QQ Music QR code...') : t('Generating Netease QR code...'));
    try {
      const res = await api<{ key: string; qrUrl: string; qrImageDataUrl?: string }>(
        `/api/plugins/${platform}/qr/start`,
        { method: 'POST' }
      );
      setQrKey(res.key);
      const dataUrl = res.qrImageDataUrl
        ? res.qrImageDataUrl
        : await QRCode.toDataURL(res.qrUrl, { width: 220, margin: 2 });
      setQrDataUrl(dataUrl);
      setQrStatus(
        isQQ
          ? t('Scan with QQ Music, WeChat, or QQ mobile app...')
          : t('Scan with the Netease Cloud Music mobile app...')
      );

      const defaultLabel = isQQ ? 'QQ Music Account' : 'Netease Account';
      const accountParam = targetAccountId ? `&accountId=${encodeURIComponent(targetAccountId)}` : '';
      pollRef.current = setInterval(() => {
        void (async () => {
          try {
            const poll = await api<{
              status: string;
              message?: string;
              account?: AccountView;
            }>(
              `/api/plugins/${platform}/qr/poll?key=${encodeURIComponent(res.key)}&label=${encodeURIComponent(
                label.trim() || defaultLabel
              )}${accountParam}`
            );
            if (poll.status === 'waiting') {
              setQrStatus(t('Waiting for scan...'));
            } else if (poll.status === 'scanned') {
              setQrStatus(t('Scanned! Confirm login on your phone...'));
            } else if (poll.status === 'expired') {
              setQrStatus(t('QR code expired. Click Regenerate QR.'));
              stopPolling();
            } else if (poll.status === 'authorized') {
              closeAddModal();
              setNotice(
                targetAccountId
                  ? t('Renewed cookie for {label}', {
                      label: poll.account?.label ?? targetLabel ?? '',
                    })
                  : isQQ
                    ? t('Connected QQ Music account: {name}', { name: poll.account?.displayName ?? '' })
                    : t('Connected Netease account: {name}', { name: poll.account?.displayName ?? '' })
              );
              await load();
            }
          } catch (err) {
            setQrStatus(err instanceof Error ? err.message : String(err));
          }
        })();
      }, 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setQrStatus('');
    } finally {
      setBusy(false);
    }
  };

  const submitCookie = async (platform: 'netease' | 'qq-music') => {
    setBusy(true);
    setError(null);
    const isQQ = platform === 'qq-music';
    try {
      if (renewingAccount) {
        const res = await api<{ account: AccountView }>(
          `/api/accounts/${renewingAccount.id}/cookie`,
          {
            method: 'PUT',
            body: JSON.stringify({
              cookie: cookieInput.trim(),
            }),
          }
        );
        closeAddModal();
        setLabel('');
        setNotice(t('Renewed cookie for {label}', { label: res.account.label }));
      } else {
        const res = await api<{ account: AccountView }>('/api/accounts', {
          method: 'POST',
          body: JSON.stringify({
            pluginId: platform,
            label: label.trim() || undefined,
            cookie: cookieInput.trim(),
          }),
        });
        closeAddModal();
        setLabel('');
        setNotice(
          isQQ
            ? t('Connected QQ Music account: {name}', { name: res.account.displayName })
            : t('Connected Netease account: {name}', { name: res.account.displayName })
        );
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startSpotifyOAuth = async () => {
    stopPolling();
    setBusy(true);
    setError(null);
    setSpotifyStatus(t('Starting Spotify authorization...'));
    setSpotifyAuthUrl(null);
    setSpotifyRedirectUri(null);

    // Open synchronously in click handler so popup blockers do not block the new tab
    const authTab = window.open('about:blank', '_blank');

    try {
      const res = await api<{ url: string; redirectUri: string; state: string }>(
        `/api/plugins/spotify/oauth/start?label=${encodeURIComponent(
          label.trim() || 'Spotify Account'
        )}&origin=${encodeURIComponent(window.location.origin)}`
      );
      setSpotifyAuthUrl(res.url);
      setSpotifyRedirectUri(res.redirectUri);

      if (authTab && !authTab.closed) {
        authTab.location.href = res.url;
        authTab.focus();
        setSpotifyStatus(t('Waiting for Spotify authorization in the new tab...'));
      } else {
        setSpotifyStatus(t('Browser blocked the new tab. Click the link below to open Spotify authorization.'));
      }
      setBusy(false);

      let completed = false;
      const handleResult = async (
        status: 'success' | 'error' | 'expired',
        displayName?: string,
        message?: string
      ) => {
        if (completed) return;
        completed = true;
        stopPolling();
        if (status === 'success') {
          setShowAdd(false);
          setLabel('');
          setSpotifyStatus('');
          setSpotifyAuthUrl(null);
          setSpotifyRedirectUri(null);
          setNotice(t('Connected Spotify account: {name}', { name: displayName || 'Spotify' }));
          await load();
        } else {
          setSpotifyStatus('');
          setError(message || 'Spotify OAuth failed');
        }
      };

      const onMessage = (event: MessageEvent) => {
        const data = event.data as {
          type?: string;
          status?: 'success' | 'error';
          displayName?: string;
          message?: string;
        } | null;
        if (data?.type !== 'msync:spotify-oauth' || !data.status) return;
        void handleResult(data.status, data.displayName, data.message);
      };
      window.addEventListener('message', onMessage);

      let channel: BroadcastChannel | null = null;
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('msync-spotify-oauth');
        channel.onmessage = (event: MessageEvent) => {
          const data = event.data as {
            type?: string;
            status?: 'success' | 'error';
            displayName?: string;
            message?: string;
          } | null;
          if (data?.type !== 'msync:spotify-oauth' || !data.status) return;
          void handleResult(data.status, data.displayName, data.message);
        };
      }

      oauthCleanupRef.current = () => {
        window.removeEventListener('message', onMessage);
        channel?.close();
      };

      pollRef.current = setInterval(() => {
        void (async () => {
          try {
            const st = await api<{
              status: 'pending' | 'success' | 'error' | 'expired';
              displayName?: string;
              message?: string;
            }>(`/api/plugins/spotify/oauth/status?state=${encodeURIComponent(res.state)}`);
            if (st.status !== 'pending') {
              await handleResult(st.status, st.displayName, st.message);
            }
          } catch {
            // Keep polling on transient network errors
          }
        })();
      }, 2000);
    } catch (err) {
      if (authTab && !authTab.closed) {
        authTab.close();
      }
      setSpotifyStatus('');
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const verifyAccount = async (id: string) => {
    setError(null);
    try {
      await api(`/api/accounts/${id}/verify`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    }
  };

  const deleteAccount = async (id: string) => {
    if (!window.confirm(t('Remove this platform account from MSync?'))) return;
    await api(`/api/accounts/${id}`, { method: 'DELETE' });
    await load();
  };

  const openPlaylists = async (acct: AccountView) => {
    setBrowsingAccount(acct);
    setPlaylists([]);
    setPlaylistsLoading(true);
    try {
      const res = await api<{ playlists: Playlist[] }>(`/api/accounts/${acct.id}/playlists`);
      setPlaylists(res.playlists);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlaylistsLoading(false);
    }
  };

  const neteaseEnabled = plugins.some((p) => p.id === 'netease' && p.enabled);
  const qqEnabled = plugins.some((p) => p.id === 'qq-music' && p.enabled);
  const spotifyEnabled = plugins.some((p) => p.id === 'spotify' && p.enabled);

  const openAddModal = (preferred?: 'netease' | 'qq-music' | 'spotify') => {
    resetAuthDrafts();
    setRenewingAccount(null);
    setShowAdd(true);
    setAuthChoice('qr');
    if (preferred) {
      setPlatformChoice(preferred);
    } else if (neteaseEnabled) {
      setPlatformChoice('netease');
    } else if (qqEnabled) {
      setPlatformChoice('qq-music');
    } else if (spotifyEnabled) {
      setPlatformChoice('spotify');
    } else {
      setPlatformChoice('netease');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">{t('Connected Platform Accounts')}</h2>
          <p className="text-xs text-zinc-400">
            {t('Single admin user, unlimited multi-account connections across enabled platforms.')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => openAddModal('netease')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition cursor-pointer ${
              neteaseEnabled
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20'
                : 'border-zinc-800 bg-zinc-900 text-zinc-500'
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('Connect {name}', { name: t('Netease') })}
          </button>
          <button
            onClick={() => openAddModal('qq-music')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition cursor-pointer ${
              qqEnabled
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
                : 'border-zinc-800 bg-zinc-900 text-zinc-500'
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('Connect {name}', { name: t('QQ Music') })}
          </button>
          <button
            onClick={() => openAddModal('spotify')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition cursor-pointer ${
              spotifyEnabled
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
                : 'border-zinc-800 bg-zinc-900 text-zinc-500'
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('Connect {name}', { name: t('Spotify') })}
          </button>
          <button
            onClick={() => openAddModal()}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            {t('Connect Account')}
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-sm text-zinc-400">{t('Loading accounts...')}</div>
      ) : accounts.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-10 text-center text-xs text-zinc-400">
          {t('No platform accounts connected yet. Enable Netease, QQ Music, or Spotify in Plugins, then click "Connect Account".')}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {accounts.map((acct) => {
            const pluginMeta = plugins.find((p) => p.id === acct.pluginId);
            const supportsCookie = pluginMeta
              ? pluginMeta.manifest.authMethods.includes('cookie')
              : acct.pluginId === 'netease' || acct.pluginId === 'qq-music';
            const isExpired = acct.status === 'expired' || acct.status === 'error';

            return (
              <div
                key={acct.id}
                className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 flex flex-col justify-between gap-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3 min-w-0">
                      {acct.avatarUrl ? (
                        <img
                          src={acct.avatarUrl}
                          alt={acct.displayName}
                          className="h-10 w-10 rounded-full object-cover border border-zinc-700"
                        />
                      ) : (
                        <div className="h-10 w-10 rounded-full bg-zinc-800 flex items-center justify-center text-xs font-semibold text-zinc-300">
                          {acct.displayName.slice(0, 2).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-white truncate">{acct.label}</div>
                        <div className="text-xs text-zinc-400 truncate">
                          {acct.displayName} · ID {acct.externalUserId}
                        </div>
                      </div>
                    </div>
                    <StatusBadge status={acct.status} />
                  </div>

                  <div className="mt-3 flex items-center gap-2">
                    <PlatformBadge platform={acct.pluginId} />
                    <span className="text-[11px] text-zinc-500 uppercase">{acct.authType}</span>
                  </div>

                  {acct.lastError && (
                    <div className="mt-2 rounded bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300">
                      {acct.lastError}
                    </div>
                  )}
                  <div className="mt-2 text-[11px] text-zinc-500">
                    {t('Verified: {time}', { time: formatRelativeTime(acct.lastVerifiedAt, t('Never')) })}
                  </div>
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-zinc-800/80 text-xs gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void openPlaylists(acct)}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-2.5 py-1 text-zinc-200 cursor-pointer"
                    >
                      <ListMusic className="h-3.5 w-3.5" />
                      {t('Playlists')}
                    </button>
                    <button
                      onClick={() => void verifyAccount(acct.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-2.5 py-1 text-zinc-200 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t('Verify')}
                    </button>
                    {isExpired && supportsCookie && (
                      <button
                        onClick={() => openRenewModal(acct)}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-2.5 py-1 text-amber-200 cursor-pointer"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        {t('Renew Cookie')}
                      </button>
                    )}
                  </div>
                  <button
                    onClick={() => void deleteAccount(acct.id)}
                    className="text-zinc-500 hover:text-rose-400 p-1 cursor-pointer"
                    title={t('Remove account')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Connect / Renew Account Modal */}
      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {renewingAccount
                  ? t('Renew Cookie — {label}', { label: renewingAccount.label })
                  : t('Connect Music Account')}
              </h3>
              <button
                onClick={closeAddModal}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>

            {error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                {error}
              </div>
            )}

            {renewingAccount ? (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                {t(
                  'Paste a fresh cookie or re-scan QR code for {name} (ID {id}) to restore this connection without changing sync rules.',
                  { name: renewingAccount.displayName, id: renewingAccount.externalUserId }
                )}
              </div>
            ) : (
              <>
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1">
                    {t('Account Label (for multi-account clarity)')}
                  </label>
                  <input
                    type="text"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={t('e.g. Personal Netease, QQ Music, Main Spotify')}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs">
                  <button
                    onClick={() => {
                      resetAuthDrafts();
                      setPlatformChoice('netease');
                    }}
                    className={`rounded-lg px-2 py-2 font-medium border cursor-pointer flex items-center justify-center ${
                      platformChoice === 'netease'
                        ? 'border-rose-500 bg-rose-500/15 text-rose-300'
                        : 'border-zinc-800 bg-zinc-950 text-zinc-400'
                    }`}
                  >
                    {t('Netease')}
                  </button>
                  <button
                    onClick={() => {
                      resetAuthDrafts();
                      setPlatformChoice('qq-music');
                    }}
                    className={`rounded-lg px-2 py-2 font-medium border cursor-pointer flex items-center justify-center ${
                      platformChoice === 'qq-music'
                        ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                        : 'border-zinc-800 bg-zinc-950 text-zinc-400'
                    }`}
                  >
                    {t('QQ Music')}
                  </button>
                  <button
                    onClick={() => {
                      resetAuthDrafts();
                      setPlatformChoice('spotify');
                    }}
                    className={`rounded-lg px-2 py-2 font-medium border cursor-pointer flex items-center justify-center ${
                      platformChoice === 'spotify'
                        ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                        : 'border-zinc-800 bg-zinc-950 text-zinc-400'
                    }`}
                  >
                    {t('Spotify')}
                  </button>
                </div>
              </>
            )}

            {(platformChoice === 'netease' || platformChoice === 'qq-music') && (
              <div className="grid grid-cols-2 gap-2 text-xs">
                <button
                  onClick={() => {
                    resetAuthDrafts();
                    setAuthChoice('qr');
                  }}
                  className={`rounded-lg px-2 py-1.5 font-medium border cursor-pointer flex items-center justify-center gap-1.5 ${
                    authChoice === 'qr'
                      ? 'border-zinc-500 bg-zinc-800 text-white'
                      : 'border-zinc-800 bg-zinc-950 text-zinc-400'
                  }`}
                >
                  <QrCode className="h-3.5 w-3.5" />
                  {t('QR Code')}
                </button>
                <button
                  onClick={() => {
                    resetAuthDrafts();
                    setAuthChoice('cookie');
                  }}
                  className={`rounded-lg px-2 py-1.5 font-medium border cursor-pointer flex items-center justify-center gap-1.5 ${
                    authChoice === 'cookie'
                      ? 'border-zinc-500 bg-zinc-800 text-white'
                      : 'border-zinc-800 bg-zinc-950 text-zinc-400'
                  }`}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {t('Cookie')}
                </button>
              </div>
            )}

            {platformChoice !== 'spotify' && authChoice === 'qr' && (() => {
              const isQQ = platformChoice === 'qq-music';
              const isEnabled = isQQ ? qqEnabled : neteaseEnabled;
              return (
                <div className="space-y-3 text-center">
                  {!isEnabled && (
                    <p className="text-xs text-amber-300">
                      {isQQ
                        ? t('QQ Music plugin is disabled. Enable it in Plugins first.')
                        : t('Netease plugin is disabled. Enable it in Plugins first.')}
                    </p>
                  )}
                  {qrDataUrl && (
                    <div className="inline-block rounded-xl bg-white p-3">
                      <img
                        src={qrDataUrl}
                        alt={isQQ ? 'QQ Music QR Code' : 'Netease QR Code'}
                        className="h-44 w-44"
                      />
                    </div>
                  )}
                  {qrStatus && <p className="text-xs text-zinc-300">{qrStatus}</p>}
                  <button
                    onClick={() => void startQr(platformChoice)}
                    disabled={!isEnabled || busy}
                    className={`w-full rounded-lg disabled:opacity-40 px-4 py-2 text-xs font-semibold cursor-pointer ${
                      isQQ
                        ? 'bg-amber-500 hover:bg-amber-400 text-zinc-950'
                        : 'bg-rose-500 hover:bg-rose-400 text-white'
                    }`}
                  >
                    {qrKey
                      ? t('Regenerate QR Code')
                      : isQQ
                        ? t('Generate QQ Music QR Code')
                        : t('Generate Netease QR Code')}
                  </button>
                </div>
              );
            })()}

            {platformChoice !== 'spotify' && authChoice === 'cookie' && (() => {
              const isQQ = platformChoice === 'qq-music';
              const isEnabled = isQQ ? qqEnabled : neteaseEnabled;
              return (
                <div className="space-y-3">
                  {!isEnabled && (
                    <p className="text-xs text-amber-300">
                      {isQQ
                        ? t('QQ Music plugin is disabled. Enable it in Plugins first.')
                        : t('Netease plugin is disabled. Enable it in Plugins first.')}
                    </p>
                  )}
                  <div>
                    <label className="block text-xs font-medium text-zinc-300 mb-1">
                      {isQQ
                        ? t('QQ Music Cookie String (from y.qq.com)')
                        : t('MUSIC_U Value or Full Cookie String')}
                    </label>
                    <textarea
                      rows={3}
                      value={cookieInput}
                      onChange={(e) => setCookieInput(e.target.value)}
                      placeholder={
                        isQQ
                          ? t('Paste cookie from y.qq.com containing uin=... and qm_keyst=...')
                          : t('Paste MUSIC_U=... or the raw MUSIC_U token from music.163.com')
                      }
                      className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                  <button
                    onClick={() => void submitCookie(platformChoice)}
                    disabled={!isEnabled || !cookieInput.trim() || busy}
                    className={`w-full rounded-lg disabled:opacity-40 px-4 py-2 text-xs font-semibold cursor-pointer ${
                      isQQ
                        ? 'bg-amber-500 hover:bg-amber-400 text-zinc-950'
                        : 'bg-rose-500 hover:bg-rose-400 text-white'
                    }`}
                  >
                    {renewingAccount ? t('Validate & Renew Cookie') : t('Validate & Connect Cookie')}
                  </button>
                </div>
              );
            })()}

            {platformChoice === 'spotify' && (
              <div className="space-y-3">
                {!spotifyEnabled && (
                  <p className="text-xs text-amber-300">
                    {t('Spotify plugin is disabled. Enable it and configure Client ID/Secret in Plugins first.')}
                  </p>
                )}
                <p className="text-xs text-zinc-400">
                  {t('Opens Spotify in a new tab to authorize library & playlist access while keeping this admin page open.')}
                </p>
                {spotifyStatus && <p className="text-xs text-zinc-300">{spotifyStatus}</p>}
                {spotifyRedirectUri && (
                  <div className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-[11px] text-zinc-400 space-y-1">
                    <div>{t('Redirect URI sent to Spotify:')}</div>
                    <div className="font-mono text-zinc-200 break-all">{spotifyRedirectUri}</div>
                  </div>
                )}
                {spotifyAuthUrl && (
                  <a
                    href={spotifyAuthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 hover:bg-zinc-800 px-4 py-2 text-xs font-medium text-emerald-300"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t('Open Spotify Authorization Tab')}
                  </a>
                )}
                <button
                  onClick={() => void startSpotifyOAuth()}
                  disabled={!spotifyEnabled || busy}
                  className="w-full rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 px-4 py-2 text-xs font-semibold text-zinc-950 cursor-pointer"
                >
                  {t('Authorize with Spotify (New Tab)')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Playlists Modal */}
      {browsingAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-white">
                  {t('{label} — Playlists', { label: browsingAccount.label })}
                </h3>
                <p className="text-xs text-zinc-400">{browsingAccount.displayName}</p>
              </div>
              <button
                onClick={() => setBrowsingAccount(null)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                {t('Close')}
              </button>
            </div>

            <div className="overflow-y-auto space-y-2 pr-1">
              {playlistsLoading ? (
                <div className="text-xs text-zinc-400 py-6 text-center">
                  {t('Loading playlists...')}
                </div>
              ) : playlists.length === 0 ? (
                <div className="text-xs text-zinc-400 py-6 text-center">
                  {t('No playlists found.')}
                </div>
              ) : (
                playlists.map((pl) => (
                  <div
                    key={pl.externalId}
                    className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-100 truncate">
                        {pl.name}{' '}
                        {pl.isLikedPlaylist && (
                          <span className="ml-1 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">
                            {t('Liked')}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-zinc-500 font-mono">{pl.externalId}</div>
                    </div>
                    <div className="shrink-0 font-mono text-zinc-300">
                      {t('{count} tracks', { count: pl.trackCount })}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
