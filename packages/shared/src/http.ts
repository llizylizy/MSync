export interface FetchWithRetryOptions {
  retries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

export class RateLimitError extends Error {
  readonly code = 'RATE_LIMITED';
  readonly retryAfterMs: number;
  readonly resumeAt: string;
  readonly pluginId?: string;

  constructor(message: string, retryAfterMs: number, pluginId?: string) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = Math.max(0, retryAfterMs);
    this.resumeAt = new Date(Date.now() + this.retryAfterMs).toISOString();
    this.pluginId = pluginId;
  }
}

export function findRateLimitError(err: unknown): RateLimitError | null {
  const seen = new Set<unknown>();
  let cur: unknown = err;

  for (let depth = 0; cur !== undefined && cur !== null && depth < 5; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);

    if (cur instanceof RateLimitError) {
      return cur;
    }
    if (cur instanceof Error && (cur as { code?: unknown }).code === 'RATE_LIMITED') {
      return cur as RateLimitError;
    }
    cur = typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined;
  }

  return null;
}

export function formatErrorDetails(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;

  for (let depth = 0; cur !== undefined && cur !== null && depth < 5; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);

    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      const prefix = typeof code === 'string' && code ? `${code}: ` : '';
      const msg = cur.message || cur.name;
      parts.push(depth === 0 ? `${prefix}${msg}` : `[${prefix}${msg}]`);
      cur = (cur as { cause?: unknown }).cause;
    } else if (typeof cur === 'object') {
      const rec = cur as { code?: unknown; message?: unknown; cause?: unknown };
      const code = typeof rec.code === 'string' && rec.code ? `${rec.code}: ` : '';
      const msg = typeof rec.message === 'string' ? rec.message : JSON.stringify(cur);
      parts.push(depth === 0 ? `${code}${msg}` : `[${code}${msg}]`);
      cur = rec.cause;
    } else {
      parts.push(depth === 0 ? String(cur) : `[${String(cur)}]`);
      break;
    }
  }

  return parts.join(' ') || 'Unknown error';
}

export function safeUrlLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split('?')[0] ?? url;
  }
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: FetchWithRetryOptions = {}
): Promise<Response> {
  const retries = opts.retries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
      return await fetch(url, { ...init, signal });
    } catch (err) {
      lastErr = err;
      if (init.signal?.aborted || attempt >= retries) break;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
  }

  const method = (init.method ?? 'GET').toUpperCase();
  throw new Error(
    `Network request failed (${method} ${safeUrlLabel(url)}): ${formatErrorDetails(lastErr)}`,
    { cause: lastErr }
  );
}
