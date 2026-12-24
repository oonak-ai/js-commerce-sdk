import { normalizeCurrency, toNumericCurrency, type CurrencyAlpha } from '../currency.js';
import type { FetchLike } from '../hdm/types.js';
import {
  appendQueryParams,
  cleanDescription,
  hmacSha256Hex,
  normalizeHttpsBaseUrl,
  requestJson,
  resolveFetch,
  timingSafeEqualAscii,
} from '../internal/http-crypto.js';
import {
  makeFailedStatus,
  type GatewayEnvironment,
  type GatewayLanguage,
  type PaymentStatusResult,
  type PaymentTransactionStatus,
  type RedirectCheckoutResult,
} from '../payments/types.js';

export const AMERIA_DEFAULT_TEST_URL = 'https://servicestest.ameriabank.am/VPOS';
export const AMERIA_DEFAULT_LIVE_URL = 'https://services.ameriabank.am/VPOS';
export const AMERIA_SUPPORTED_CURRENCIES = Object.freeze(['AMD', 'USD', 'EUR', 'RUB'] as const);

export interface AmeriaVposConfig {
  /** Merchant ClientID UUID issued by Ameriabank. */
  clientId: string;
  /** vPOS API Username. */
  username: string;
  /** vPOS API Password. */
  password: string;
  /** 'test' (default) or 'live'. */
  environment?: GatewayEnvironment;
  /** Override base URL (defaults to test/live services*.ameriabank.am/VPOS). */
  baseUrl?: string;
  /** Optional starting integer assigned by Ameriabank for sandbox OrderIDs (e.g. 2800000). */
  testOrderIdOffset?: number;
  /** Session timeout in seconds (60..1200, default 1200). */
  sessionTimeoutSec?: number;
  /** HTTP request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for unit tests). */
  fetch?: FetchLike;
}

export interface AmeriaInitPaymentInput {
  /** Merchant order ID (positive integer; converted to 32-bit vPOS OrderID unless `vposOrderId` is provided). */
  orderId: number;
  /** Optional explicit 32-bit integer OrderID override. */
  vposOrderId?: number;
  /** Amount in major units (e.g. 1500.50). */
  amount: number;
  /** ISO 4217 currency ('AMD' | 'USD' | 'EUR' | 'RUB'). */
  currency: CurrencyAlpha | string;
  /** Return URL (`BackURL`) where Ameriabank redirects the customer after payment. */
  returnUrl: string;
  /** Order description (max 250 chars). */
  description?: string;
  /** Checkout UI language ('hy' | 'en' | 'ru'). */
  language?: GatewayLanguage | string;
  /** Optional custom Opaque string (if omitted, an HMAC-SHA256 authenticated Opaque is generated). */
  opaque?: string;
  /** Override session timeout in seconds (60..1200). */
  timeoutSec?: number;
}

function mapAmeriaLanguage(lang?: string): 'am' | 'en' | 'ru' {
  const short = (lang ?? 'en').trim().toLowerCase().slice(0, 2);
  if (short === 'hy' || short === 'am') return 'am';
  if (short === 'ru') return 'ru';
  return 'en';
}

const ORDER_STATUS_LABELS: Readonly<Record<number, string>> = Object.freeze({
  0: 'Order registered, not paid',
  1: 'Pre-authorized (amount held)',
  2: 'Payment deposited (completed)',
  3: 'Authorization reversed / cancelled',
  4: 'Refunded',
  5: 'Authorization initiated (ACS / 3DS)',
  6: 'Authorization declined',
});

/** Generate a 32-bit signed positive integer OrderID compliant with Ameriabank vPOS. */
export function buildVposOrderId(
  orderId: number,
  options?: { environment?: GatewayEnvironment; testOrderIdOffset?: number; nowSec?: number },
): number {
  const baseOrder = Math.max(1, Math.abs(Math.trunc(orderId)));
  const env = options?.environment ?? 'test';
  const offset = env === 'test' && options?.testOrderIdOffset ? Math.max(0, Math.trunc(options.testOrderIdOffset)) : 0;
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);

  if (offset > 0) {
    const attemptSuffix = Math.abs(nowSec) % 900;
    const candidate = offset + ((baseOrder * 1000 + attemptSuffix) % 90000);
    return Math.min(2147483640, Math.max(1, candidate));
  }

  const suffix = Math.abs(nowSec) % 1000;
  let candidate = baseOrder * 1000 + suffix;
  if (candidate > 2147483640) {
    candidate = (baseOrder % 2000000) * 1000 + suffix;
  }
  return Math.max(1, candidate);
}

/** Build an HMAC-SHA256 authenticated `Opaque` binding merchant orderId to vPOS OrderID. */
export async function buildAmeriaOpaque(
  orderId: number,
  vposOrderId: number,
  secret: string,
): Promise<string> {
  if (secret.trim() === '') {
    throw new Error('Ameriabank Opaque signing secret must not be empty.');
  }
  const payload = `${Math.trunc(orderId)}:${Math.trunc(vposOrderId)}`;
  const sig = (await hmacSha256Hex(payload, secret)).slice(0, 16);
  return `${payload}:${sig}`;
}

/** Verify an HMAC-SHA256 authenticated `Opaque` value returned by Ameriabank. */
export async function verifyAmeriaOpaque(opaque: string, secret: string): Promise<boolean> {
  if (secret.trim() === '') return false;
  const parts = opaque.split(':');
  if (parts.length !== 3) return false;
  const orderId = Number.parseInt(parts[0]!, 10);
  const vposOrderId = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(orderId) || !Number.isFinite(vposOrderId)) return false;
  const expected = await buildAmeriaOpaque(orderId, vposOrderId, secret);
  return timingSafeEqualAscii(expected, opaque);
}

/** Parse an Ameriabank `GetPaymentDetails` JSON response into a normalized {@link PaymentStatusResult}. */
export function parseAmeriaPaymentDetails(
  data: Readonly<Record<string, unknown>>,
  paymentId: string,
  fallbackOrderId = '',
): PaymentStatusResult {
  const rc = data.ResponseCode !== undefined && data.ResponseCode !== null ? String(data.ResponseCode).trim() : '';
  const orderStatus =
    data.OrderStatus !== undefined && data.OrderStatus !== null && Number.isFinite(Number(data.OrderStatus))
      ? Math.trunc(Number(data.OrderStatus))
      : -1;
  const stateStr = typeof data.PaymentState === 'string' ? data.PaymentState.trim().toLowerCase() : '';
  const gwOrderId =
    data.OrderID !== undefined && data.OrderID !== null && String(data.OrderID).trim() !== ''
      ? String(data.OrderID).trim()
      : fallbackOrderId;
  const rrn =
    typeof data.rrn === 'string'
      ? data.rrn
      : typeof data.RRN === 'string'
        ? data.RRN
        : '';
  const approvalCode = typeof data.ApprovalCode === 'string' ? data.ApprovalCode : '';
  const cardMasked = typeof data.CardNumber === 'string' ? data.CardNumber : '';
  const actionCode = data.ActionCode !== undefined && data.ActionCode !== null ? String(data.ActionCode) : '';

  const approvedAmt = Number(data.ApprovedAmount);
  const regularAmt = Number(data.Amount);
  const amount =
    data.ApprovedAmount !== undefined && data.ApprovedAmount !== null && Number.isFinite(approvedAmt) && approvedAmt > 0
      ? Number(approvedAmt.toFixed(2))
      : data.Amount !== undefined && data.Amount !== null && Number.isFinite(regularAmt)
        ? Number(regularAmt.toFixed(2))
        : null;

  const currency =
    data.Currency !== undefined && data.Currency !== null ? normalizeCurrency(String(data.Currency)) : null;
  const desc = typeof data.TrxnDescription === 'string' ? data.TrxnDescription.trim() : '';

  if (orderStatus < 0 && stateStr === '') {
    return makeFailedStatus({
      gatewayOrderId: gwOrderId,
      paymentId,
      responseCode: rc,
      message: desc !== '' ? desc : 'Ameriabank GetPaymentDetails returned an incomplete status response.',
      raw: { ...data },
    });
  }

  let status: PaymentTransactionStatus;
  if (orderStatus === 2 || stateStr === 'payment_deposited') {
    status = rc === '00' || rc === '' ? 'completed' : 'failed';
  } else if (orderStatus === 1 || stateStr === 'payment_approved') {
    status = rc === '00' || rc === '' ? 'authorized' : 'failed';
  } else if (orderStatus === 4 || stateStr === 'payment_refunded') {
    status = 'refunded';
  } else if (
    orderStatus === 0 ||
    orderStatus === 5 ||
    stateStr === 'payment_started' ||
    stateStr === 'payment_autoauthorized'
  ) {
    status = 'pending';
  } else {
    status = 'failed';
  }

  const label = desc !== '' ? desc : ORDER_STATUS_LABELS[orderStatus] ?? `OrderStatus ${orderStatus}`;
  const message = rc !== '' ? `[${rc}] ${label}` : label;

  return {
    verified: true,
    status,
    gatewayOrderId: gwOrderId,
    paymentId,
    rrn,
    approvalCode,
    actionCode,
    responseCode: rc,
    amount,
    currency,
    cardMasked,
    message,
    httpReply: 'OK',
    httpStatus: 200,
    raw: { ...data },
  };
}

/** Ameriabank vPOS 3.1 REST API client. */
export class AmeriaVposClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly username: string;
  private readonly password: string;
  private readonly environment: GatewayEnvironment;
  private readonly testOrderIdOffset: number;
  private readonly sessionTimeoutSec: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: AmeriaVposConfig) {
    this.environment = config.environment ?? 'test';
    const defaultUrl = this.environment === 'live' ? AMERIA_DEFAULT_LIVE_URL : AMERIA_DEFAULT_TEST_URL;
    this.baseUrl = normalizeHttpsBaseUrl(config.baseUrl ?? defaultUrl, 'Ameriabank vPOS');
    this.clientId = config.clientId.trim();
    this.username = config.username.trim();
    this.password = config.password;
    this.testOrderIdOffset = config.testOrderIdOffset ?? 0;
    this.sessionTimeoutSec = Math.max(60, Math.min(1200, Math.trunc(config.sessionTimeoutSec ?? 1200)));
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.fetchImpl = resolveFetch(config.fetch);
  }

  private isConfigured(): boolean {
    return this.clientId !== '' && this.username !== '' && this.password !== '';
  }

  private postJson(path: string, body: Record<string, unknown>) {
    return requestJson(
      this.fetchImpl,
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
      },
      'Ameriabank vPOS',
    );
  }

  /** Register a payment via `POST /api/VPOS/InitPayment` and build the hosted `/Payments/Pay` redirect URL. */
  async initPayment(input: AmeriaInitPaymentInput): Promise<RedirectCheckoutResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'Ameriabank vPOS credentials (clientId, username, password) are incomplete.',
      };
    }

    const alpha = normalizeCurrency(input.currency);
    const currencyIso = alpha ? toNumericCurrency(alpha) : null;
    if (!currencyIso) {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        message: `Currency "${input.currency}" is not supported by Ameriabank vPOS.`,
      };
    }

    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        message: 'Payment amount must be greater than zero.',
      };
    }

    const vposOrderId =
      input.vposOrderId !== undefined
        ? Math.trunc(input.vposOrderId)
        : buildVposOrderId(input.orderId, {
            environment: this.environment,
            testOrderIdOffset: this.testOrderIdOffset,
          });
    const opaque = input.opaque ?? (await buildAmeriaOpaque(input.orderId, vposOrderId, this.password));
    const timeout = Math.max(60, Math.min(1200, Math.trunc(input.timeoutSec ?? this.sessionTimeoutSec)));

    const resp = await this.postJson('/api/VPOS/InitPayment', {
      ClientID: this.clientId,
      Username: this.username,
      Password: this.password,
      Currency: currencyIso,
      Description: cleanDescription(input.description ?? `Order #${input.orderId}`, 250),
      OrderID: vposOrderId,
      Amount: Number(input.amount.toFixed(2)),
      BackURL: input.returnUrl,
      Opaque: opaque,
      Timeout: timeout,
    });

    if (!resp.ok) {
      return { ok: false, code: 'HTTP_ERROR', message: resp.error };
    }

    const data = resp.data;
    const responseCode =
      data.ResponseCode !== undefined && data.ResponseCode !== null ? Number(data.ResponseCode) : -1;
    const paymentId = typeof data.PaymentID === 'string' ? data.PaymentID.trim() : '';
    const responseMsg = typeof data.ResponseMessage === 'string' ? data.ResponseMessage.trim() : '';

    if (responseCode !== 1 || paymentId === '') {
      return {
        ok: false,
        code: String(responseCode),
        message:
          responseMsg !== ''
            ? `Ameriabank InitPayment failed (code ${responseCode}): ${responseMsg}`
            : `Ameriabank InitPayment failed with response code ${responseCode}.`,
        raw: data,
      };
    }

    const redirectUrl = appendQueryParams(`${this.baseUrl}/Payments/Pay`, {
      id: paymentId,
      lang: mapAmeriaLanguage(input.language),
    });

    return {
      ok: true,
      redirectUrl,
      gatewayOrderId: String(vposOrderId),
      paymentId,
      opaque,
      raw: data,
    };
  }

  /** Authoritatively query payment status via `POST /api/VPOS/GetPaymentDetails` and verify Opaque if present. */
  async getPaymentDetails(
    paymentId: string,
    fallbackOrderId = '',
    options?: { verifyOpaque?: boolean },
  ): Promise<PaymentStatusResult> {
    const cleanedId = paymentId.trim();
    if (!this.isConfigured()) {
      return makeFailedStatus({
        status: 'rejected',
        paymentId: cleanedId,
        gatewayOrderId: fallbackOrderId,
        message: 'Ameriabank vPOS credentials are incomplete.',
      });
    }
    if (cleanedId === '') {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: fallbackOrderId,
        message: 'Missing Ameriabank PaymentID for status lookup.',
      });
    }

    const resp = await this.postJson('/api/VPOS/GetPaymentDetails', {
      PaymentID: cleanedId,
      Username: this.username,
      Password: this.password,
    });

    if (!resp.ok) {
      return makeFailedStatus({
        gatewayOrderId: fallbackOrderId,
        paymentId: cleanedId,
        message: resp.error,
      });
    }

    const verifyOpaqueFlag = options?.verifyOpaque ?? true;
    const dataOpaque =
      typeof resp.data.Opaque === 'string'
        ? resp.data.Opaque.trim()
        : typeof resp.data.opaque === 'string'
          ? resp.data.opaque.trim()
          : '';
    if (verifyOpaqueFlag && dataOpaque !== '') {
      const valid = await verifyAmeriaOpaque(dataOpaque, this.password);
      if (!valid) {
        return makeFailedStatus({
          status: 'rejected',
          gatewayOrderId: fallbackOrderId,
          paymentId: cleanedId,
          message: 'Invalid Ameriabank Opaque verification token in payment details.',
          raw: resp.data,
        });
      }
    }

    return parseAmeriaPaymentDetails(resp.data, cleanedId, fallbackOrderId);
  }

  /** Verify an incoming Ameriabank `BackURL` return query payload via authoritative `GetPaymentDetails`. */
  async verifyCallback(
    payload: Readonly<Record<string, unknown>>,
    options?: { verifyOpaque?: boolean },
  ): Promise<PaymentStatusResult> {
    const paymentId =
      typeof payload.paymentID === 'string'
        ? payload.paymentID.trim()
        : typeof payload.PaymentID === 'string'
          ? payload.PaymentID.trim()
          : typeof payload.paymentid === 'string'
            ? payload.paymentid.trim()
            : '';
    const orderId =
      payload.orderID !== undefined && payload.orderID !== null
        ? String(payload.orderID).trim()
        : payload.OrderID !== undefined && payload.OrderID !== null
          ? String(payload.OrderID).trim()
          : '';

    if (paymentId === '') {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: orderId,
        message: 'Missing Ameriabank paymentID in callback payload.',
      });
    }

    return this.getPaymentDetails(paymentId, orderId, options);
  }

  /** Capture a pre-authorized payment (`POST /api/VPOS/ConfirmPayment`). */
  async confirmPayment(
    paymentId: string,
    amount: number,
    options?: { gatewayOrderId?: string; currency?: string },
  ): Promise<PaymentStatusResult> {
    const cleanedId = paymentId.trim();
    if (!this.isConfigured() || cleanedId === '' || !Number.isFinite(amount) || amount <= 0) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: 'Invalid credentials, PaymentID, or capture amount.',
      });
    }

    const resp = await this.postJson('/api/VPOS/ConfirmPayment', {
      PaymentID: cleanedId,
      Username: this.username,
      Password: this.password,
      Amount: Number(amount.toFixed(2)),
    });

    if (!resp.ok) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: resp.error,
      });
    }

    const rc = resp.data.ResponseCode !== undefined && resp.data.ResponseCode !== null ? String(resp.data.ResponseCode).trim() : '';
    const msg = typeof resp.data.ResponseMessage === 'string' ? resp.data.ResponseMessage.trim() : '';
    const approved = rc === '00';

    return {
      verified: approved,
      status: approved ? 'completed' : 'failed',
      gatewayOrderId: options?.gatewayOrderId ?? '',
      paymentId: cleanedId,
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: rc,
      amount: Number(amount.toFixed(2)),
      currency: options?.currency ?? null,
      cardMasked: '',
      message: msg !== '' ? `[${rc}] ${msg}` : approved ? 'Payment confirmed.' : `ConfirmPayment failed (${rc}).`,
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }

  /** Cancel / reverse a pre-authorization or recent transaction (`POST /api/VPOS/CancelPayment`). */
  async cancelPayment(
    paymentId: string,
    options?: { gatewayOrderId?: string; amount?: number; currency?: string },
  ): Promise<PaymentStatusResult> {
    const cleanedId = paymentId.trim();
    if (!this.isConfigured() || cleanedId === '') {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: 'Invalid credentials or PaymentID for CancelPayment.',
      });
    }

    const resp = await this.postJson('/api/VPOS/CancelPayment', {
      PaymentID: cleanedId,
      Username: this.username,
      Password: this.password,
    });

    if (!resp.ok) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: resp.error,
      });
    }

    const rc = resp.data.ResponseCode !== undefined && resp.data.ResponseCode !== null ? String(resp.data.ResponseCode).trim() : '';
    const msg = typeof resp.data.ResponseMessage === 'string' ? resp.data.ResponseMessage.trim() : '';
    const approved = rc === '00';

    return {
      verified: approved,
      status: approved ? 'refunded' : 'failed',
      gatewayOrderId: options?.gatewayOrderId ?? '',
      paymentId: cleanedId,
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: rc,
      amount: options?.amount ?? null,
      currency: options?.currency ?? null,
      cardMasked: '',
      message: msg !== '' ? `[${rc}] ${msg}` : approved ? 'Payment cancelled.' : `CancelPayment failed (${rc}).`,
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }

  /** Issue a full or partial refund (`POST /api/VPOS/RefundPayment`). */
  async refundPayment(
    paymentId: string,
    amount: number,
    options?: { gatewayOrderId?: string; currency?: string },
  ): Promise<PaymentStatusResult> {
    const cleanedId = paymentId.trim();
    if (!this.isConfigured() || cleanedId === '' || !Number.isFinite(amount) || amount <= 0) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: 'Invalid credentials, PaymentID, or refund amount.',
      });
    }

    const resp = await this.postJson('/api/VPOS/RefundPayment', {
      PaymentID: cleanedId,
      Username: this.username,
      Password: this.password,
      Amount: Number(amount.toFixed(2)),
    });

    if (!resp.ok) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: cleanedId,
        message: resp.error,
      });
    }

    const rc = resp.data.ResponseCode !== undefined && resp.data.ResponseCode !== null ? String(resp.data.ResponseCode).trim() : '';
    const msg = typeof resp.data.ResponseMessage === 'string' ? resp.data.ResponseMessage.trim() : '';
    const approved = rc === '00';

    return {
      verified: approved,
      status: approved ? 'refunded' : 'failed',
      gatewayOrderId: options?.gatewayOrderId ?? '',
      paymentId: cleanedId,
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: rc,
      amount: Number(amount.toFixed(2)),
      currency: options?.currency ?? null,
      cardMasked: '',
      message: msg !== '' ? `[${rc}] ${msg}` : approved ? 'Refund completed.' : `RefundPayment failed (${rc}).`,
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }
}
