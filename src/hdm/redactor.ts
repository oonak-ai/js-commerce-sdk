export const REDACTED_PLACEHOLDER = '[REDACTED]';

const SECRET_KEYS = new Set<string>([
  'x-api-token',
  'x-api-key',
  'api_token',
  'api_key',
  'apikey',
  'token',
  'tokens',
  'access_token',
  'refresh_token',
  'authorization',
  'password',
  'cert_password',
  'secret',
  'client_secret',
  'private_key',
  'cookie',
  'set-cookie',
]);

export function redactString(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    if (secret !== '') {
      result = result.split(secret).join(REDACTED_PLACEHOLDER);
    }
    const trimmed = secret.trim();
    if (trimmed !== '' && trimmed !== secret) {
      result = result.split(trimmed).join(REDACTED_PLACEHOLDER);
    }
  }
  result = result.replace(
    /(https?:\/\/)([^/\s@]+)@/gi,
    `$1${REDACTED_PLACEHOLDER}@`,
  );
  result = result.replace(
    /(X-Api-Token|X-Api-Key|Authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?([^\s,;"'&]+)/gi,
    `$1: ${REDACTED_PLACEHOLDER}`,
  );
  result = result.replace(
    /\b(Bearer|Basic)\s+([^\s,;"'&]+)/gi,
    `$1 ${REDACTED_PLACEHOLDER}`,
  );
  result = result.replace(
    /(^|[?&\s;,])(token|password|passwd|api_key|apikey|api_token|access_token|refresh_token|client_secret|secret|private_key)=([^&#\s,"';]+)/gi,
    `$1$2=${REDACTED_PLACEHOLDER}`,
  );
  return result;
}

export function redactValue(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === 'string') {
    return redactString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(key.toLowerCase())) {
        out[key] = REDACTED_PLACEHOLDER;
      } else {
        out[key] = redactValue(val, secrets);
      }
    }
    return out;
  }
  return value;
}

export function redactRecord(
  data: Record<string, unknown>,
  secrets: readonly string[] = [],
): Record<string, unknown> {
  return redactValue(data, secrets) as Record<string, unknown>;
}
