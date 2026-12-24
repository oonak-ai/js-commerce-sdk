export const REDACTED_PLACEHOLDER = '[REDACTED]';

const SECRET_KEYS = new Set<string>([
  'x-api-token',
  'api_token',
  'token',
  'tokens',
  'authorization',
  'password',
  'cert_password',
  'secret',
]);

export function redactString(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed !== '') {
      result = result.split(trimmed).join(REDACTED_PLACEHOLDER);
    }
  }
  return result.replace(
    /(X-Api-Token|Authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?([^\s,;"']+)/gi,
    `$1: ${REDACTED_PLACEHOLDER}`,
  );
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
