# MSync — Server-Hosted Multi-Platform Music Sync

MSync is a self-hosted server application for syncing Liked Songs and Playlists across **Netease Cloud Music**, **QQ Music**, and **Spotify** (with **YouTube Music** plugin slot ready for future releases).

## Key Features

- **Plugin Architecture (Dormant by Default)**: Platforms work as isolated plugins and stay disabled until you explicitly click **Enable** in the Admin Panel.
- **Single Admin, Multi-Account**: One admin login protects the server while supporting multiple accounts per platform.
- **Manual, Timer (Cron), and Auto-Watch Sync**: Run syncs on demand, on a cron schedule, or via lightweight playlist-fingerprint polling.
- **Strict Song Matching**: Scores Title, Artist, Album, Duration (`<=5s` tolerance), ISRC, and version tags (`Live`, `Remix`, `Acoustic`, `Instrumental`, etc.). Any uncertain match is automatically held back and flagged in the **Song Grid** for manual review.
- **Mandatory Pre-Mutation Snapshots**: Every playlist/liked-library write takes a SHA-256 verified snapshot first. Inspect, export JSON, or one-click restore any snapshot.
- **Safe API Pacing**: Per-plugin token bucket, concurrency cap, minimum inter-request delay, random jitter, and automatic HTTP 429 / risk-control cooldowns.
- **Telegram Notifications**: Push sync summaries, uncertain-match alerts, failures, and rate-limit events to Telegram.

## Quick Start (Local Development)

Prerequisites: **Node.js >= 24** (`node:sqlite` built-in).

```bash
npm install
npm run build
npm start
```

Open `http://localhost:3000`, create your single admin account, then enable **Netease Cloud Music** and/or **Spotify** in **Plugins**.

For hot-reload development (`:5173` frontend + `:3000` API):

```bash
npm run dev
```

## Docker Deployment

```bash
docker compose up -d --build
```

Data (SQLite database, snapshots, and auto-generated `.master.key`) is persisted in `./data`.

## Platform Setup Notes

### Spotify
1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Add the Redirect URI shown in **Plugins → Spotify → Configure** (default: `http://<your-host>:3000/api/plugins/spotify/oauth/callback`).
3. Enter your **Client ID** and **Client Secret**, save, and enable the Spotify plugin.
4. Go to **Accounts → Connect Account → Spotify** to authorize one or more Spotify accounts.

### Netease Cloud Music
1. Enable the **Netease Cloud Music** plugin in **Plugins**.
2. Use the built-in self-contained client (default) or optionally configure an external `NeteaseCloudMusicApi` URL in **Plugins → Netease → Configure**.
3. Go to **Accounts → Connect Account** and sign in with **Netease QR** (scan with the mobile app) or paste your `MUSIC_U` cookie.

### QQ Music
1. Enable the **QQ Music** plugin in **Plugins**.
2. Use the built-in self-contained client (default) or optionally configure an external `QQMusicApi` URL in **Plugins → QQ Music → Configure**.
3. Go to **Accounts → Connect QQ Music** and sign in with **QR Code** (scan with **QQ Music App, WeChat, or QQ**) or paste your `y.qq.com` cookie (`uin=...; qm_keyst=...`).

### Telegram Notifications
1. Create a bot via `@BotFather` to get a Bot Token and obtain your Chat ID.
2. Open **Notifications**, enter both values, enable the channel, and click **Send Test Message**.
