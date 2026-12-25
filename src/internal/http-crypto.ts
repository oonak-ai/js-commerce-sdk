import { redactString } from '../hdm/redactor.js';
import type { FetchLike } from '../hdm/types.js';

const encoder = new TextEncoder();
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function utf8ToBase64(value: string): string {
  const bytes = encoder.encode(value);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;

    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    out += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }
  return out;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export async function hmacSha256Hex(message: string, secret: string): Promise<string> {
  if (secret.trim() === '') {
    throw new Error('HMAC-SHA256 secret must not be empty.');
  }
  const keyBytes = encoder.encode(secret);
  const keyBuf = new ArrayBuffer(keyBytes.byteLength);
  new Uint8Array(keyBuf).set(keyBytes);

  const msgBytes = encoder.encode(message);
  const msgBuf = new ArrayBuffer(msgBytes.byteLength);
  new Uint8Array(msgBuf).set(msgBytes);

  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: { name: 'SHA-256' } },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', cryptoKey, msgBuf));
  let out = '';
  for (const byte of sig) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

export function normalizeHttpsBaseUrl(url: string, label: string): string {
  if (CONTROL_CHARS_RE.test(url)) {
    throw new Error(`${label} base URL contains invalid control characters.`);
  }
  const trimmed = url.trim().replace(/\/+$/, '');
  if (trimmed === '' || trimmed.includes('\\')) {
    throw new Error(`${label} base URL is not a valid URL: "${url}".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} base URL is not a valid URL: "${url}".`);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '') {
    throw new Error(`${label} base URL must use HTTPS (got "${parsed.protocol}").`);
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    trimmed.includes('@') ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new Error(`${label} base URL must not contain userinfo, query parameters, or fragments.`);
  }
  return trimmed;
}

export function isSafeHttpsRedirectUrl(url: string): boolean {
  if (CONTROL_CHARS_RE.test(url)) {
    return false;
  }
  const trimmed = url.trim();
  if (trimmed === '' || trimmed.includes('\\')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname !== '' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}

export function appendQueryParams(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export function cleanDescription(value: string | undefined, maxLength: number): string {
  return (value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength);
}

export function resolveFetch(customFetch?: FetchLike): FetchLike {
  const fn = customFetch ?? globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Global fetch is unavailable. Pass a custom `fetch` implementation in client options.');
  }
  return fn;
}

export interface HttpJsonResult {
  ok: boolean;
  httpStatus: number;
  data: Record<string, unknown>;
  error: string;
}

export async function requestJson(
  fetchImpl: FetchLike,
  url: string,
  init: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  gatewayLabel: string,
): Promise<HttpJsonResult> {
  const timeoutMs = Math.max(1000, Math.min(120000, init.timeoutMs ?? 30000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const secrets: string[] = [];
  if (init.headers) {
    for (const [k, v] of Object.entries(init.headers)) {
      const lk = k.toLowerCase();
      if ((lk === 'authorization' || lk === 'x-api-token' || lk === 'x-api-key') && v.trim() !== '') {
        secrets.push(v);
        const stripped = v.replace(/^(?:Bearer|Basic|Token|ApiKey)\s+/i, '').trim();
        if (stripped !== '' && stripped !== v) {
          secrets.push(stripped);
        }
      }
    }
  }

  try {
    const response = await fetchImpl(url, {
      method: init.method,
      headers: {
        Accept: 'application/json, text/plain, */*',
        ...(init.headers ?? {}),
      },
      body: init.body,
      redirect: 'error',
      signal: controller.signal,
    });

    const rawText = await response.text();
    let decoded: unknown = null;
    try {
      decoded = rawText.trim() !== '' ? JSON.parse(rawText) : null;
    } catch {
      decoded = null;
    }

    if (response.status < 200 || response.status >= 300 || typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      return {
        ok: false,
        httpStatus: response.status,
        data: {},
        error: `Unexpected ${gatewayLabel} response (HTTP ${response.status}).`,
      };
    }

    return {
      ok: true,
      httpStatus: response.status,
      data: decoded as Record<string, unknown>,
      error: '',
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactString(rawMsg, secrets);
    return {
      ok: false,
      httpStatus: 0,
      data: {},
      error: `Could not connect to ${gatewayLabel}: ${safeMsg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
