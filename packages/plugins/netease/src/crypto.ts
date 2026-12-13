import crypto from 'node:crypto';

const PRESET_KEY = Buffer.from('0CoJUm6Qyw8W8jud', 'utf8');
const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8');
const IV = Buffer.from('0102030405060708', 'utf8');
const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const RSA_MODULUS_HEX =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const RSA_EXPONENT_HEX = '010001';

function aesEncryptCbcBase64(text: string, key: Buffer): string {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, IV);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return encrypted.toString('base64');
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

/**
 * Raw unpadded RSA encryption matching Netease's jsbn implementation,
 * implemented via BigInt modular exponentiation to avoid OpenSSL 3 RSA_NO_PADDING issues.
 */
export function rsaEncryptWeapi(secretKeyReversed: string): string {
  const hexInput = Buffer.from(secretKeyReversed, 'utf8').toString('hex');
  const m = BigInt('0x' + hexInput);
  const e = BigInt('0x' + RSA_EXPONENT_HEX);
  const n = BigInt('0x' + RSA_MODULUS_HEX);
  const c = modPow(m, e, n);
  return c.toString(16).padStart(256, '0');
}

export function createSecretKey(length = 16): string {
  let out = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    out += BASE62[bytes[i]! % BASE62.length];
  }
  return out;
}

export function weapiEncrypt(payload: Record<string, unknown>): {
  params: string;
  encSecKey: string;
} {
  const text = JSON.stringify(payload);
  const secretKey = createSecretKey(16);
  const firstPass = aesEncryptCbcBase64(text, PRESET_KEY);
  const params = aesEncryptCbcBase64(firstPass, Buffer.from(secretKey, 'utf8'));
  const reversed = secretKey.split('').reverse().join('');
  const encSecKey = rsaEncryptWeapi(reversed);
  return { params, encSecKey };
}

export function createDeviceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function eapiEncrypt(
  apiPath: string,
  payload: Record<string, unknown>
): { params: string } {
  const text = JSON.stringify(payload);
  const message = `nobody${apiPath}use${text}md5forencrypt`;
  const digest = crypto.createHash('md5').update(message).digest('hex');
  const data = `${apiPath}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const cipher = crypto.createCipheriv('aes-128-ecb', EAPI_KEY, null);
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return { params: encrypted.toString('hex').toUpperCase() };
}
