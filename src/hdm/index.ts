export { HdmTaxClient, USER_AGENT } from './client.js';
export { describeErrorCode, HdmTaxError, isRetryableErrorCode } from './errors.js';
export type { HdmTaxErrorKind } from './errors.js';
export { REDACTED_PLACEHOLDER, redactRecord, redactString, redactValue } from './redactor.js';
export {
  calculateExactLinePricing,
  makeUniqueCode,
  MAX_EMARK_LENGTH,
  MAX_SRC_TEXT_LENGTH,
  MAX_UNIQUE_CODE_LENGTH,
  MIN_EMARK_LENGTH,
  roundMoney,
  roundQuantity,
  sanitizeAdgCode,
  sanitizeText,
  validateEmarks,
  validatePartnerTin,
  validateUniqueCode,
} from './sanitizer.js';
export type { ExactLinePricing } from './sanitizer.js';
export type {
  ConnectionResult,
  FetchLike,
  HdmEnvironment,
  HdmLanguage,
  HdmTaxClientOptions,
  HdmTokens,
  ReceiptItemInput,
  ReceiptRequestInput,
  ReceiptResponse,
  ReceiptStatus,
  RefundItemInput,
  RefundRequestInput,
} from './types.js';
