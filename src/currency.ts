/**
 * ISO 4217 currency and minor-unit helpers shared across Armenian payment gateways.
 *
 * Security invariant: unknown currencies ALWAYS fail closed (return null) and
 * are NEVER silently mapped to AMD or any fallback currency.
 */

export type CurrencyAlpha = 'AMD' | 'USD' | 'EUR' | 'RUB';

export const ISO_NUMERIC: Readonly<Record<CurrencyAlpha, string>> = Object.freeze({
  AMD: '051',
  USD: '840',
  EUR: '978',
  RUB: '643',
});

export const AMD_SYMBOL = '֏';

const ZERO_DECIMAL_CURRENCIES = new Set<string>(['JPY', 'KRW', 'VND']);

const NUMERIC_TO_ALPHA: Readonly<Record<string, CurrencyAlpha>> = Object.freeze({
  '051': 'AMD',
  '840': 'USD',
  '978': 'EUR',
  '643': 'RUB',
});

function isKnownAlpha(code: string): code is CurrencyAlpha {
  return Object.prototype.hasOwnProperty.call(ISO_NUMERIC, code);
}

/**
 * Convert ISO 4217 alpha-3 code to numeric-3 code.
 * Fails closed (returns null) for unknown currencies.
 */
export function toNumericCurrency(alpha3: string): string | null {
  const code = alpha3.trim().toUpperCase();
  return isKnownAlpha(code) ? ISO_NUMERIC[code] : null;
}

/**
 * Convert ISO 4217 numeric-3 code (e.g. '051' or '51'), Dram symbol, or alpha-3 code
 * to canonical alpha-3. Fails closed (returns null) for unknown currencies.
 */
export function toAlphaCurrency(code: string): CurrencyAlpha | null {
  const trimmed = code.trim();
  if (trimmed === '') return null;
  if (trimmed === AMD_SYMBOL) return 'AMD';

  const upper = trimmed.toUpperCase();
  if (isKnownAlpha(upper)) return upper;

  if (/^\d+$/.test(trimmed)) {
    const padded = trimmed.padStart(3, '0');
    return NUMERIC_TO_ALPHA[padded] ?? null;
  }

  return null;
}

/**
 * Alias for {@link toAlphaCurrency}.
 */
export function normalizeCurrency(currency: string): CurrencyAlpha | null {
  return toAlphaCurrency(currency);
}

/**
 * Return decimal precision (0 or 2) for a known currency, or null if unknown.
 */
export function currencyDecimals(currency: string, zeroDecimal = false): number | null {
  const alpha = normalizeCurrency(currency);
  if (alpha === null) return null;
  if (zeroDecimal || ZERO_DECIMAL_CURRENCIES.has(alpha)) return 0;
  return 2;
}

/**
 * Convert major units to minor units (e.g. 1500.50 -> 150050 for 2-decimal).
 * Fails closed (returns null) for unknown currencies or non-finite numbers.
 */
export function toMinorUnits(
  amount: number | string,
  currency = 'AMD',
  zeroDecimal = false,
): number | null {
  const decimals = currencyDecimals(currency, zeroDecimal);
  if (decimals === null) return null;
  const numeric = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(numeric)) return null;
  const multiplier = decimals === 0 ? 1 : 10 ** decimals;
  const rounded = Math.round((numeric + Number.EPSILON * Math.sign(numeric)) * multiplier);
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Convert minor units back to major units.
 * Fails closed (returns null) for unknown currencies or non-finite numbers.
 */
export function fromMinorUnits(
  minorAmount: number | string,
  currency = 'AMD',
  zeroDecimal = false,
): number | null {
  const decimals = currencyDecimals(currency, zeroDecimal);
  if (decimals === null) return null;
  const numeric = typeof minorAmount === 'number' ? minorAmount : Number(minorAmount);
  if (!Number.isFinite(numeric)) return null;
  if (decimals === 0) {
    const r = Math.round(numeric);
    return Object.is(r, -0) ? 0 : r;
  }
  const factor = 10 ** decimals;
  const r = Math.round(numeric) / factor;
  return Object.is(r, -0) ? 0 : Number(r.toFixed(decimals));
}

/**
 * Format major-unit amount with dot decimal separator and no thousands grouping.
 */
export function formatDecimal(amount: number | string, decimals = 2): string {
  const numeric = typeof amount === 'number' ? amount : Number(amount);
  const precision = Math.max(0, Math.trunc(decimals));
  if (!Number.isFinite(numeric)) {
    return (0).toFixed(precision);
  }
  const safe = Object.is(numeric, -0) ? 0 : numeric;
  return safe.toFixed(precision);
}

/**
 * Check whether a currency is known and present in a gateway's supported list.
 */
export function isSupportedCurrency(currency: string, supported: readonly string[]): boolean {
  const alpha = normalizeCurrency(currency);
  if (alpha === null) return false;
  return supported.some((c) => c.trim().toUpperCase() === alpha);
}
