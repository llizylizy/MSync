import { RateLimitError, type PlatformId, type RateLimitConfig, type RateLimiterStats } from '@msync/shared';

export const MAX_WAIT_COOLDOWN_MS = 60_000;

interface QueuedTask<T> {
  accountId: string | null;
  fn: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RateLimiter {
  readonly pluginId: PlatformId;
  private config: RateLimitConfig;
  private tokens: number;
  private lastRefillMs: number;
  private lastDispatchMs = 0;
  private activeCount = 0;
  private pausedUntilMs = 0;
  private totalRequests = 0;
  private rateLimitedCount = 0;
  private queue: QueuedTask<unknown>[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private onRateLimitCallback?: (retryAfterMs: number, reason?: string) => void;

  constructor(
    pluginId: PlatformId,
    config: RateLimitConfig,
    onRateLimit?: (retryAfterMs: number, reason?: string) => void,
    initialPausedUntilMs = 0
  ) {
    this.pluginId = pluginId;
    this.config = { ...config };
    this.tokens = Math.max(1, config.requestsPerMinute);
    this.lastRefillMs = Date.now();
    this.onRateLimitCallback = onRateLimit;
    if (initialPausedUntilMs > Date.now()) {
      this.pausedUntilMs = initialPausedUntilMs;
    }
  }

  updateConfig(config: RateLimitConfig): void {
    this.config = { ...config };
    this.tokens = Math.min(this.tokens, Math.max(1, config.requestsPerMinute));
    this.schedulePump(0);
  }

  getConfig(): RateLimitConfig {
    return { ...this.config };
  }

  getPausedUntilMs(): number {
    return this.pausedUntilMs > Date.now() ? this.pausedUntilMs : 0;
  }

  clearPause(): void {
    this.pausedUntilMs = 0;
    this.tokens = Math.max(1, this.config.requestsPerMinute);
    this.schedulePump(0);
  }

  private makeRateLimitError(remainingMs: number): RateLimitError {
    const secs = Math.max(1, Math.ceil(remainingMs / 1000));
    const resumeAt = new Date(Date.now() + remainingMs).toISOString();
    return new RateLimitError(
      `${this.pluginId} rate limited (retry after ${secs}s, resumes at ${resumeAt})`,
      remainingMs,
      this.pluginId
    );
  }

  private rejectQueuedForLongPause(remainingMs: number): void {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    const err = this.makeRateLimitError(remainingMs);
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      task.reject(err);
    }
  }

  reportRateLimit(retryAfterMs = 15000, reason?: string): void {
    const safeCooldown = Math.max(2000, retryAfterMs);
    this.rateLimitedCount += 1;
    const until = Date.now() + safeCooldown;
    if (until > this.pausedUntilMs) {
      this.pausedUntilMs = until;
    }
    this.tokens = 0;
    this.onRateLimitCallback?.(safeCooldown, reason);
    const remainingMs = this.pausedUntilMs - Date.now();
    if (remainingMs > MAX_WAIT_COOLDOWN_MS) {
      this.rejectQueuedForLongPause(remainingMs);
      return;
    }
    this.schedulePump(safeCooldown);
  }

  getStats(): RateLimiterStats {
    this.refillTokens();
    return {
      pluginId: this.pluginId,
      requestsPerMinute: this.config.requestsPerMinute,
      maxConcurrency: this.config.maxConcurrency,
      minDelayMs: this.config.minDelayMs,
      jitterMs: this.config.jitterMs,
      queueDepth: this.queue.length,
      activeRequests: this.activeCount,
      availableTokens: Math.floor(this.tokens),
      totalRequests: this.totalRequests,
      rateLimitedCount: this.rateLimitedCount,
      pausedUntil: this.pausedUntilMs > Date.now() ? new Date(this.pausedUntilMs).toISOString() : null,
    };
  }

  execute<T>(accountId: string | null, fn: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error(`RateLimiter for ${this.pluginId} is disposed`));
    }
    const remainingPauseMs = this.pausedUntilMs - Date.now();
    if (remainingPauseMs > MAX_WAIT_COOLDOWN_MS) {
      return Promise.reject(this.makeRateLimitError(remainingPauseMs));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        accountId,
        fn: fn as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.schedulePump(0);
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      task.reject(new Error(`Plugin ${this.pluginId} disabled`));
    }
  }

  private refillTokens(): void {
    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    const ratePerMs = Math.max(1, this.config.requestsPerMinute) / 60000;
    this.tokens = Math.min(
      Math.max(1, this.config.requestsPerMinute),
      this.tokens + elapsedMs * ratePerMs
    );
    this.lastRefillMs = now;
  }

  private schedulePump(delayMs: number): void {
    if (this.disposed) return;
    if (this.pumpTimer) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      void this.pump();
    }, Math.max(0, delayMs));
  }

  private async pump(): Promise<void> {
    if (this.disposed) return;

    while (this.queue.length > 0) {
      if (this.activeCount >= Math.max(1, this.config.maxConcurrency)) {
        return;
      }

      const now = Date.now();
      if (now < this.pausedUntilMs) {
        const remainingMs = this.pausedUntilMs - now;
        if (remainingMs > MAX_WAIT_COOLDOWN_MS) {
          this.rejectQueuedForLongPause(remainingMs);
          return;
        }
        this.schedulePump(remainingMs);
        return;
      }

      this.refillTokens();
      if (this.tokens < 1) {
        const ratePerMs = Math.max(1, this.config.requestsPerMinute) / 60000;
        const waitForToken = Math.ceil((1 - this.tokens) / ratePerMs);
        this.schedulePump(Math.max(25, waitForToken));
        return;
      }

      const jitter = this.config.jitterMs > 0 ? Math.floor(Math.random() * this.config.jitterMs) : 0;
      const minGap = this.config.minDelayMs + jitter;
      const sinceLast = now - this.lastDispatchMs;
      if (this.lastDispatchMs > 0 && sinceLast < minGap) {
        this.schedulePump(minGap - sinceLast);
        return;
      }

      const task = this.queue.shift();
      if (!task) return;

      this.tokens -= 1;
      this.lastDispatchMs = Date.now();
      this.activeCount += 1;
      this.totalRequests += 1;

      void this.runTask(task);
    }
  }

  private async runTask(task: QueuedTask<unknown>): Promise<void> {
    try {
      const result = await task.fn();
      task.resolve(result);
    } catch (err) {
      task.reject(err);
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.queue.length > 0) {
        const nextDelay = this.config.minDelayMs > 0 ? this.config.minDelayMs : 0;
        if (nextDelay > 0) {
          await sleep(0);
        }
        this.schedulePump(0);
      }
    }
  }
}
