import type { Way4KeyFormat, Way4MacAlgorithm } from './types.js';

export const AUTH_REQUEST_FIELDS = Object.freeze([
  'AMOUNT',
  'CURRENCY',
  'ORDER',
  'DESC',
  'MERCH_NAME',
  'MERCH_URL',
  'MERCHANT',
  'TERMINAL',
  'EMAIL',
  'TRTYPE',
  'COUNTRY',
  'MERCH_GMT',
  'TIMESTAMP',
  'NONCE',
  'BACKREF',
] as const);

export const COMPLETION_REQUEST_FIELDS = Object.freeze([
  'ORDER',
  'AMOUNT',
  'CURRENCY',
  'RRN',
  'INT_REF',
  'TRTYPE',
  'TERMINAL',
  'TIMESTAMP',
  'NONCE',
] as const);

export const RESPONSE_FIELDS = Object.freeze([
  'TERMINAL',
  'TRTYPE',
  'ORDER',
  'AMOUNT',
  'CURRENCY',
  'ACTION',
  'RC',
  'APPROVAL',
  'RRN',
  'INT_REF',
  'TIMESTAMP',
  'NONCE',
] as const);

const encoder = new TextEncoder();

export function normalizeAlgorithm(algorithm: string): Way4MacAlgorithm {
  const algo = algorithm.trim().toLowerCase().replace(/hmac[_-]|-/g, '');
  if (algo === 'sha1' || algo === 'sha256' || algo === 'sha512') {
    return algo;
  }
  throw new Error(
    `Unsupported ACBA WAY4 MAC algorithm "${algorithm}". Expected "sha1", "sha256", or "sha512".`,
  );
}

function toWebCryptoHash(algo: Way4MacAlgorithm): 'SHA-1' | 'SHA-256' | 'SHA-512' {
  if (algo === 'sha256') return 'SHA-256';
  if (algo === 'sha512') return 'SHA-512';
  return 'SHA-1';
}

function isHexString(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value);
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function bytesToUpperHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(value);
  const buffer = new ArrayBuffer(encoded.byteLength);
  const out = new Uint8Array(buffer);
  out.set(encoded);
  return out;
}

function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Build the length-prefixed WAY4 MAC source string using UTF-8 byte lengths
 * (matches PHP `strlen()` / OpenWay WAY4 CGI 3.5.3).
 */
export function buildMacSource(
  fields: Readonly<Record<string, unknown>>,
  fieldOrder: readonly string[],
): string {
  let source = '';
  for (const key of fieldOrder) {
    if (!Object.prototype.hasOwnProperty.call(fields, key) || fields[key] === null || fields[key] === undefined) {
      source += '-';
      continue;
    }
    const val = String(fields[key]);
    if (val === '') {
      source += '-';
      continue;
    }
    source += `${encoder.encode(val).byteLength}${val}`;
  }
  return source;
}

/** Resolve the secret key bytes according to `auto`, `hex`, or `raw` format. */
export function resolveKeyBytes(secret: string, keyFormat: Way4KeyFormat = 'auto'): Uint8Array<ArrayBuffer> {
  const trimmed = secret.trim();
  if (trimmed === '') {
    throw new Error('ACBA WAY4 secret key must not be empty.');
  }
  const format = keyFormat.trim().toLowerCase();
  if (format === 'raw') {
    return utf8ToBytes(trimmed);
  }
  if (format === 'hex') {
    if (!isHexString(trimmed)) {
      throw new Error('ACBA WAY4 secret key is not valid even-length hex for keyFormat="hex".');
    }
    return hexToBytes(trimmed);
  }
  if (format === 'auto') {
    if (trimmed.length >= 28 && isHexString(trimmed)) {
      return hexToBytes(trimmed);
    }
    return utf8ToBytes(trimmed);
  }
  throw new Error(
    `Unsupported ACBA WAY4 secretKeyFormat "${keyFormat}". Expected "auto", "hex", or "raw".`,
  );
}

/** Compute an uppercase hexadecimal HMAC `P_SIGN` using Web Crypto (`crypto.subtle`). */
export async function signMac(
  macSource: string,
  secret: string,
  algorithm = 'sha1',
  keyFormat: Way4KeyFormat = 'auto',
): Promise<string> {
  if (secret.trim() === '') {
    throw new Error('ACBA WAY4 secret key must not be empty when signing.');
  }
  const algo = normalizeAlgorithm(algorithm);
  const keyBytes = resolveKeyBytes(secret, keyFormat);
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: { name: toWebCryptoHash(algo) } },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, utf8ToBytes(macSource));
  return bytesToUpperHex(new Uint8Array(sig));
}

export async function signFields(
  fields: Readonly<Record<string, unknown>>,
  fieldOrder: readonly string[],
  secret: string,
  algorithm = 'sha1',
  keyFormat: Way4KeyFormat = 'auto',
): Promise<string> {
  return signMac(buildMacSource(fields, fieldOrder), secret, algorithm, keyFormat);
}

export async function verifyFields(
  fields: Readonly<Record<string, unknown>>,
  fieldOrder: readonly string[],
  received: string,
  secret: string,
  algorithm = 'sha1',
  keyFormat: Way4KeyFormat = 'auto',
): Promise<boolean> {
  if (secret.trim() === '') return false;
  const normalized = received.trim().toUpperCase();
  if (normalized === '' || !/^[0-9A-F]+$/.test(normalized)) return false;
  const expected = await signFields(fields, fieldOrder, secret, algorithm, keyFormat);
  return timingSafeEqualAscii(expected, normalized);
}

/** Generate a cryptographically random uppercase hex nonce (8..32 bytes). */
export function generateNonce(numBytes = 16): string {
  const clamped = Math.max(8, Math.min(32, Math.trunc(numBytes)));
  const bytes = new Uint8Array(clamped);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToUpperHex(bytes);
}

/** Format a UTC timestamp as `YYYYMMDDHHMMSS`. */
export function utcTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}
