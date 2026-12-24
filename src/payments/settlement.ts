import { normalizeCurrency } from '../currency.js';
import type { PaymentStatusResult } from './types.js';

export const DEFAULT_SETTLEMENT_TOLERANCE = 0.01;

export class SettlementVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlementVerificationError';
  }
}

export function isSettlementStatus(status: PaymentStatusResult['status']): boolean {
  return status === 'completed' || status === 'authorized';
}

/**
 * Return a failure reason string if any settlement invariant fails, or `null` if valid.
 *
 * Security invariant: ALWAYS fails closed when `result.verified` is false,
 * status is not `completed`/`authorized`, amount is missing/non-positive/non-finite
 * or outside `tolerance`, or either currency is unknown/mismatched.
 */
export function settlementFailureReason(
  result: PaymentStatusResult,
  expectedAmount: number,
  expectedCurrency: string,
  tolerance = DEFAULT_SETTLEMENT_TOLERANCE,
): string | null {
  if (!result.verified) {
    return 'Transaction result is not cryptographically or server-verified.';
  }

  if (!isSettlementStatus(result.status)) {
    return `Transaction status "${result.status}" is not a settled payment status.`;
  }

  if (result.amount === null || result.amount === undefined || typeof result.amount !== 'number') {
    return 'Transaction result is missing a settled amount (fail closed).';
  }

  if (typeof expectedAmount !== 'number' || typeof tolerance !== 'number') {
    return 'Expected amount and tolerance must be finite numbers.';
  }

  if (!Number.isFinite(result.amount) || !Number.isFinite(expectedAmount)) {
    return 'Transaction amount is not a finite number.';
  }

  if (result.amount <= 0 || expectedAmount <= 0) {
    return 'Transaction amount must be greater than zero.';
  }

  if (!Number.isFinite(tolerance) || tolerance < 0) {
    return 'Settlement tolerance must be a non-negative finite number.';
  }

  const diff = Math.round(Math.abs(result.amount - expectedAmount) * 1e6) / 1e6;
  const tol = Math.round(tolerance * 1e6) / 1e6;
  if (diff > tol) {
    return `Settled amount ${result.amount.toFixed(2)} does not match expected amount ${expectedAmount.toFixed(2)} (tolerance ${tolerance.toFixed(2)}).`;
  }

  const normalizedExpected = normalizeCurrency(expectedCurrency);
  if (normalizedExpected === null) {
    return `Expected currency "${expectedCurrency}" is unknown or unsupported.`;
  }

  if (!result.currency) {
    return 'Transaction result is missing a currency code (fail closed).';
  }

  const normalizedActual = normalizeCurrency(result.currency);
  if (normalizedActual === null) {
    return `Settled currency "${result.currency}" is unknown or unsupported.`;
  }

  if (normalizedActual !== normalizedExpected) {
    return `Settled currency "${normalizedActual}" does not match expected currency "${normalizedExpected}".`;
  }

  return null;
}

/** Return true if and only if the settlement passes all fail-closed checks. */
export function verifySettlement(
  result: PaymentStatusResult,
  expectedAmount: number,
  expectedCurrency: string,
  tolerance = DEFAULT_SETTLEMENT_TOLERANCE,
): boolean {
  return settlementFailureReason(result, expectedAmount, expectedCurrency, tolerance) === null;
}

/** Throw {@link SettlementVerificationError} if any settlement invariant fails. */
export function assertValidSettlement(
  result: PaymentStatusResult,
  expectedAmount: number,
  expectedCurrency: string,
  tolerance = DEFAULT_SETTLEMENT_TOLERANCE,
): void {
  const reason = settlementFailureReason(result, expectedAmount, expectedCurrency, tolerance);
  if (reason !== null) {
    throw new SettlementVerificationError(reason);
  }
}
