import { describeErrorCode, HdmTaxError, isRetryableErrorCode } from './errors.js';
import { REDACTED_PLACEHOLDER, redactRecord, redactString } from './redactor.js';
import {
  roundMoney,
  roundQuantity,
  sanitizeAdgCode,
  sanitizeText,
  validateEmarks,
  validatePartnerTin,
  validateUniqueCode,
} from './sanitizer.js';
import type {
  ConnectionResult,
  FetchLike,
  HdmEnvironment,
  HdmLanguage,
  HdmTaxClientOptions,
  ReceiptItemInput,
  ReceiptRequestInput,
  ReceiptResponse,
  ReceiptStatus,
  RefundRequestInput,
} from './types.js';

export const USER_AGENT = 'OonaTools-JS-CommerceSDK/0.2.2';
const DEFAULT_BASE_URL = 'https://hdm.tax';
const SUPPORTED_LANGUAGES = new Set<HdmLanguage>(['hy', 'en', 'ru']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function normalizeIdempotencyKey(key: string | null | undefined): string | null {
  if (key === null || key === undefined) return null;
  if (CONTROL_CHARS_RE.test(key)) {
    throw HdmTaxError.validation('Idempotency-Key contains invalid control characters.');
  }
  const trimmed = key.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 255) {
    throw HdmTaxError.validation('Idempotency-Key must be at most 255 characters long.');
  }
  return trimmed;
}

function normalizeEnvironment(env: string | undefined): HdmEnvironment {
  const normalized = (env ?? 'sandbox').trim().toLowerCase();
  if (normalized === 'sandbox' || normalized === 'live') {
    return normalized;
  }
  throw HdmTaxError.invalidConfiguration(
    `Unsupported HDM.TAX environment "${env}". Expected "sandbox" or "live".`,
  );
}

function normalizeLanguage(lang: string | null | undefined): HdmLanguage | null {
  if (lang === null || lang === undefined || lang === '') return null;
  const normalized = lang.trim().toLowerCase() as HdmLanguage;
  if (!SUPPORTED_LANGUAGES.has(normalized)) {
    throw HdmTaxError.validation(
      `Unsupported HDM.TAX language "${lang}". Expected "hy", "en", or "ru".`,
    );
  }
  return normalized;
}

function pathPrefixFor(env: HdmEnvironment): string {
  return env === 'live' ? '/api/hdm' : '/api/sandbox/hdm';
}

function resolveReceiptStatus(
  apiStatus: string | null,
  success: boolean,
  pendingConfirmation: boolean,
  autoRetry: boolean,
  isRefund: boolean,
): ReceiptStatus {
  const normalized = apiStatus ? apiStatus.trim().toLowerCase() : '';
  if (normalized !== '') {
    if (success && (normalized === 'returned' || normalized === 'fully_returned' || normalized === 'refunded')) {
      return 'refunded';
    }
    if (success && (normalized === 'printed' || normalized === 'completed' || normalized === 'confirmed')) {
      return isRefund ? 'refunded' : 'confirmed';
    }
    if (
      normalized === 'unconfirmed' ||
      normalized === 'pending' ||
      normalized === 'pending_confirmation' ||
      normalized === 'in_progress'
    ) {
      return 'pending_confirmation';
    }
    if (normalized === 'failed') {
      return autoRetry ? 'pending_confirmation' : 'failed';
    }
  }
  if (success) return isRefund ? 'refunded' : 'confirmed';
  if (pendingConfirmation || autoRetry) return 'pending_confirmation';
  return 'failed';
}

function serializeReceiptItem(item: ReceiptItemInput): {
  payload: Record<string, unknown>;
  netTotal: number;
} {
  const adgCode = sanitizeAdgCode(item.adgCode);
  if (adgCode === '') {
    throw HdmTaxError.validation('Item adgCode (ԱՏԳ) is required and must contain digits.');
  }
  const goodCode = sanitizeText(item.goodCode);
  if (goodCode === '') {
    throw HdmTaxError.validation('Item goodCode is required.');
  }
  const goodName = sanitizeText(item.goodName);
  if (goodName === '') {
    throw HdmTaxError.validation('Item goodName is required.');
  }
  const unit = sanitizeText(item.unit ?? 'հատ');
  if (unit === '') {
    throw HdmTaxError.validation('Item unit is required.');
  }

  const quantity = roundQuantity(item.quantity);
  if (quantity <= 0) {
    throw HdmTaxError.validation('Item quantity must be greater than zero.');
  }
  const price = roundMoney(item.price);
  if (price <= 0) {
    throw HdmTaxError.validation('Item price must be greater than zero.');
  }
  const dep = item.dep ?? 1;
  if (!Number.isInteger(dep) || dep < 1) {
    throw HdmTaxError.validation('Item department (dep) must be an integer >= 1.');
  }

  let discount: number | null = null;
  if (item.discount !== null && item.discount !== undefined) {
    const rounded = roundMoney(item.discount);
    if (item.discount < 0 || rounded < 0) {
      throw HdmTaxError.validation('Item discount cannot be negative.');
    }
    discount = rounded === 0 ? null : rounded;
  }
  const discountType = discount !== null ? (item.discountType ?? 4) : null;
  if (discountType !== null && (!Number.isInteger(discountType) || discountType < 1)) {
    throw HdmTaxError.validation('Item discountType must be a positive integer.');
  }

  let additionalDiscount: number | null = null;
  if (item.additionalDiscount !== null && item.additionalDiscount !== undefined) {
    const rounded = roundMoney(item.additionalDiscount);
    if (item.additionalDiscount < 0 || rounded < 0) {
      throw HdmTaxError.validation('Item additionalDiscount cannot be negative.');
    }
    additionalDiscount = rounded === 0 ? null : rounded;
  }
  const additionalDiscountType =
    additionalDiscount !== null ? (item.additionalDiscountType ?? 4) : null;
  if (
    additionalDiscountType !== null &&
    (!Number.isInteger(additionalDiscountType) || additionalDiscountType < 1)
  ) {
    throw HdmTaxError.validation('Item additionalDiscountType must be a positive integer.');
  }

  const gross = roundMoney(price * quantity);
  if (discount !== null && discountType === 4 && discount >= gross) {
    throw HdmTaxError.validation('Item fixed discount must be less than line gross total.');
  }

  let net = gross;
  if (discount !== null && discountType === 4) net -= discount;
  if (additionalDiscount !== null && additionalDiscountType === 4) net -= additionalDiscount;
  const netTotal = roundMoney(Math.max(0, net));

  const eMarks = validateEmarks(item.eMarks ?? []);

  const payload: Record<string, unknown> = {
    adgCode,
    dep,
    goodCode,
    goodName,
    quantity,
    unit,
    price,
  };
  if (discount !== null && discountType !== null) {
    payload.discount = discount;
    payload.discountType = discountType;
  }
  if (additionalDiscount !== null && additionalDiscountType !== null) {
    payload.additionalDiscount = additionalDiscount;
    payload.additionalDiscountType = additionalDiscountType;
  }
  if (eMarks.length > 0) {
    payload.eMarks = eMarks;
  }

  return { payload, netTotal };
}

function serializeReceiptRequest(input: ReceiptRequestInput): Record<string, unknown> {
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw HdmTaxError.validation('A fiscal receipt must contain at least one item.');
  }

  const serializedItems = input.items.map(serializeReceiptItem);
  const cashAmount = roundMoney(input.cashAmount ?? 0);
  const cardAmount = roundMoney(input.cardAmount ?? 0);
  const prePaymentAmount = roundMoney(input.prePaymentAmount ?? 0);
  const partialAmount = roundMoney(input.partialAmount ?? 0);

  if (cashAmount < 0 || cardAmount < 0 || prePaymentAmount < 0 || partialAmount < 0) {
    throw HdmTaxError.validation('Payment tender amounts cannot be negative.');
  }
  if (roundMoney(cashAmount + cardAmount + prePaymentAmount + partialAmount) <= 0) {
    throw HdmTaxError.validation('Total payment tender amount must be greater than zero.');
  }

  const cashierId = input.cashierId ?? 1;
  if (!Number.isInteger(cashierId) || cashierId < 1) {
    throw HdmTaxError.validation('cashierId must be at least 1.');
  }
  const mode = input.mode ?? 2;
  if (!Number.isInteger(mode) || mode < 1) {
    throw HdmTaxError.validation('Receipt mode must be a positive integer.');
  }

  let additionalDiscount: number | null = null;
  if (input.additionalDiscount !== null && input.additionalDiscount !== undefined) {
    const rounded = roundMoney(input.additionalDiscount);
    if (input.additionalDiscount < 0 || rounded < 0) {
      throw HdmTaxError.validation('Receipt additionalDiscount cannot be negative.');
    }
    additionalDiscount = rounded === 0 ? null : rounded;
  }
  const additionalDiscountType =
    additionalDiscount !== null ? (input.additionalDiscountType ?? 16) : null;
  if (
    additionalDiscountType !== null &&
    (!Number.isInteger(additionalDiscountType) || additionalDiscountType < 1)
  ) {
    throw HdmTaxError.validation('additionalDiscountType must be a positive integer.');
  }

  if (
    additionalDiscount !== null &&
    (additionalDiscountType === 4 || additionalDiscountType === 16)
  ) {
    const itemsNetSum = roundMoney(
      serializedItems.reduce((sum, entry) => sum + entry.netTotal, 0),
    );
    if (additionalDiscount >= itemsNetSum) {
      throw HdmTaxError.validation(
        'Receipt fixed additionalDiscount must be less than the net sum of items.',
      );
    }
  }

  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const rawUnique = (input.uniqueCode ?? '').trim();
  const uniqueCode =
    rawUnique !== '' || idempotencyKey === null ? validateUniqueCode(input.uniqueCode ?? '') : null;
  const partnerTin = validatePartnerTin(input.partnerTin);
  const eMarks = validateEmarks(input.eMarks ?? []);

  const payload: Record<string, unknown> = {
    mode,
    cashierId,
    cardAmount,
    cashAmount,
    partialAmount,
    prePaymentAmount,
    items: serializedItems.map((entry) => entry.payload),
  };
  if (uniqueCode !== null) {
    payload.uniqueCode = uniqueCode;
  }

  if (additionalDiscount !== null && additionalDiscountType !== null) {
    payload.additionalDiscount = additionalDiscount;
    payload.additionalDiscountType = additionalDiscountType;
  }
  if (partnerTin !== null) {
    payload.partnerTin = partnerTin;
  }
  if (eMarks.length > 0) {
    payload.eMarks = eMarks;
  }

  return payload;
}

function serializeRefundRequest(input: RefundRequestInput): Record<string, unknown> {
  let receiptId: number | string;
  if (typeof input.receiptId === 'string') {
    if (/[\r\n\0]/.test(input.receiptId)) {
      throw HdmTaxError.validation('The receiptId contains invalid control characters.');
    }
    const trimmed = input.receiptId.trim();
    if (trimmed === '') {
      throw HdmTaxError.validation('The receiptId of the original sale receipt is required.');
    }
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isSafeInteger(numeric) || numeric <= 0) {
        throw HdmTaxError.validation('The receiptId must be a positive integer.');
      }
      receiptId = numeric;
    } else if (/^-\d+$/.test(trimmed)) {
      throw HdmTaxError.validation('The receiptId cannot be a negative number.');
    } else if (/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
      receiptId = trimmed;
    } else {
      throw HdmTaxError.validation(
        'The receiptId must be a positive integer or contain only ASCII letters, digits, hyphens, and underscores (max 64 characters).',
      );
    }
  } else if (Number.isSafeInteger(input.receiptId) && input.receiptId > 0) {
    receiptId = input.receiptId;
  } else {
    throw HdmTaxError.validation('The receiptId must be a positive integer.');
  }

  if (!Array.isArray(input.returnItemList) || input.returnItemList.length === 0) {
    throw HdmTaxError.validation(
      'A refund request must include at least one item in returnItemList.',
    );
  }

  const returnItemList = input.returnItemList.map((item) => {
    if (!Number.isInteger(item.receiptProductId) || item.receiptProductId < 0) {
      throw HdmTaxError.validation(
        'Refund item receiptProductId must be zero or greater (0-based index).',
      );
    }
    const quantity = roundQuantity(item.quantity);
    if (quantity <= 0) {
      throw HdmTaxError.validation('Refund item quantity must be greater than zero.');
    }
    return { receiptProductId: item.receiptProductId, quantity };
  });

  const cashAmountForReturn = roundMoney(input.cashAmountForReturn ?? 0);
  const cardAmountForReturn = roundMoney(input.cardAmountForReturn ?? 0);
  const prePaymentAmountForReturn = roundMoney(input.prePaymentAmountForReturn ?? 0);

  if (cashAmountForReturn < 0 || cardAmountForReturn < 0 || prePaymentAmountForReturn < 0) {
    throw HdmTaxError.validation('Refund tender amounts cannot be negative.');
  }
  if (roundMoney(cashAmountForReturn + cardAmountForReturn + prePaymentAmountForReturn) <= 0) {
    throw HdmTaxError.validation('Total refund amount must be greater than zero.');
  }

  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const rawUnique = (input.uniqueCode ?? '').trim();
  const uniqueCode =
    rawUnique !== '' || idempotencyKey === null ? validateUniqueCode(input.uniqueCode ?? '') : null;
  const emarks = validateEmarks(input.emarks ?? []);

  const payload: Record<string, unknown> = {
    receiptId,
    cardAmountForReturn,
    cashAmountForReturn,
    prePaymentAmountForReturn,
    returnItemList,
  };
  if (uniqueCode !== null) {
    payload.uniqueCode = uniqueCode;
  }
  if (emarks.length > 0) {
    payload.emarks = emarks;
  }

  return payload;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractValidationErrors(body: Record<string, unknown>): Record<string, string[]> {
  if (!isPlainRecord(body.errors)) return {};
  const out: Record<string, string[]> = {};
  for (const [field, messages] of Object.entries(body.errors)) {
    if (Array.isArray(messages)) {
      out[field] = messages.map((m) => String(m));
    } else if (typeof messages === 'string') {
      out[field] = [messages];
    }
  }
  return out;
}

function extractErrorMessage(
  body: Record<string, unknown>,
  httpStatus: number,
  validationErrors: Record<string, string[]>,
): string {
  let message: string;
  if (typeof body.error === 'string' && body.error !== '') {
    message = body.error;
  } else if (typeof body.error_message === 'string' && body.error_message !== '') {
    message = body.error_message;
  } else if (typeof body.message === 'string' && body.message !== '') {
    message = body.message;
  } else if (httpStatus === 429) {
    message = 'Rate limit exceeded (HTTP 429). Please retry shortly.';
  } else {
    message = `HDM.TAX request failed with HTTP status ${httpStatus}.`;
  }

  const entries = Object.entries(validationErrors);
  if (entries.length > 0) {
    const flat = entries.map(([field, msgs]) => `${field}: ${msgs.join('; ')}`);
    message += ` (${flat.join(' | ')})`;
  }
  return message;
}

function parseReceiptResponse(
  httpStatus: number,
  body: unknown,
  environment: HdmEnvironment,
  isRefund: boolean,
  rawBody: string,
  secrets: readonly string[],
): ReceiptResponse {
  if (!isPlainRecord(body)) {
    const isAmbiguous = httpStatus >= 500 || httpStatus === 0;
    return {
      success: false,
      status: isAmbiguous ? 'pending_confirmation' : 'failed',
      hdmId: null,
      receiptNumber: null,
      fiscalCode: null,
      crn: null,
      sn: null,
      qr: null,
      pdfUrl: null,
      receiptDate: null,
      pendingConfirmation: isAmbiguous,
      autoRetry: false,
      retryCount: 0,
      error: redactString(`HDM.TAX returned a non-JSON response (HTTP ${httpStatus}).`, secrets),
      errorCode: null,
      errorName: null,
      errorDescription: null,
      validationErrors: {},
      httpStatus,
      networkError: isAmbiguous,
      retryable: isAmbiguous || httpStatus === 429,
      environment,
      raw: rawBody !== '' ? { raw_body: redactString(rawBody, secrets) } : {},
    };
  }

  const safeBody = redactRecord(body, secrets);
  const data = isPlainRecord(safeBody.data) ? safeBody.data : {};

  const rawSuccess = httpStatus === 200 && safeBody.success === true;
  const isServerError = httpStatus >= 500;
  const autoRetry = Boolean(safeBody.auto_retry);
  const pendingFlag = Boolean(safeBody.pending_confirmation) || (isServerError && !rawSuccess);

  const apiStatus = typeof safeBody.status === 'string' ? safeBody.status : null;
  const status = resolveReceiptStatus(apiStatus, rawSuccess, pendingFlag, autoRetry, isRefund);
  const success = rawSuccess && (status === 'confirmed' || status === 'refunded');

  const hdmIdRaw = safeBody.hdm_id;
  const hdmId =
    (typeof hdmIdRaw === 'number' || (typeof hdmIdRaw === 'string' && hdmIdRaw.trim() !== '')) &&
    Number.isFinite(Number(hdmIdRaw))
      ? Math.trunc(Number(hdmIdRaw))
      : null;

  const receiptNumRaw = safeBody.receipt_number ?? data.receiptId ?? null;
  const receiptNumber =
    receiptNumRaw !== null && receiptNumRaw !== undefined && String(receiptNumRaw) !== ''
      ? String(receiptNumRaw)
      : null;

  const errorCode =
    safeBody.error_code !== null && safeBody.error_code !== undefined
      ? String(safeBody.error_code)
      : null;
  const errorName = typeof safeBody.error_name === 'string' ? safeBody.error_name : null;
  const validationErrors = extractValidationErrors(safeBody);
  const error = success ? null : extractErrorMessage(safeBody, httpStatus, validationErrors);

  const retryCountRaw = safeBody.retry_count;
  const retryCount =
    (typeof retryCountRaw === 'number' || typeof retryCountRaw === 'string') &&
    Number.isFinite(Number(retryCountRaw))
      ? Math.trunc(Number(retryCountRaw))
      : 0;

  return {
    success,
    status,
    hdmId,
    receiptNumber,
    fiscalCode: data.fiscal ? String(data.fiscal) : null,
    crn: data.crn ? String(data.crn) : null,
    sn: data.sn ? String(data.sn) : null,
    qr: data.qr ? String(data.qr) : null,
    pdfUrl: safeBody.pdf_url ? String(safeBody.pdf_url) : null,
    receiptDate: safeBody.receipt_date ? String(safeBody.receipt_date) : null,
    pendingConfirmation: pendingFlag || status === 'pending_confirmation',
    autoRetry,
    retryCount,
    error,
    errorCode,
    errorName,
    errorDescription: describeErrorCode(errorCode),
    validationErrors,
    httpStatus,
    networkError: isServerError,
    retryable: isServerError || autoRetry || httpStatus === 429 || isRetryableErrorCode(errorCode),
    environment,
    raw: safeBody,
  };
}

export class HdmTaxClient {
  private readonly baseUrl: string;
  public readonly environment: HdmEnvironment;
  private readonly tokens: Record<HdmEnvironment, string>;
  private readonly defaultLanguage: HdmLanguage;
  private readonly timeoutMs: number;
  private readonly allowInsecureHttp: boolean;
  private readonly fetchImpl: FetchLike;

  constructor(options: HdmTaxClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/^ +| +$/g, '').replace(/\/+$/, '');
    this.environment = normalizeEnvironment(options.environment);
    this.tokens = {
      sandbox: (options.tokens?.sandbox ?? '').replace(/^ +| +$/g, ''),
      live: (options.tokens?.live ?? '').replace(/^ +| +$/g, ''),
    };
    this.defaultLanguage = normalizeLanguage(options.language ?? 'hy') ?? 'hy';
    const rawTimeout = options.timeoutMs ?? 30_000;
    this.timeoutMs = Math.max(1_000, Math.min(120_000, Math.trunc(rawTimeout)));
    this.allowInsecureHttp = Boolean(options.allowInsecureHttp);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  forEnvironment(environment: HdmEnvironment): HdmTaxClient {
    return new HdmTaxClient({
      baseUrl: this.baseUrl,
      environment: normalizeEnvironment(environment),
      tokens: { ...this.tokens },
      language: this.defaultLanguage,
      timeoutMs: this.timeoutMs,
      allowInsecureHttp: this.allowInsecureHttp,
      fetch: this.fetchImpl,
    });
  }

  endpointUrl(path: string, environment?: HdmEnvironment): string {
    if (
      path === '' ||
      path.includes('..') ||
      path.includes('\\') ||
      path.includes('?') ||
      path.includes('#') ||
      path.includes('%') ||
      CONTROL_CHARS_RE.test(path)
    ) {
      throw HdmTaxError.validation(
        'Endpoint path contains invalid traversal, query/fragment, or control characters.',
      );
    }
    const stripped = path.replace(/^\/+/, '');
    const segments = stripped !== '' ? stripped.split('/') : [];
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === '' || seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT_RE.test(seg))
    ) {
      throw HdmTaxError.validation('Endpoint path contains invalid path segments.');
    }
    const env = environment ? normalizeEnvironment(environment) : this.environment;
    this.assertValidBaseUrl(env);
    return `${this.baseUrl}${pathPrefixFor(env)}/${stripped}`;
  }

  async print(request: ReceiptRequestInput): Promise<ReceiptResponse> {
    const language = normalizeLanguage(request.language) ?? this.defaultLanguage;
    const idempotencyKey = normalizeIdempotencyKey(request.idempotencyKey);
    const payload = serializeReceiptRequest(request);
    return this.send('POST', 'print', payload, language, false, idempotencyKey);
  }

  async refund(request: RefundRequestInput): Promise<ReceiptResponse> {
    const language = normalizeLanguage(request.language) ?? this.defaultLanguage;
    const idempotencyKey = normalizeIdempotencyKey(request.idempotencyKey);
    const payload = serializeRefundRequest(request);
    return this.send('POST', 'refund', payload, language, true, idempotencyKey);
  }

  async get(hdmId: number): Promise<ReceiptResponse> {
    if (!Number.isSafeInteger(hdmId) || hdmId <= 0) {
      throw HdmTaxError.validation('The HDM receipt ID must be a positive integer.');
    }
    return this.send('GET', String(hdmId), null, null, false, null);
  }

  /**
   * Non-destructive connection and credential check via `GET /api/{sandbox/}hdm/0`.
   * HTTP 404 with HDM.TAX JSON shape (`success` key present) confirms authentication
   * without printing a receipt or consuming sequence numbers.
   */
  async testConnection(environment?: HdmEnvironment): Promise<ConnectionResult> {
    const env = environment ? normalizeEnvironment(environment) : this.environment;
    const secrets = this.allTokens();
    let token: string;
    let url: string;
    try {
      this.assertValidBaseUrl(env);
      token = this.requireToken(env);
      url = this.endpointUrl('0', env);
    } catch (err) {
      return {
        ok: false,
        httpStatus: 0,
        message: err instanceof Error ? err.message : String(err),
        environment: env,
      };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildHeaders(token, null, false),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        httpStatus: 0,
        message: `Connection failed: ${redactString(msg, secrets)}`,
        environment: env,
      };
    }

    const status = response.status;
    let decoded: unknown = null;
    try {
      decoded = await response.json();
    } catch {
      decoded = null;
    }
    const body = isPlainRecord(decoded) ? decoded : null;
    const apiError =
      body && typeof body.error === 'string' && body.error !== ''
        ? redactString(body.error, secrets)
        : '';

    if (status === 404 && body !== null && Object.prototype.hasOwnProperty.call(body, 'success')) {
      return {
        ok: true,
        httpStatus: status,
        message: `Connected successfully to HDM.TAX (${env === 'live' ? 'LIVE' : 'SANDBOX'} register verified).`,
        environment: env,
      };
    }

    if (status === 401 || status === 403) {
      return {
        ok: false,
        httpStatus: status,
        message: apiError !== '' ? apiError : 'Authentication rejected by HDM.TAX.',
        environment: env,
      };
    }

    return {
      ok: false,
      httpStatus: status,
      message: `Unexpected response (HTTP ${status}) from ${this.baseUrl}. Verify the API base URL.`,
      environment: env,
    };
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    payload: Record<string, unknown> | null,
    language: HdmLanguage | null,
    isRefund: boolean,
    idempotencyKey: string | null = null,
  ): Promise<ReceiptResponse> {
    this.assertValidBaseUrl(this.environment);
    const token = this.requireToken(this.environment);
    const url = this.endpointUrl(path, this.environment);
    const secrets = this.allTokens();

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: this.buildHeaders(token, language, method === 'POST', idempotencyKey),
        body: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        status: 'pending_confirmation',
        hdmId: null,
        receiptNumber: null,
        fiscalCode: null,
        crn: null,
        sn: null,
        qr: null,
        pdfUrl: null,
        receiptDate: null,
        pendingConfirmation: true,
        autoRetry: false,
        retryCount: 0,
        error: redactString(msg, secrets),
        errorCode: null,
        errorName: null,
        errorDescription: null,
        validationErrors: {},
        httpStatus: 0,
        networkError: true,
        retryable: true,
        environment: this.environment,
        raw: {},
      };
    }

    const rawBody = await response.text();
    let decoded: unknown = null;
    if (rawBody !== '') {
      try {
        decoded = JSON.parse(rawBody);
      } catch {
        decoded = null;
      }
    }

    return parseReceiptResponse(
      response.status,
      decoded,
      this.environment,
      isRefund,
      rawBody,
      secrets,
    );
  }

  private buildHeaders(
    token: string,
    language: HdmLanguage | null,
    hasJsonBody: boolean,
    idempotencyKey: string | null = null,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'X-Api-Token': token,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (language !== null) {
      headers['X-Language'] = language;
    }
    if (idempotencyKey !== null) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    return headers;
  }

  private assertValidBaseUrl(environment: HdmEnvironment): void {
    const secrets = this.allTokens();
    if (this.baseUrl === '') {
      throw HdmTaxError.invalidConfiguration('HDM.TAX baseUrl is not configured.', secrets);
    }
    if (CONTROL_CHARS_RE.test(this.baseUrl)) {
      throw HdmTaxError.invalidConfiguration(
        'HDM.TAX baseUrl contains invalid control characters.',
        secrets,
      );
    }
    if (this.baseUrl.includes('\\')) {
      throw HdmTaxError.invalidConfiguration(
        'HDM.TAX baseUrl must not contain backslashes.',
        secrets,
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(this.baseUrl);
    } catch {
      throw HdmTaxError.invalidConfiguration(
        `Invalid HDM.TAX baseUrl "${this.baseUrl}". Expected a valid https:// URL.`,
        secrets,
      );
    }

    const scheme = parsed.protocol.toLowerCase();
    if ((scheme !== 'https:' && scheme !== 'http:') || parsed.hostname === '') {
      throw HdmTaxError.invalidConfiguration(
        `Invalid HDM.TAX baseUrl "${this.baseUrl}". Expected a valid https:// URL.`,
        secrets,
      );
    }

    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      this.baseUrl.includes('@') ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      this.baseUrl.includes('?') ||
      this.baseUrl.includes('#')
    ) {
      throw HdmTaxError.invalidConfiguration(
        'HDM.TAX baseUrl must not contain userinfo, query parameters, or fragments.',
        secrets,
      );
    }

    if (environment === 'live' && scheme !== 'https:') {
      throw HdmTaxError.invalidConfiguration(
        'HDM.TAX live environment unconditionally requires an HTTPS baseUrl.',
        secrets,
      );
    }

    if (scheme !== 'https:' && !this.allowInsecureHttp) {
      throw HdmTaxError.invalidConfiguration(
        'HDM.TAX baseUrl requires HTTPS. Set allowInsecureHttp: true only for local sandbox development.',
        secrets,
      );
    }
  }

  private requireToken(environment: HdmEnvironment): string {
    const token = this.tokens[environment];
    const secrets = this.allTokens();
    if (token === '') {
      throw HdmTaxError.invalidConfiguration(
        `HDM.TAX API token for "${environment}" environment is not configured.`,
        secrets,
      );
    }
    if (CONTROL_CHARS_RE.test(token)) {
      throw HdmTaxError.invalidConfiguration(
        `HDM.TAX API token for "${environment}" environment contains invalid control characters.`,
        secrets,
      );
    }
    return token;
  }

  private allTokens(): string[] {
    return [this.tokens.sandbox, this.tokens.live].filter((t) => t !== '');
  }

  /** Prevent accidental API credential exposure when serialized with `JSON.stringify`. */
  toJSON(): Record<string, unknown> {
    return {
      baseUrl: this.baseUrl,
      environment: this.environment,
      tokens: {
        sandbox: this.tokens.sandbox ? REDACTED_PLACEHOLDER : '',
        live: this.tokens.live ? REDACTED_PLACEHOLDER : '',
      },
      defaultLanguage: this.defaultLanguage,
      timeoutMs: this.timeoutMs,
      allowInsecureHttp: this.allowInsecureHttp,
    };
  }
}
