export interface QQCreds {
  uin: string;
  musickey: string;
  euin?: string;
  loginType: number;
  cookie: string;
  refreshKey?: string;
  refreshToken?: string;
  openid?: string;
}

export interface PtuiCBResult {
  code: string;
  subCode: string;
  redirectUrl: string;
  extra: string;
  message: string;
  nickname: string;
}

/**
 * Computes ptqrtoken from qrsig using Tencent's hash33 algorithm.
 */
export function hash33(qrsig: string): number {
  let e = 0;
  for (let i = 0; i < qrsig.length; i++) {
    e += (e << 5) + qrsig.charCodeAt(i);
  }
  return e & 0x7fffffff;
}

/**
 * Computes Tencent g_tk CSRF token from qm_keyst / musickey / p_skey.
 */
export function calcGtk(key: string): number {
  let hash = 5381;
  for (let i = 0; i < key.length; i++) {
    hash += (hash << 5) + key.charCodeAt(i);
  }
  return hash & 0x7fffffff;
}

/**
 * Parses Tencent ptlogin2 callback body:
 * ptuiCB('0','0','https://...','0','登录成功！', 'Nick')
 */
export function parsePtuiCB(body: string): PtuiCBResult {
  const start = body.indexOf('ptuiCB(');
  if (start === -1) {
    throw new Error(`Unexpected ptlogin response: ${body.slice(0, 120)}`);
  }
  const slice = body.slice(start + 7);
  const args: string[] = [];
  let inQuote = false;
  let escaped = false;
  let current = '';

  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i]!;
    if (inQuote) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === "'") {
        inQuote = false;
        args.push(current);
        current = '';
      } else {
        current += ch;
      }
    } else {
      if (ch === "'") {
        inQuote = true;
      } else if (ch === ')') {
        break;
      }
    }
  }

  return {
    code: args[0] ?? '',
    subCode: args[1] ?? '',
    redirectUrl: args[2] ?? '',
    extra: args[3] ?? '',
    message: args[4] ?? '',
    nickname: args[5] ?? '',
  };
}

export function extractCookieMap(res: Response): Record<string, string> {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const rawCookies =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(res.headers)
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];

  const jar: Record<string, string> = {};
  for (const entry of rawCookies) {
    const kv = entry.split(';')[0]?.trim();
    if (!kv) continue;
    const eq = kv.indexOf('=');
    if (eq <= 0) continue;
    const key = kv.slice(0, eq).trim();
    const val = kv.slice(eq + 1).trim();
    if (key) {
      jar[key] = val;
    }
  }
  return jar;
}

export function parseQQCookie(raw: string): QQCreds {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('QQ Music cookie cannot be empty');
  }

  const kv = new Map<string, string>();
  for (const part of trimmed.split(';')) {
    const seg = part.trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim();
    const v = seg.slice(eq + 1).trim();
    if (k && v) {
      kv.set(k, v);
    }
  }

  const musickey = kv.get('qm_keyst') ?? kv.get('qqmusic_key') ?? kv.get('musickey') ?? '';
  const wxuin = kv.get('wxuin') ?? '';
  const euin = kv.get('euin') ?? '';
  let rawUin =
    kv.get('uin') ??
    kv.get('qqmusic_uin') ??
    kv.get('p_uin') ??
    kv.get('musicid') ??
    kv.get('o_cookie') ??
    wxuin ??
    '';

  const qqMatch = /^o0*(\d+)$/i.exec(rawUin);
  if (qqMatch && qqMatch[1]) {
    rawUin = qqMatch[1];
  }

  if (!musickey) {
    throw new Error('QQ Music cookie must include qm_keyst, qqmusic_key, or musickey');
  }
  if (!rawUin && !euin) {
    throw new Error('QQ Music cookie must include uin, wxuin, musicid, or euin');
  }

  const isWeChat =
    Boolean(wxuin) ||
    kv.get('tmeLoginType') === '1' ||
    kv.get('login_type') === '2' ||
    musickey.startsWith('W_X_') ||
    (/^\d{16,}$/.test(rawUin) && BigInt(rawUin) >= 1152921504606846976n);

  const loginType = isWeChat ? 1 : 2;
  const uin = rawUin || euin;

  const normalized = new Map<string, string>(kv);
  if (rawUin && /^\d+$/.test(rawUin)) {
    if (isWeChat && !normalized.has('wxuin')) {
      normalized.set('wxuin', rawUin);
    }
    if (!normalized.has('uin')) {
      normalized.set('uin', rawUin);
    }
  }
  if (isWeChat && !normalized.has('login_type')) {
    normalized.set('login_type', '2');
  }
  normalized.set('qm_keyst', musickey);
  normalized.set('qqmusic_key', musickey);
  normalized.set('tmeLoginType', String(loginType));

  const cookieParts = Array.from(normalized.entries()).map(([k, v]) => `${k}=${v}`);

  return {
    uin,
    musickey,
    ...(euin ? { euin } : {}),
    loginType,
    cookie: cookieParts.join('; '),
  };
}

const INT64_MARKER_PREFIX = '__MSYNC_INT64__:';

export function int64JsonValue(uin: string): string | number {
  if (!/^\d+$/.test(uin)) return 0;
  if (uin.length <= 15) return Number(uin);
  return `${INT64_MARKER_PREFIX}${uin}`;
}

export function serializeMusicuJson(payload: unknown): string {
  return JSON.stringify(payload).replace(/"__MSYNC_INT64__:(\d+)"/g, '$1');
}

export function cookiesObjectToHeader(cookies: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, rawVal] of Object.entries(cookies)) {
    if (typeof rawVal === 'string' && rawVal) {
      parts.push(`${key}=${rawVal}`);
    } else if (
      rawVal &&
      typeof rawVal === 'object' &&
      typeof (rawVal as { value?: unknown }).value === 'string' &&
      (rawVal as { value: string }).value
    ) {
      parts.push(`${key}=${(rawVal as { value: string }).value}`);
    }
  }
  return parts.join('; ');
}
