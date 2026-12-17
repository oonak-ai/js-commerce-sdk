import { HdmTaxError } from './errors.js';

export const MAX_SRC_TEXT_LENGTH = 50;
export const MAX_UNIQUE_CODE_LENGTH = 30;
export const MIN_EMARK_LENGTH = 29;
export const MAX_EMARK_LENGTH = 128;

function roundHalfUp(value: number | string, decimals: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    throw HdmTaxError.validation('Amount/quantity must be a finite number.');
  }
  const factor = 10 ** decimals;
  const sign = numeric < 0 ? -1 : 1;
  const rounded = (sign * Math.round((Math.abs(numeric) + Number.EPSILON) * factor)) / factor;
  return Object.is(rounded, -0) || rounded === 0 ? 0 : Number(rounded.toFixed(decimals));
}

/** Round a monetary amount to at most 2 decimal places (half-up). */
export function roundMoney(amount: number | string): number {
  return roundHalfUp(amount, 2);
}

/** Round a quantity to at most 3 decimal places (half-up). */
export function roundQuantity(quantity: number | string): number {
  return roundHalfUp(quantity, 3);
}

/** Sanitize an SRC text field (goodCode, goodName, unit) to max 50 UTF-8 characters. */
export function sanitizeText(text: string, fallback = ''): string {
  const stripped = text.replace(/<[^>]*>/g, '');
  let clean = stripped.replace(/\s+/gu, ' ').trim();
  if (clean === '') {
    clean = fallback;
  }
  return Array.from(clean).slice(0, MAX_SRC_TEXT_LENGTH).join('');
}

/** Sanitize an ADG (ԱՏԳ) classifier code (digits and dots only, trimmed). */
export function sanitizeAdgCode(adgCode: string): string {
  return adgCode.trim().replace(/[^0-9.]/g, '').replace(/^\.+|\.+$/g, '');
}

/** Validate a uniqueCode: strictly ASCII alphanumeric, 1-30 chars. */
export function validateUniqueCode(uniqueCode: string): string {
  const trimmed = uniqueCode.trim();
  if (trimmed === '') {
    throw HdmTaxError.validation('The uniqueCode field is required and cannot be empty.');
  }
  if (!/^[A-Za-z0-9]{1,30}$/.test(trimmed)) {
    throw HdmTaxError.validation(
      'The uniqueCode must contain only ASCII letters and digits and be at most 30 characters long.',
    );
  }
  return trimmed;
}

/** Derive a valid alphanumeric uniqueCode (max 30 chars) from an arbitrary string. */
export function makeUniqueCode(raw: string): string {
  const result = raw.replace(/[^A-Za-z0-9]/g, '').slice(0, MAX_UNIQUE_CODE_LENGTH);
  if (result === '') {
    throw HdmTaxError.validation('Cannot derive a valid alphanumeric uniqueCode from an empty input.');
  }
  return result;
}

/** Validate an optional Armenian B2B buyer TIN (exact 8 digits when present). */
export function validatePartnerTin(partnerTin: string | null | undefined): string | null {
  if (partnerTin === null || partnerTin === undefined) return null;
  const trimmed = partnerTin.trim();
  if (trimmed === '') return null;
  if (!/^\d{8}$/.test(trimmed)) {
    throw HdmTaxError.validation('The partnerTin (buyer TIN) must be exactly 8 digits.');
  }
  return trimmed;
}

/** Validate and deduplicate eMark codes (each must be 29-128 UTF-8 bytes/chars). */
export function validateEmarks(emarks: readonly string[] = []): string[] {
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const valid: string[] = [];

  for (const rawCode of emarks) {
    const code = String(rawCode).trim();
    if (code === '') continue;
    const length = encoder.encode(code).byteLength;
    if (length < MIN_EMARK_LENGTH || length > MAX_EMARK_LENGTH) {
      throw HdmTaxError.validation(
        `Each eMark code must be between ${MIN_EMARK_LENGTH} and ${MAX_EMARK_LENGTH} characters long (got ${length}).`,
      );
    }
    if (!seen.has(code)) {
      seen.add(code);
      valid.push(code);
    }
  }

  return valid;
}

export interface ExactLinePricing {
  price: number;
  discount: number | null;
  discountType: number | null;
}

/**
 * Calculate SRC-exact unit price and optional fixed line-total discount (type 4) so that:
 *   roundMoney(price * quantity) - (discount ?? 0) === targetTotal
 */
export function calculateExactLinePricing(
  quantity: number,
  grossTotal: number,
  targetTotal: number,
): ExactLinePricing {
  const qty = roundQuantity(quantity);
  const grossBase = roundMoney(grossTotal);
  const target = roundMoney(targetTotal);

  if (qty <= 0) {
    throw HdmTaxError.validation('Quantity must be greater than zero.');
  }
  if (target <= 0) {
    throw HdmTaxError.validation('Target line total must be greater than zero.');
  }

  const hasDiscount = grossBase > target + 0.001;
  const baseTotal = hasDiscount ? grossBase : target;

  let unitPrice = roundMoney(baseTotal / qty);
  let computedGross = roundMoney(unitPrice * qty);

  if (computedGross + 0.001 < target) {
    unitPrice = roundMoney(Math.ceil((target / qty) * 100) / 100);
    computedGross = roundMoney(unitPrice * qty);
  }

  if (unitPrice <= 0) {
    unitPrice = 0.01;
    computedGross = roundMoney(unitPrice * qty);
  }

  const diff = roundMoney(computedGross - target);
  if (diff > 0) {
    return { price: unitPrice, discount: diff, discountType: 4 };
  }

  return { price: unitPrice, discount: null, discountType: null };
}
