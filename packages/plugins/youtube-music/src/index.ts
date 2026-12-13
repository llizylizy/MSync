import type {
  AccountProfile,
  MusicPlatformPlugin,
  Playlist,
  PluginAccountContext,
  PluginManifest,
  PluginRuntimeContext,
  Track,
} from '@msync/shared';

export class YouTubeMusicPlugin implements MusicPlatformPlugin {
  readonly manifest: PluginManifest = {
    id: 'youtube-music',
    name: 'YouTube Music',
    version: '0.1.0',
    description: 'YouTube Music integration (Coming Soon — disabled in initial release).',
    ready: false,
    authMethods: ['oauth', 'cookie'],
    defaultRateLimit: {
      requestsPerMinute: 20,
      maxConcurrency: 1,
      minDelayMs: 1000,
      jitterMs: 300,
    },
    configSchema: [],
  };

  async init(_ctx: PluginRuntimeContext): Promise<void> {}
  async dispose(): Promise<void> {}

  private notReady(): never {
    throw new Error('YouTube Music plugin is not yet implemented');
  }

  async verifyAccount(_acct: PluginAccountContext): Promise<AccountProfile> { this.notReady(); }
  async listPlaylists(_acct: PluginAccountContext): Promise<Playlist[]> { this.notReady(); }
  async getPlaylistFingerprint(): Promise<string> { this.notReady(); }
  async getPlaylistTracks(): Promise<Track[]> { this.notReady(); }
  async searchTracks(): Promise<Track[]> { this.notReady(); }
  async addTracks(): Promise<void> { this.notReady(); }
  async removeTracks(): Promise<void> { this.notReady(); }
  async createPlaylist(): Promise<Playlist> { this.notReady(); }
}

export function createYouTubeMusicPlugin(): MusicPlatformPlugin {
  return new YouTubeMusicPlugin();
}
