import { normalizeCurrency } from '../currency.js';
import type { FetchLike } from '../hdm/types.js';
import {
  cleanDescription,
  isSafeHttpsRedirectUrl,
  normalizeHttpsBaseUrl,
  requestJson,
  resolveFetch,
  timingSafeEqualAscii,
} from '../internal/http-crypto.js';
import {
  makeFailedStatus,
  type GatewayEnvironment,
  type PaymentStatusResult,
  type PaymentTransactionStatus,
  type RedirectCheckoutResult,
} from '../payments/types.js';

export const FASTSHIFT_DEFAULT_TEST_URL = 'https://test-merchants.fastshift.am/api/en';
export const FASTSHIFT_DEFAULT_LIVE_URL = 'https://merchants.fastshift.am/api/en';
export const FASTSHIFT_SUPPORTED_CURRENCIES = Object.freeze(['AMD'] as const);

export interface FastshiftConfig {
  /** Merchant API Bearer token issued by FastShift. */
  bearerToken: string;
  /** 'test' (default) or 'live'. */
  environment?: GatewayEnvironment;
  /** Override base URL (defaults to test/live merchants.fastshift.am/api/en). */
  baseUrl?: string;
  /** HTTP request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for unit tests). */
  fetch?: FetchLike;
}

export interface FastshiftRegisterOrderInput {
  /** Payment amount in AMD (rounded to integer AMD per FastShift spec). */
  amount: number;
  /** Currency (must be AMD). */
  currency?: string;
  /** Customer redirect / callback URL. */
  callbackUrl: string;
  /** Optional order description (max 200 chars). */
  description?: string;
  /** Optional custom UUID v4 order_number (auto-generated if omitted). */
  orderNumber?: string;
}

/** Generate a RFC 4122 UUID v4 order_number for FastShift Merchant API. */
export function generateFastshiftOrderNumber(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Parse a FastShift `/vpos/order/status/{order_number}` response into a normalized status result. */
export function parseFastshiftStatusResponse(
  data: Readonly<Record<string, unknown>>,
  expectedOrderNumber: string,
): PaymentStatusResult {
  const apiStatus = typeof data.status === 'string' ? data.status.trim().toUpperCase() : '';
  const dataObj =
    typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data)
      ? (data.data as Record<string, unknown>)
      : {};
  const orderData =
    typeof dataObj.order === 'object' && dataObj.order !== null && !Array.isArray(dataObj.order)
      ? (dataObj.order as Record<string, unknown>)
      : dataObj;

  const state = typeof orderData.status === 'string' ? orderData.status.trim().toLowerCase() : '';
  const rawAmount =
    orderData.amount !== undefined && orderData.amount !== null
      ? String(orderData.amount).trim().replace(/ /g, '').replace(/,/g, '.')
      : '';
  const amount = rawAmount !== '' && Number.isFinite(Number(rawAmount)) ? Number(rawAmount) : null;
  const txId =
    orderData.id !== undefined && orderData.id !== null
      ? String(orderData.id)
      : orderData.transaction_id !== undefined && orderData.transaction_id !== null
        ? String(orderData.transaction_id)
        : '';
  const rawCurrency = typeof orderData.currency === 'string' && orderData.currency.trim() !== '' ? orderData.currency.trim().toUpperCase() : 'AMD';
  const currency = rawCurrency === '051' ? 'AMD' : rawCurrency;

  if (apiStatus !== 'OK') {
    const errDetail =
      data.errors !== undefined
        ? JSON.stringify(data.errors)
        : typeof data.message === 'string'
          ? data.message
          : 'API error';
    return makeFailedStatus({
      gatewayOrderId: expectedOrderNumber,
      paymentId: expectedOrderNumber,
      responseCode: apiStatus,
      message: `FastShift status check failed: ${errDetail}`,
      raw: { ...data },
    });
  }

  if (typeof orderData.order_number === 'string' && orderData.order_number.trim() !== '') {
    if (!timingSafeEqualAscii(expectedOrderNumber, orderData.order_number.trim())) {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: expectedOrderNumber,
        paymentId: expectedOrderNumber,
        message: 'FastShift order_number mismatch in status response.',
        raw: { ...data },
      });
    }
  }

  if (state === '') {
    return makeFailedStatus({
      gatewayOrderId: expectedOrderNumber,
      paymentId: expectedOrderNumber,
      message: 'FastShift status response did not include an order status.',
      raw: { ...data },
    });
  }

  let status: PaymentTransactionStatus;
  let message: string;
  if (state === 'completed' || state === 'paid' || state === 'success' || state === 'succeeded') {
    status = 'completed';
    message = `FastShift payment completed (Order: ${expectedOrderNumber}).`;
  } else if (state === 'pending' || state === 'new' || state === 'created' || state === 'processing') {
    status = 'pending';
    message = `FastShift payment status is ${state}.`;
  } else {
    status = 'failed';
    message = `FastShift payment did not complete (status: ${state}).`;
  }

  return {
    verified: true,
    status,
    gatewayOrderId: expectedOrderNumber,
    paymentId: expectedOrderNumber,
    rrn: txId,
    approvalCode: '',
    actionCode: '',
    responseCode: state,
    amount,
    currency,
    cardMasked: '',
    message,
    httpReply: 'OK',
    httpStatus: 200,
    raw: { ...data },
  };
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function isSafeFastshiftOrderNumber(value: string): boolean {
  if (CONTROL_CHARS_RE.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return false;
  }
  return !trimmed.includes('.') && !trimmed.includes('/') && !trimmed.includes('\\');
}

/** FastShift Wallet Merchant REST API client. */
export class FastshiftClient {
  private readonly baseUrl: string;
  private readonly bearerToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: FastshiftConfig) {
    if (CONTROL_CHARS_RE.test(config.bearerToken)) {
      throw new Error('FastShift bearerToken contains invalid control characters.');
    }
    const env = config.environment ?? 'test';
    const defaultUrl = env === 'live' ? FASTSHIFT_DEFAULT_LIVE_URL : FASTSHIFT_DEFAULT_TEST_URL;
    this.baseUrl = normalizeHttpsBaseUrl(config.baseUrl ?? defaultUrl, 'FastShift');
    this.bearerToken = config.bearerToken.trim();
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.fetchImpl = resolveFetch(config.fetch);
  }

  /** Register a new FastShift order (`POST /vpos/order/register`) and get a hosted redirect URL. */
  async registerOrder(input: FastshiftRegisterOrderInput): Promise<RedirectCheckoutResult> {
    if (this.bearerToken === '') {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'FastShift bearerToken is required.',
      };
    }

    const currency = normalizeCurrency(input.currency ?? 'AMD');
    if (currency !== 'AMD') {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        message: `FastShift only supports AMD currency (received "${input.currency ?? ''}").`,
      };
    }

    if (!Number.isFinite(input.amount) || input.amount <= 0 || Math.round(input.amount) <= 0) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        message: 'Payment amount must round to at least 1 AMD.',
      };
    }

    let orderNumber: string;
    if (input.orderNumber !== undefined) {
      if (CONTROL_CHARS_RE.test(input.orderNumber)) {
        return {
          ok: false,
          code: 'INVALID_ORDER_NUMBER',
          message: 'FastShift orderNumber contains invalid control characters.',
        };
      }
      const trimmedOrder = input.orderNumber.trim();
      if (trimmedOrder !== '') {
        if (!isSafeFastshiftOrderNumber(input.orderNumber)) {
          return {
            ok: false,
            code: 'INVALID_ORDER_NUMBER',
            message: 'FastShift orderNumber must not contain ".", "..", "/", "\\", or control characters.',
          };
        }
        orderNumber = trimmedOrder;
      } else {
        orderNumber = generateFastshiftOrderNumber();
      }
    } else {
      orderNumber = generateFastshiftOrderNumber();
    }
    const body = {
      order_number: orderNumber,
      amount: Math.round(input.amount),
      description: cleanDescription(input.description ?? `Order ${orderNumber}`, 200),
      callback_url: input.callbackUrl,
    };

    const resp = await requestJson(
      this.fetchImpl,
      `${this.baseUrl}/vpos/order/register`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Authorization: `Bearer ${this.bearerToken}`,
        },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
      },
      'FastShift',
    );

    if (!resp.ok) {
      return {
        ok: false,
        code: 'HTTP_ERROR',
        message: resp.error,
      };
    }

    const data = resp.data;
    const apiStatus = typeof data.status === 'string' ? data.status.trim().toUpperCase() : '';
    const innerData =
      typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data)
        ? (data.data as Record<string, unknown>)
        : {};
    const redirectUrl = typeof innerData.redirect_url === 'string' ? innerData.redirect_url.trim() : '';
    const orderObj =
      typeof innerData.order === 'object' && innerData.order !== null && !Array.isArray(innerData.order)
        ? (innerData.order as Record<string, unknown>)
        : {};
    const returnedNum =
      typeof orderObj.order_number === 'string' && orderObj.order_number.trim() !== ''
        ? orderObj.order_number.trim()
        : orderNumber;

    if (apiStatus !== 'OK' || redirectUrl === '') {
      const errDetail =
        data.errors !== undefined
          ? JSON.stringify(data.errors)
          : typeof data.message === 'string'
            ? data.message
            : 'Unknown error';
      return {
        ok: false,
        code: 'REGISTER_FAILED',
        message: `FastShift order registration failed: ${errDetail}`,
        raw: data,
      };
    }

    if (!isSafeHttpsRedirectUrl(redirectUrl)) {
      return {
        ok: false,
        code: 'INVALID_REDIRECT_URL',
        message: 'FastShift returned a non-HTTPS or invalid redirect_url.',
        raw: data,
      };
    }

    return {
      ok: true,
      redirectUrl,
      gatewayOrderId: returnedNum,
      paymentId: returnedNum,
      raw: data,
    };
  }

  /** Authoritatively query FastShift order status (`GET /vpos/order/status/{order_number}`). */
  async getOrderStatus(orderNumber: string): Promise<PaymentStatusResult> {
    if (CONTROL_CHARS_RE.test(orderNumber)) {
      return makeFailedStatus({
        status: 'rejected',
        message: 'Invalid FastShift order_number containing control characters.',
      });
    }
    const cleaned = orderNumber.trim();
    if (this.bearerToken === '') {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: cleaned,
        message: 'FastShift bearerToken is required.',
      });
    }
    if (cleaned === '') {
      return makeFailedStatus({
        status: 'rejected',
        message: 'Missing FastShift order_number for status lookup.',
      });
    }
    if (!isSafeFastshiftOrderNumber(orderNumber)) {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: cleaned,
        message: 'Invalid FastShift order_number containing path traversal or separator characters.',
      });
    }

    const resp = await requestJson(
      this.fetchImpl,
      `${this.baseUrl}/vpos/order/status/${encodeURIComponent(cleaned)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.bearerToken}`,
        },
        timeoutMs: this.timeoutMs,
      },
      'FastShift',
    );

    if (!resp.ok) {
      return makeFailedStatus({
        gatewayOrderId: cleaned,
        paymentId: cleaned,
        message: resp.error,
      });
    }

    return parseFastshiftStatusResponse(resp.data, cleaned);
  }

  /** Verify an incoming FastShift callback/return payload via server-to-server status lookup. */
  async verifyCallback(payload: Readonly<Record<string, unknown>>): Promise<PaymentStatusResult> {
    const rawOrderNumber = typeof payload.order_number === 'string' ? payload.order_number : '';
    if (rawOrderNumber.trim() === '' && !CONTROL_CHARS_RE.test(rawOrderNumber)) {
      return makeFailedStatus({
        status: 'rejected',
        message: 'Missing FastShift order_number in callback payload.',
      });
    }
    return this.getOrderStatus(rawOrderNumber);
  }
}
