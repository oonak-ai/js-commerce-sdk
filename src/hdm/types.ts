export type HdmEnvironment = 'sandbox' | 'live';
export type HdmLanguage = 'hy' | 'en' | 'ru';

export type ReceiptStatus =
  | 'confirmed'
  | 'pending_confirmation'
  | 'failed'
  | 'refunded';

export interface HdmTokens {
  sandbox?: string;
  live?: string;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface HdmTaxClientOptions {
  /** Base URL of the HDM.TAX gateway. Defaults to `https://hdm.tax`. */
  baseUrl?: string;
  /** Target environment. Defaults to `sandbox`. */
  environment?: HdmEnvironment;
  /** API tokens indexed by environment. */
  tokens?: HdmTokens;
  /** Default `X-Language` header. Defaults to `hy`. */
  language?: HdmLanguage;
  /** Request timeout in milliseconds (clamped to 1_000..120_000). Defaults to `30_000`. */
  timeoutMs?: number;
  /** Allow plain `http://` baseUrl in `sandbox` only (never allowed in `live`). */
  allowInsecureHttp?: boolean;
  /** Optional custom `fetch` implementation for testing or custom transports. */
  fetch?: FetchLike;
}

export interface ReceiptItemInput {
  adgCode: string;
  goodCode: string;
  goodName: string;
  quantity: number;
  price: number;
  /** Defaults to `'հատ'`. */
  unit?: string;
  /** Tax department number (>= 1). Defaults to `1`. */
  dep?: number;
  discount?: number | null;
  discountType?: number | null;
  additionalDiscount?: number | null;
  additionalDiscountType?: number | null;
  eMarks?: readonly string[];
}

export interface ReceiptRequestInput {
  /** Required unless `idempotencyKey` is provided (server derives `idem` + sha256(key)). */
  uniqueCode?: string;
  /** Optional `Idempotency-Key` HTTP header for safe retries on HDM.TAX. */
  idempotencyKey?: string | null;
  items: readonly ReceiptItemInput[];
  cashAmount?: number;
  cardAmount?: number;
  prePaymentAmount?: number;
  partialAmount?: number;
  partnerTin?: string | null;
  language?: HdmLanguage | null;
  cashierId?: number;
  mode?: number;
  additionalDiscount?: number | null;
  additionalDiscountType?: number | null;
  eMarks?: readonly string[];
}

export interface RefundItemInput {
  /** 0-based index of the product on the original receipt. */
  receiptProductId: number;
  quantity: number;
}

export interface RefundRequestInput {
  receiptId: number | string;
  returnItemList: readonly RefundItemInput[];
  /** Required unless `idempotencyKey` is provided (server derives `idem` + sha256(key)). */
  uniqueCode?: string;
  /** Optional `Idempotency-Key` HTTP header for safe retries on HDM.TAX. */
  idempotencyKey?: string | null;
  cashAmountForReturn?: number;
  cardAmountForReturn?: number;
  prePaymentAmountForReturn?: number;
  /** Note: HDM.TAX refund endpoint expects lowercase `emarks`. */
  emarks?: readonly string[];
  language?: HdmLanguage | null;
}

export interface ReceiptResponse {
  success: boolean;
  status: ReceiptStatus;
  hdmId: number | null;
  receiptNumber: string | null;
  fiscalCode: string | null;
  crn: string | null;
  sn: string | null;
  qr: string | null;
  pdfUrl: string | null;
  receiptDate: string | null;
  pendingConfirmation: boolean;
  autoRetry: boolean;
  retryCount: number;
  error: string | null;
  errorCode: string | null;
  errorName: string | null;
  errorDescription: string | null;
  validationErrors: Record<string, string[]>;
  httpStatus: number;
  networkError: boolean;
  retryable: boolean;
  environment: HdmEnvironment;
  raw: Record<string, unknown>;
}

export interface ConnectionResult {
  ok: boolean;
  httpStatus: number;
  message: string;
  environment: HdmEnvironment;
}
