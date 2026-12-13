import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export type Locale = 'en' | 'zh' | 'ja';

const STORAGE_KEY = 'msync.lang';

export const TRANSLATIONS: Record<string, { zh: string; ja: string }> = {
  // Navigation & App Shell
  'Connecting to MSync...': { zh: '正在连接 MSync...', ja: 'MSync に接続中...' },
  'Music Sync Server': { zh: '音乐同步服务器', ja: '音楽同期サーバー' },
  Dashboard: { zh: '仪表盘', ja: 'ダッシュボード' },
  Plugins: { zh: '插件', ja: 'プラグイン' },
  Accounts: { zh: '账号', ja: 'アカウント' },
  'Sync Rules': { zh: '同步规则', ja: '同期ルール' },
  'Song Grid': { zh: '歌曲列表', ja: '曲一覧' },
  Snapshots: { zh: '快照', ja: 'スナップショット' },
  Notifications: { zh: '通知设置', ja: '通知設定' },
  'Live Stream': { zh: '实时连接', ja: 'ライブ接続' },
  'Connecting...': { zh: '连接中...', ja: '接続中...' },
  'Sign Out': { zh: '退出登录', ja: 'サインアウト' },
  'Matching finished for {name}: {count} track(s) could not be auto-synced and need your decision.': {
    zh: '“{name}”匹配完成：有 {count} 首歌曲无法自动同步，需要您确认。',
    ja: '「{name}」のマッチングが完了しました：{count} 曲が自動同期できず確認が必要です。',
  },
  'Review {count} Track(s)': { zh: '处理 {count} 首歌曲', ja: '{count} 曲を確認' },
  Dismiss: { zh: '关闭', ja: '閉じる' },

  // Common
  Refresh: { zh: '刷新', ja: '更新' },
  Close: { zh: '关闭', ja: '閉じる' },
  Cancel: { zh: '取消', ja: 'キャンセル' },
  Configure: { zh: '配置', ja: '設定' },
  Never: { zh: '从未', ja: 'なし' },
  'Working...': { zh: '处理中...', ja: '処理中...' },
  'Save Settings': { zh: '保存设置', ja: '設定を保存' },
  'Please wait...': { zh: '请稍候...', ja: 'お待ちください...' },

  // Platforms & Statuses
  Netease: { zh: '网易云音乐', ja: 'NetEase Music' },
  Spotify: { zh: 'Spotify', ja: 'Spotify' },
  'YouTube Music': { zh: 'YouTube Music', ja: 'YouTube Music' },
  'QQ Music': { zh: 'QQ 音乐', ja: 'QQ Music' },
  synced: { zh: '已同步', ja: '同期済み' },
  completed: { zh: '已完成', ja: '完了' },
  connected: { zh: '已连接', ja: '接続済み' },
  uncertain: { zh: '待确认', ja: '要確認' },
  partial: { zh: '部分完成', ja: '一部完了' },
  pending: { zh: '待同步', ja: '保留中' },
  running: { zh: '运行中', ja: '実行中' },
  unmatched: { zh: '未匹配', ja: '未一致' },
  skipped: { zh: '已跳过', ja: 'スキップ' },
  failed: { zh: '失败', ja: '失敗' },
  expired: { zh: '已过期', ja: '期限切れ' },
  error: { zh: '错误', ja: 'エラー' },

  // AuthPage
  'Single-Admin Music Sync Server': { zh: '单管理员音乐同步服务器', ja: 'シングル管理者音楽同期サーバー' },
  'Create Single-Admin Account': { zh: '创建单管理员账号', ja: '管理者アカウントを作成' },
  'First-time setup: create your single admin account. All platform plugins stay disabled until you enable them inside the Admin Panel.': {
    zh: '首次使用：请创建管理员账号。在您于后台启用之前，所有平台插件均保持禁用状态。',
    ja: '初回セットアップ：管理者アカウントを作成してください。管理画面で有効化するまで、すべてのプラグインは無効のままです。',
  },
  Username: { zh: '用户名', ja: 'ユーザー名' },
  Password: { zh: '密码', ja: 'パスワード' },
  'Confirm Password': { zh: '确认密码', ja: 'パスワード（確認）' },
  'Passwords do not match': { zh: '两次输入的密码不一致', ja: 'パスワードが一致しません' },
  'Sign In to Admin Panel': { zh: '登录管理面板', ja: '管理画面にサインイン' },
  'Initialize Admin & Continue': { zh: '初始化管理员并继续', ja: '管理者を作成して続行' },

  // DashboardPage
  'Loading dashboard telemetry...': { zh: '正在加载仪表盘数据...', ja: 'ダッシュボードを読み込み中...' },
  'System Overview': { zh: '系统概览', ja: 'システム概要' },
  'Plugin state, API speed guards, sync health, and snapshot protection': {
    zh: '插件状态、API 限速保护、同步健康度与快照保护',
    ja: 'プラグイン状態、API レート制御、同期状況、スナップショット保護',
  },
  'Enabled Plugins': { zh: '已启用插件', ja: '有効なプラグイン' },
  'Connected Accounts': { zh: '已连接账号', ja: '接続済みアカウント' },
  'Synced Songs': { zh: '已同步歌曲', ja: '同期済み曲数' },
  'Uncertain Matches': { zh: '待确认匹配', ja: '要確認の一致' },
  'Safety Snapshots': { zh: '安全快照', ja: '安全スナップショット' },
  'API Speed & Rate-Limit Guards': { zh: 'API 速率与限流保护', ja: 'API 速度・レート制限ガード' },
  'Per-plugin throttlers': { zh: '各插件限流器', ja: 'プラグイン別スロットリング' },
  'No plugins are currently enabled. Enable Netease or Spotify in': {
    zh: '当前未启用任何插件。请在',
    ja: '現在有効なプラグインはありません。',
  },
  'to activate safe API pacing.': {
    zh: '中启用网易云音乐或 Spotify，以激活安全 API 限流。',
    ja: 'で NetEase Music または Spotify を有効にして API 制御を開始してください。',
  },
  '{rpm} req/min · max {conc} concurrent · {delay}ms+{jitter}ms gap': {
    zh: '{rpm} 次/分 · 最大并发 {conc} · 间隔 {delay}ms+{jitter}ms',
    ja: '{rpm} 回/分 · 最大同時 {conc} · 間隔 {delay}ms+{jitter}ms',
  },
  Tokens: { zh: '令牌数', ja: 'トークン' },
  Queue: { zh: '队列', ja: 'キュー' },
  'Total Calls': { zh: '总调用数', ja: '総呼び出し' },
  '429 Hits': { zh: '429 触发', ja: '429 回数' },
  'Cooldown active until {time}': { zh: '冷却中，结束时间：{time}', ja: 'クールダウン中（{time} まで）' },
  'Upcoming Timer & Auto Syncs': { zh: '即将执行的定时与自动同步', ja: '予定されている定期・自動同期' },
  'Manage Rules': { zh: '管理规则', ja: 'ルール管理' },
  'No scheduled timer or auto-watch rules active yet.': {
    zh: '暂无激活的定时或自动监听规则。',
    ja: '有効なタイマー・自動監視ルールはまだありません。',
  },
  'Mode: {mode}': { zh: '模式：{mode}', ja: 'モード：{mode}' },
  'Recent Sync Runs': { zh: '最近同步记录', ja: '最近の同期実行' },
  'Inspect Song Grid →': { zh: '查看歌曲列表 →', ja: '曲一覧を見る →' },
  'No sync runs recorded yet. Create a rule in Sync Rules to start.': {
    zh: '暂无同步记录。请在“同步规则”中创建规则并开始同步。',
    ja: '同期履歴はまだありません。「同期ルール」からルールを作成してください。',
  },
  Started: { zh: '开始时间', ja: '開始時刻' },
  Trigger: { zh: '触发方式', ja: 'トリガー' },
  Status: { zh: '状态', ja: 'ステータス' },
  Scanned: { zh: '扫描数', ja: 'スキャン' },
  Added: { zh: '新增', ja: '追加' },
  Uncertain: { zh: '待确认', ja: '要確認' },

  // PluginsPage
  'Music Platform Plugins': { zh: '音乐平台插件', ja: '音楽プラットフォームプラグイン' },
  'All platform integrations operate as isolated plugins and stay dormant until you explicitly enable them.': {
    zh: '所有平台集成均作为独立插件运行，未手动启用前保持休眠状态。',
    ja: '各プラットフォーム連携は分離されたプラグインとして動作し、有効化するまで待機状態になります。',
  },
  'Loading plugins...': { zh: '正在加载插件...', ja: 'プラグインを読み込み中...' },
  'Coming Soon': { zh: '敬请期待', ja: '近日公開' },
  Enabled: { zh: '已启用', ja: '有効' },
  Enable: { zh: '启用', ja: '有効化' },
  'Safe Speed:': { zh: '安全速率：', ja: '安全速度：' },
  '{rpm} rpm': { zh: '{rpm} 次/分', ja: '{rpm} 回/分' },
  '{ms}ms delay': { zh: '{ms}ms 延迟', ja: '{ms}ms 遅延' },
  '{n} searches/run': { zh: '每次最多 {n} 次搜索', ja: '1回最大 {n} 検索' },
  'Cooldown until {time}': { zh: '冷却至 {time}', ja: '{time} までクールダウン' },
  'Clear Cooldown': { zh: '清除冷却', ja: 'クールダウン解除' },
  '{name} Settings': { zh: '{name} 设置', ja: '{name} 設定' },
  'Spotify Redirect URI': { zh: 'Spotify 回调地址 (Redirect URI)', ja: 'Spotify リダイレクト URI' },
  'Spotify requires 127.0.0.1 instead of localhost for local HTTP redirect URIs.': {
    zh: '本地 HTTP 回调地址需使用 127.0.0.1，Spotify 不接受 localhost。',
    ja: 'ローカル HTTP リダイレクト URI には localhost ではなく 127.0.0.1 を使用してください。',
  },
  '(Saved)': { zh: '(已保存)', ja: '(保存済み)' },
  'Leave blank to keep saved secret': { zh: '留空以保留已保存密钥', ja: '保存済みの値を維持する場合は空欄' },
  'API Policy & Rate Limit Pacing': { zh: 'API 策略与限流 pacing', ja: 'API ポリシーとレート制限' },
  'Requests / min': { zh: '每分钟请求数', ja: 'リクエスト / 分' },
  'Max Concurrency': { zh: '最大并发数', ja: '最大同時実行数' },
  'Min Delay (ms)': { zh: '最小延迟 (ms)', ja: '最小遅延 (ms)' },
  'Random Jitter (ms)': { zh: '随机抖动 (ms)', ja: 'ランダム揺らぎ (ms)' },
  'Max Searches / Run (0 = unlimited)': {
    zh: '每次运行最大搜索次数 (0 = 不限制)',
    ja: '1回の最大検索数 (0 = 無制限)',
  },
  'Keeping Netease / QQ Music ≤ 20 req/min and Spotify ≤ 12 req/min with a per-run search budget protects large libraries from 429 quota lockouts.': {
    zh: '将网易云音乐 / QQ 音乐保持在 ≤ 20 次/分、Spotify 保持在 ≤ 12 次/分并设置单次搜索上限，可防止大歌单同步触发 429 配额封禁。',
    ja: 'NetEase / QQ Music は 20 回/分以下、Spotify は 12 回/分以下＋1回の検索上限を設けることで、大規模プレイリストでの 429 クォータ制限を防ぎます。',
  },

  // AccountsPage
  'Connected Platform Accounts': { zh: '已连接平台账号', ja: '接続済みプラットフォームアカウント' },
  'Single admin user, unlimited multi-account connections across enabled platforms.': {
    zh: '单管理员模式，支持在已启用的平台上连接多个账号。',
    ja: 'シングル管理者で、有効化したプラットフォームの複数アカウントを無制限に接続できます。',
  },
  'Connect Account': { zh: '连接账号', ja: 'アカウント接続' },
  'Connect {name}': { zh: '连接 {name}', ja: '{name} を接続' },
  'Loading accounts...': { zh: '正在加载账号...', ja: 'アカウントを読み込み中...' },
  'No platform accounts connected yet. Enable Netease, QQ Music, or Spotify in Plugins, then click "Connect Account".': {
    zh: '尚未连接任何平台账号。请先在“插件”中启用网易云音乐、QQ 音乐或 Spotify，然后点击“连接账号”。',
    ja: 'アカウントがまだ接続されていません。「プラグイン」で NetEase・QQ Music・Spotify を有効化し、「アカウント接続」をクリックしてください。',
  },
  'Verified: {time}': { zh: '验证时间：{time}', ja: '確認日時：{time}' },
  Playlists: { zh: '歌单', ja: 'プレイリスト' },
  Verify: { zh: '验证', ja: '検証' },
  'Remove account': { zh: '移除账号', ja: 'アカウント削除' },
  'Remove this platform account from MSync?': {
    zh: '确定从 MSync 移除该平台账号吗？',
    ja: 'このプラットフォームアカウントを MSync から削除しますか？',
  },
  'Connect Music Account': { zh: '连接音乐账号', ja: '音楽アカウントを接続' },
  'Account Label (for multi-account clarity)': {
    zh: '账号备注名（便于区分多账号）',
    ja: 'アカウントラベル（複数アカウント識別用）',
  },
  'e.g. Personal Netease, QQ Music, Main Spotify': {
    zh: '例如：常用网易云、QQ 音乐、主力 Spotify',
    ja: '例：個人用 NetEase、QQ Music、メイン Spotify',
  },
  'QR Code': { zh: '扫码登录', ja: 'QR コード' },
  'Netease QR': { zh: '网易云扫码', ja: 'NetEase QR' },
  Cookie: { zh: 'Cookie', ja: 'Cookie' },
  'Netease plugin is disabled. Enable it in Plugins first.': {
    zh: '网易云插件未启用，请先在“插件”页面启用。',
    ja: 'NetEase プラグインが無効です。先に「プラグイン」で有効にしてください。',
  },
  'QQ Music plugin is disabled. Enable it in Plugins first.': {
    zh: 'QQ 音乐插件未启用，请先在“插件”页面启用。',
    ja: 'QQ Music プラグインが無効です。先に「プラグイン」で有効にしてください。',
  },
  'Generate Netease QR Code': { zh: '生成网易云登录二维码', ja: 'NetEase QR コードを生成' },
  'Generate QQ Music QR Code': { zh: '生成 QQ 音乐登录二维码', ja: 'QQ Music QR コードを生成' },
  'Regenerate QR Code': { zh: '重新生成二维码', ja: 'QR コードを再生成' },
  'Generating Netease QR code...': { zh: '正在生成网易云二维码...', ja: 'NetEase QR コードを生成中...' },
  'Generating QQ Music QR code...': { zh: '正在生成 QQ 音乐二维码...', ja: 'QQ Music QR コードを生成中...' },
  'Scan with the Netease Cloud Music mobile app...': {
    zh: '请使用网易云音乐手机 App 扫码登录...',
    ja: 'NetEase Cloud Music アプリでスキャンしてください...',
  },
  'Scan with QQ Music, WeChat, or QQ mobile app...': {
    zh: '请使用 QQ 音乐、微信或手机 QQ 扫码授权登录...',
    ja: 'QQ Music・WeChat・QQ アプリでスキャンしてログインしてください...',
  },
  'Waiting for scan...': { zh: '等待扫码...', ja: 'スキャン待機中...' },
  'Scanned! Confirm login on your phone...': {
    zh: '已扫码，请在手机上确认登录...',
    ja: 'スキャン完了！スマホでログインを確認してください...',
  },
  'QR code expired. Click Regenerate QR.': {
    zh: '二维码已过期，请点击重新生成。',
    ja: 'QR コードの期限が切れました。再生成してください。',
  },
  'Connected Netease account: {name}': {
    zh: '已连接网易云账号：{name}',
    ja: 'NetEase アカウントを接続しました：{name}',
  },
  'Connected QQ Music account: {name}': {
    zh: '已连接 QQ 音乐账号：{name}',
    ja: 'QQ Music アカウントを接続しました：{name}',
  },
  'QQ Music Cookie String (from y.qq.com)': {
    zh: 'QQ 音乐 Cookie 字符串（来自 y.qq.com）',
    ja: 'QQ Music Cookie 文字列（y.qq.com から取得）',
  },
  'Paste cookie from y.qq.com containing uin=... and qm_keyst=...': {
    zh: '粘贴来自 y.qq.com 的包含 uin=... 和 qm_keyst=... 的 Cookie',
    ja: 'y.qq.com の uin=... と qm_keyst=... を含む Cookie を貼り付け',
  },
  'MUSIC_U Value or Full Cookie String': {
    zh: 'MUSIC_U 值或完整 Cookie 字符串',
    ja: 'MUSIC_U 値または完全な Cookie 文字列',
  },
  'Paste MUSIC_U=... or the raw MUSIC_U token from music.163.com': {
    zh: '粘贴来自 music.163.com 的 MUSIC_U=... 或纯 MUSIC_U 令牌',
    ja: 'music.163.com の MUSIC_U=... または MUSIC_U トークンを貼り付け',
  },
  'Validate & Connect Cookie': { zh: '验证并连接 Cookie', ja: 'Cookie を検証して接続' },
  'Renew Cookie': { zh: '更新 Cookie', ja: 'Cookie を更新' },
  'Renew Cookie — {label}': { zh: '更新 Cookie — {label}', ja: 'Cookie を更新 — {label}' },
  'Validate & Renew Cookie': { zh: '验证并更新 Cookie', ja: 'Cookie を検証して更新' },
  'Renewed cookie for {label}': { zh: '已更新 {label} 的 Cookie', ja: '{label} の Cookie を更新しました' },
  'Paste a fresh cookie or re-scan QR code for {name} (ID {id}) to restore this connection without changing sync rules.': {
    zh: '请为 {name}（ID {id}）粘贴新的 Cookie 或重新扫码登录，即可恢复连接且不影响现有同步规则。',
    ja: '{name}（ID {id}）の新しい Cookie を貼り付けるか QR コードを再スキャンすると、同期ルールを変更せずに接続を復旧できます。',
  },
  'Spotify plugin is disabled. Enable it and configure Client ID/Secret in Plugins first.': {
    zh: 'Spotify 插件未启用，请先在“插件”中启用并配置 Client ID/Secret。',
    ja: 'Spotify プラグインが無効です。先に「プラグイン」で有効化し Client ID/Secret を設定してください。',
  },
  'Opens Spotify in a new tab to authorize library & playlist access while keeping this admin page open.': {
    zh: '将在新标签页打开 Spotify 授权音乐库与歌单访问权限，当前管理页面将保持打开。',
    ja: '新しいタブで Spotify 認証を開き、ライブラリとプレイリストへのアクセスを許可します。',
  },
  'Starting Spotify authorization...': { zh: '正在启动 Spotify 授权...', ja: 'Spotify 認証を開始中...' },
  'Waiting for Spotify authorization in the new tab...': {
    zh: '正在等待新标签页完成 Spotify 授权...',
    ja: '新しいタブでの Spotify 認証を待機中...',
  },
  'Browser blocked the new tab. Click the link below to open Spotify authorization.': {
    zh: '浏览器拦截了新标签页，请点击下方链接打开 Spotify 授权。',
    ja: 'ブラウザが新しいタブをブロックしました。下のリンクから Spotify 認証を開いてください。',
  },
  'Redirect URI sent to Spotify:': { zh: '发送给 Spotify 的回调地址：', ja: 'Spotify に送信したリダイレクト URI：' },
  'Open Spotify Authorization Tab': { zh: '打开 Spotify 授权标签页', ja: 'Spotify 認証タブを開く' },
  'Authorize with Spotify (New Tab)': { zh: '前往 Spotify 授权（新标签页）', ja: 'Spotify で認証（新しいタブ）' },
  'Spotify account connected successfully.': {
    zh: 'Spotify 账号连接成功。',
    ja: 'Spotify アカウントを接続しました。',
  },
  'Connected Spotify account: {name}': {
    zh: '已连接 Spotify 账号：{name}',
    ja: 'Spotify アカウントを接続しました：{name}',
  },
  '{label} — Playlists': { zh: '{label} — 歌单列表', ja: '{label} — プレイリスト' },
  'Loading playlists...': { zh: '正在加载歌单...', ja: 'プレイリストを読み込み中...' },
  'No playlists found.': { zh: '未找到歌单。', ja: 'プレイリストが見つかりません。' },
  Liked: { zh: '我喜欢的', ja: 'お気に入り' },
  '{count} tracks': { zh: '{count} 首', ja: '{count} 曲' },

  // SyncRulesPage
  'Sync Rules & Schedules': { zh: '同步规则与计划任务', ja: '同期ルールとスケジュール' },
  'Configure Manual, Timer (Cron), or Auto-Watch syncs. Every write is protected by a pre-sync snapshot and add-only default.': {
    zh: '配置手动、定时（Cron）或自动监听同步。每次写入均受同步前快照和默认仅追加策略保护。',
    ja: '手動・タイマー（Cron）・自動監視の同期を設定します。すべての書き込みは事前スナップショットと追加のみ（デフォルト）で保護されます。',
  },
  'New Sync Rule': { zh: '新建同步规则', ja: '新規同期ルール' },
  'Loading sync rules...': { zh: '正在加载同步规则...', ja: '同期ルールを読み込み中...' },
  'No sync rules configured yet. Connect your accounts and click "New Sync Rule".': {
    zh: '尚未配置同步规则。请先连接账号，然后点击“新建同步规则”。',
    ja: '同期ルールがまだありません。アカウント接続後、「新規同期ルール」をクリックしてください。',
  },
  'Add-Only Safe': { zh: '仅追加（安全）', ja: '追加のみ（安全）' },
  'Mirror (max {pct}% del)': { zh: '镜像（最多删 {pct}%）', ja: 'ミラー（最大 {pct}% 削除）' },
  'New Tracks Only': { zh: '仅同步新增', ja: '新規曲のみ' },
  'AI Match': { zh: 'AI 匹配', ja: 'AI マッチ' },
  'Last run: {time}': { zh: '上次运行：{time}', ja: '最終実行：{time}' },
  Active: { zh: '已激活', ja: '有効' },
  Paused: { zh: '已暂停', ja: '一時停止' },
  'Dry Run': { zh: '试运行', ja: 'ドライラン' },
  'Sync Now': { zh: '立即同步', ja: '今すぐ同期' },
  'Syncing...': { zh: '同步中...', ja: '同期中...' },
  'Delete rule': { zh: '删除规则', ja: 'ルールを削除' },
  'Configure rule': { zh: '配置规则', ja: 'ルールを設定' },
  'Delete this sync rule and its song grid rows?': {
    zh: '确定删除此同步规则及其歌曲列表记录吗？',
    ja: 'この同期ルールと曲一覧レコードを削除しますか？',
  },
  'Execution History': { zh: '执行历史', ja: '実行履歴' },
  Time: { zh: '时间', ja: '時刻' },
  Logs: { zh: '日志', ja: 'ログ' },
  View: { zh: '查看', ja: '表示' },
  'Create Sync Rule': { zh: '创建同步规则', ja: '同期ルールを作成' },
  'Configure Sync Rule': { zh: '配置同步规则', ja: '同期ルールを設定' },
  'Rule Name': { zh: '规则名称', ja: 'ルール名' },
  'e.g. Netease Liked -> Spotify Liked': {
    zh: '例如：网易云红心 → Spotify Liked',
    ja: '例：NetEase お気に入り → Spotify Liked',
  },
  'Please provide a rule name and select both source & destination playlists': {
    zh: '请填写规则名称并选择源歌单和目标歌单',
    ja: 'ルール名とソース・宛先プレイリストの両方を指定してください',
  },
  Source: { zh: '源列表 (A)', ja: 'ソース (A)' },
  Destination: { zh: '目标列表 (B)', ja: '宛先 (B)' },
  '1. Sync direction (one-way or multi-way)': {
    zh: '1. 同步方向（单向或双向/多向）',
    ja: '1. 同期方向（片方向または双方向）',
  },
  'One-way (Source → Destination only)': {
    zh: '单向同步（仅 源 → 目标）',
    ja: '片方向（ソース → 宛先のみ）',
  },
  'Two-way / Multi-way (Tracks added to either list sync to the other)': {
    zh: '双向 / 多向同步（任一列表新增歌曲时自动同步到另一方）',
    ja: '双方向（どちらかに追加された曲をもう一方へ同期）',
  },
  '2. Sync existing tracks in the playlist?': {
    zh: '2. 是否同步歌单中已有的歌曲？',
    ja: '2. プレイリスト内の既存曲を同期しますか？',
  },
  'Yes, sync existing tracks now': {
    zh: '是，立即同步现有歌曲',
    ja: 'はい、既存の曲も今すぐ同期する',
  },
  'No, only sync newly added tracks going forward': {
    zh: '否，仅同步此后新添加的歌曲',
    ja: 'いいえ、今後新しく追加された曲のみ同期する',
  },
  '3. Allow removing tracks from the destination playlist?': {
    zh: '3. 是否允许从目标歌单中移除歌曲？',
    ja: '3. 宛先プレイリストからの曲削除を許可しますか？',
  },
  'Disabled in Two-way mode (add-only to protect both playlists)': {
    zh: '双向模式下已禁用（仅追加以保护双方歌单）',
    ja: '双方向モードでは無効（両方のプレイリスト保護のため追加のみ）',
  },
  'Yes, remove destination tracks missing from source (One-Way Mirror)': {
    zh: '是，移除源歌单中已不存在的目标歌曲（单向镜像）',
    ja: 'はい、ソースにない曲を宛先から削除する（片方向ミラー）',
  },
  'Max Delete Ratio Guard:': { zh: '最大删除比例保护：', ja: '最大削除率ガード：' },
  '4. Sync interval / schedule': { zh: '4. 同步周期 / 计划', ja: '4. 同期頻度 / スケジュール' },
  'Manual only': { zh: '仅手动触发', ja: '手動のみ' },
  'Timer (Cron schedule)': { zh: '定时任务（Cron 表达式）', ja: 'タイマー（Cron スケジュール）' },
  'Auto-check interval (fingerprint watch)': {
    zh: '自动轮询检查（轻量指纹监听）',
    ja: '自動チェック間隔（フィンガープリント監視）',
  },
  'Check every (minutes):': { zh: '检查间隔（分钟）：', ja: 'チェック間隔（分）：' },
  '5. Notification settings': { zh: '5. 通知设置', ja: '5. 通知設定' },
  'Matching / sync finished': { zh: '匹配 / 同步完成时', ja: 'マッチング / 同期完了時' },
  'Tracks unable to sync (with AI suggestions)': {
    zh: '无法同步的歌曲列表（含 AI 建议）',
    ja: '同期できない曲一覧（AI 提案付き）',
  },
  'Sync errors / failures': { zh: '同步出错 / 失败时', ja: '同期エラー / 失敗時' },
  '6. Matching attributes (plus track duration)': {
    zh: '6. 匹配依据属性（含曲目时长）',
    ja: '6. マッチング属性（曲長を含む）',
  },
  'Song Title': { zh: '歌曲名', ja: '曲名' },
  Artist: { zh: '歌手', ja: 'アーティスト' },
  Album: { zh: '专辑', ja: 'アルバム' },
  'Release Date (if available)': { zh: '发行日期（若可用）', ja: 'リリース日（利用可能な場合）' },
  '7. AI-assisted matching': { zh: '7. AI 辅助匹配', ja: '7. AI 支援マッチング' },
  'Use cloud LLM to match or suggest decisions for uncertain/unmatched tracks': {
    zh: '使用云端大语言模型对不确定/未匹配歌曲进行匹配或提供建议',
    ja: 'クラウド LLM で要確認・未一致の曲をマッチングまたは判定提案する',
  },
  'Cloud AI endpoint is not configured yet — set it under Notifications → Cloud AI Matcher before running.': {
    zh: '尚未配置云端 AI 接口 — 请在“通知设置 → 云端 AI 匹配器”中填写后再运行。',
    ja: 'クラウド AI エンドポイントが未設定です。実行前に「通知設定 → クラウド AI マッチャー」で設定してください。',
  },
  'Save Rule': { zh: '保存规则', ja: 'ルールを保存' },
  'Save Changes': { zh: '保存修改', ja: '変更を保存' },
  'Sync Run Report': { zh: '同步运行报告', ja: '同期実行レポート' },
  '{count} track(s) could not sync automatically.': {
    zh: '有 {count} 首歌曲未能自动同步。',
    ja: '{count} 曲が自動同期できませんでした。',
  },
  'Review Now': { zh: '立即处理', ja: '今すぐ確認' },
  'No log lines recorded.': { zh: '暂无日志输出。', ja: 'ログはありません。' },

  // SongGridPage
  'Song Status Grid': { zh: '歌曲同步状态列表', ja: '曲同期ステータス一覧' },
  'Virtualized song ledger. Uncertain matches are held back automatically — click any row to inspect scores or approve.': {
    zh: '虚拟滚动歌曲台账。存疑匹配会自动暂留 — 点击任意行可查看评分或手动确认。',
    ja: '仮想化ソング台帳。不確実な一致は自動で保留されます。行をクリックしてスコア確認や承認を行えます。',
  },
  All: { zh: '全部', ja: 'すべて' },
  'Needs Review': { zh: '待处理', ja: '要確認リスト' },
  Synced: { zh: '已同步', ja: '同期済み' },
  Unmatched: { zh: '未匹配', ja: '未一致' },
  Pending: { zh: '待同步', ja: '保留中' },
  Failed: { zh: '失败', ja: '失敗' },
  Skipped: { zh: '已跳过', ja: 'スキップ' },
  'Filter by song title, artist, or album...': {
    zh: '按歌名、歌手或专辑筛选...',
    ja: '曲名、アーティスト、アルバムで絞り込み...',
  },
  'All Sync Rules': { zh: '全部同步规则', ja: 'すべての同期ルール' },
  'All Platforms': { zh: '全部平台', ja: 'すべてのプラットフォーム' },
  'Netease Cloud Music': { zh: '网易云音乐', ja: 'NetEase Cloud Music' },
  'Loading song grid...': { zh: '正在加载歌曲列表...', ja: '曲一覧を読み込み中...' },
  'No songs match the current filters. Run a Sync Rule to populate the grid.': {
    zh: '没有符合当前筛选条件的歌曲。请先运行同步规则。',
    ja: '条件に一致する曲がありません。同期ルールを実行してください。',
  },
  'Source Track': { zh: '源歌曲', ja: 'ソース曲' },
  Route: { zh: '同步方向', ja: 'ルート' },
  Duration: { zh: '时长', ja: '長さ' },
  'Matched Destination': { zh: '目标匹配曲目', ja: '一致した宛先曲' },
  Score: { zh: '匹配度', ja: 'スコア' },
  'AI / Quick Decision': { zh: 'AI 建议 / 快捷操作', ja: 'AI 提案 / クイック判定' },
  'No target matched': { zh: '暂无匹配目标', ja: '一致なし' },
  'AI: Skip': { zh: 'AI 建议：跳过', ja: 'AI 提案：スキップ' },
  'AI: Match → {title}': { zh: 'AI 建议：匹配 → {title}', ja: 'AI 提案：一致 → {title}' },
  review: { zh: '待确认', ja: '要確認' },
  Match: { zh: '匹配', ja: '一致' },
  Skip: { zh: '跳过', ja: 'スキップ' },
  'AI Suggestion:': { zh: 'AI 建议：', ja: 'AI 提案：' },
  'Match → {title}': { zh: '匹配 → {title}', ja: '一致 → {title}' },
  'Re-search Candidates': { zh: '重新搜索候选', ja: '候補を再検索' },
  'Skip Track': { zh: '跳过此曲', ja: 'この曲をスキップ' },
  'Candidate Matches ({count})': { zh: '候选匹配 ({count})', ja: '一致候補 ({count})' },
  'No destination candidates cached for this track yet.': {
    zh: '暂无缓存的目标平台候选曲目。',
    ja: 'この曲の宛先候補はまだありません。',
  },
  'AI Suggested': { zh: 'AI 推荐', ja: 'AI 推奨' },
  'Title: {pct}%': { zh: '歌名：{pct}%', ja: '曲名：{pct}%' },
  'Artist: {pct}%': { zh: '歌手：{pct}%', ja: '歌手：{pct}%' },
  'Album: {pct}%': { zh: '专辑：{pct}%', ja: 'アルバム：{pct}%' },
  'Diff: {sec}s': { zh: '时差：{sec}s', ja: '差：{sec}s' },
  'Version mismatch detected (e.g. Live / Remix / Instrumental)': {
    zh: '检测到版本不一致（如 Live / Remix / 伴奏）',
    ja: 'バージョン不一致を検出（Live / Remix / Instrumental など）',
  },
  'Approve & Sync (with Pre-Snapshot)': {
    zh: '确认并同步（自动创建事前快照）',
    ja: '承認して同期（事前スナップショット付き）',
  },
  'Queue: {count} pending': { zh: '队列中：{count} 项待处理', ja: 'キュー：{count} 件処理待ち' },
  'Queued...': { zh: '排队中...', ja: '待機中...' },
  'Processing...': { zh: '处理中...', ja: '処理中...' },

  // SnapshotsPage
  'Pre-Amendment Data Snapshots': { zh: '修改前安全数据快照', ja: '変更前データスナップショット' },
  'Every mutation creates a verified SHA-256 snapshot beforehand. Inspect, export, or restore any point-in-time library state.': {
    zh: '每次修改歌单前都会生成经 SHA-256 校验的快照，可随时查看、导出或恢复历史状态。',
    ja: '変更前に必ず SHA-256 検証済みスナップショットを作成します。任意時点のライブラリを確認・出力・復元できます。',
  },
  'Loading snapshots...': { zh: '正在加载快照...', ja: 'スナップショットを読み込み中...' },
  'No snapshots recorded yet. A snapshot is created automatically whenever a sync modifies a playlist or Liked Songs.': {
    zh: '暂无快照记录。当同步任务准备修改歌单或红心列表时会自动生成快照。',
    ja: 'スナップショットはまだありません。同期がプレイリスト等を変更する際に自動作成されます。',
  },
  'Captured At': { zh: '创建时间', ja: '作成日時' },
  Platform: { zh: '平台', ja: 'プラットフォーム' },
  Target: { zh: '目标列表', ja: '対象' },
  Reason: { zh: '原因', ja: '理由' },
  Tracks: { zh: '曲目数', ja: '曲数' },
  Checksum: { zh: '校验和', ja: 'チェックサム' },
  Actions: { zh: '操作', ja: '操作' },
  Inspect: { zh: '查看', ja: '確認' },
  Restore: { zh: '恢复', ja: '復元' },
  'Restoring...': { zh: '恢复中...', ja: '復元中...' },
  'Restore "{name}" ({count} tracks) to this snapshot? MSync will automatically save a pre-restore snapshot first.': {
    zh: '确定将“{name}”（{count} 首曲目）恢复到此快照吗？MSync 会先自动保存恢复前快照。',
    ja: '「{name}」（{count} 曲）をこのスナップショットに復元しますか？復元前に現在の状態も自動保存されます。',
  },
  'Restored "{name}" (+{added} added, -{removed} removed). Safety pre-restore snapshot: {id}': {
    zh: '已恢复“{name}”（+{added} 新增，-{removed} 移除）。恢复前安全快照：{id}',
    ja: '「{name}」を復元しました（+{added} 追加、-{removed} 削除）。復元前スナップショット：{id}',
  },
  'Snapshot: {name}': { zh: '快照：{name}', ja: 'スナップショット：{name}' },
  '{count} tracks · SHA-256 {hash}': {
    zh: '{count} 首曲目 · SHA-256 {hash}',
    ja: '{count} 曲 · SHA-256 {hash}',
  },

  // NotificationsPage
  'Notifications & Admin Security': { zh: '通知、AI 与安全设置', ja: '通知・AI・管理者セキュリティ' },
  'Push sync results, uncertain-match alerts, and rate-limit warnings to Telegram.': {
    zh: '将同步结果、待确认匹配提醒和限流警告推送至 Telegram。',
    ja: '同期結果、要確認通知、レート制限警告を Telegram に送信します。',
  },
  'Telegram Bot Channel': { zh: 'Telegram 机器人通知通道', ja: 'Telegram Bot 通知チャンネル' },
  'Bot Token': { zh: 'Bot Token', ja: 'Bot Token' },
  'Leave blank to keep saved token': { zh: '留空以保留已保存 Token', ja: '保存済みを維持する場合は空欄' },
  'Chat ID': { zh: 'Chat ID', ja: 'Chat ID' },
  'Notify on events:': { zh: '触发通知的事件：', ja: '通知するイベント：' },
  'Sync Run Completed': { zh: '同步任务完成', ja: '同期実行完了' },
  'Uncertain Matches Need Review': { zh: '存在待确认匹配曲目', ja: '要確認の一致がある' },
  'Sync Run Failed': { zh: '同步任务失败', ja: '同期実行失敗' },
  'Platform Auth Expired': { zh: '平台账号授权过期', ja: 'プラットフォーム認証切れ' },
  'API Rate Limit Cooldown Triggered': { zh: '触发 API 限流冷却', ja: 'API レート制限クールダウン発生' },
  'Send Test Message': { zh: '发送测试消息', ja: 'テストメッセージを送信' },
  'Save Telegram Settings': { zh: '保存 Telegram 设置', ja: 'Telegram 設定を保存' },
  'Telegram notification settings saved.': {
    zh: 'Telegram 通知设置已保存。',
    ja: 'Telegram 通知設定を保存しました。',
  },
  'Test message sent to Telegram successfully!': {
    zh: '测试消息已成功发送至 Telegram！',
    ja: 'テストメッセージを Telegram に送信しました！',
  },
  'Cloud AI Matcher (OpenAI-Compatible)': {
    zh: '云端 AI 匹配器（兼容 OpenAI 接口）',
    ja: 'クラウド AI マッチャー（OpenAI 互換）',
  },
  'Used only on sync rules with AI matching enabled': {
    zh: '仅在启用了 AI 匹配的同步规则中使用',
    ja: 'AI マッチングを有効にした同期ルールでのみ使用されます',
  },
  'Base URL': { zh: 'Base URL', ja: 'ベース URL' },
  Model: { zh: '模型 (Model)', ja: 'モデル' },
  'API Key': { zh: 'API Key', ja: 'API キー' },
  'Leave blank to keep saved key': { zh: '留空以保留已保存密钥', ja: '保存済みのキーを維持する場合は空欄' },
  'Test AI Connection': { zh: '测试 AI 连接', ja: 'AI 接続テスト' },
  'Save AI Settings': { zh: '保存 AI 设置', ja: 'AI 設定を保存' },
  'Cloud AI matcher settings saved.': {
    zh: '云端 AI 匹配器设置已保存。',
    ja: 'クラウド AI マッチャー設定を保存しました。',
  },
  'Cloud AI endpoint responded successfully!': {
    zh: '云端 AI 接口测试响应成功！',
    ja: 'クラウド AI エンドポイントの応答を確認しました！',
  },
  'Admin Password': { zh: '管理员密码', ja: '管理者パスワード' },
  'Current Password': { zh: '当前密码', ja: '現在のパスワード' },
  'New Password (min 6 chars)': { zh: '新密码（至少 6 位）', ja: '新しいパスワード（6文字以上）' },
  'Update Password': { zh: '更新密码', ja: 'パスワードを更新' },
  'Admin password updated.': { zh: '管理员密码已更新。', ja: '管理者パスワードを更新しました。' },
};

function detectInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'en';
  const saved = window.localStorage.getItem(STORAGE_KEY);
  if (saved === 'en' || saved === 'zh' || saved === 'ja') return saved;
  const nav = (window.navigator.language || '').toLowerCase();
  if (nav.startsWith('zh')) return 'zh';
  if (nav.startsWith('ja')) return 'ja';
  return 'en';
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (text: string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en',
  setLocale: () => {},
  t: (text, vars) => interpolate(text, vars),
});

function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : locale;
    window.localStorage.setItem(STORAGE_KEY, locale);
  }, [locale]);

  const t = (text: string, vars?: Record<string, string | number>): string => {
    const template = locale === 'en' ? text : (TRANSLATIONS[text]?.[locale] ?? text);
    return interpolate(template, vars);
  };

  return (
    <I18nContext.Provider value={{ locale, setLocale: setLocaleState, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

const LOCALE_OPTIONS: Array<{ id: Locale; label: string }> = [
  { id: 'en', label: 'EN' },
  { id: 'zh', label: '中文' },
  { id: 'ja', label: '日本語' },
];

export function LanguageSwitcher() {
  const { locale, setLocale } = useI18n();
  return (
    <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
      {LOCALE_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => setLocale(opt.id)}
          className={`px-2 py-1 rounded-md font-medium transition cursor-pointer ${
            locale === opt.id
              ? 'bg-emerald-500/20 text-emerald-300'
              : 'text-zinc-400 hover:text-zinc-200'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
