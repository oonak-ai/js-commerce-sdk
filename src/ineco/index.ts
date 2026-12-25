import { normalizeCurrency, toMinorUnits, toNumericCurrency, type CurrencyAlpha } from '../currency.js';
import type { FetchLike } from '../hdm/types.js';
import {
  cleanDescription,
  isSafeHttpsRedirectUrl,
  normalizeHttpsBaseUrl,
  requestJson,
  resolveFetch,
} from '../internal/http-crypto.js';
import {
  makeFailedStatus,
  type GatewayLanguage,
  type PaymentStatusResult,
  type PaymentTransactionStatus,
  type RedirectCheckoutResult,
} from '../payments/types.js';

export const INECO_DEFAULT_BASE_URL = 'https://pg.inecoecom.am/payment/rest';
export const INECO_SUPPORTED_CURRENCIES = Object.freeze(['AMD', 'USD', 'EUR', 'RUB'] as const);

export interface InecoConfig {
  /** Inecobank Payment Gateway API userName. */
  username: string;
  /** Inecobank Payment Gateway API password. */
  password: string;
  /** Override REST base URL (defaults to https://pg.inecoecom.am/payment/rest). */
  baseUrl?: string;
  /** 'sale' (register.do, default) or 'preauth' (registerPreAuth.do). */
  transactionMode?: 'sale' | 'preauth';
  /** 'json' (default) or 'form' (application/x-www-form-urlencoded). */
  requestFormat?: 'json' | 'form';
  /** Session timeout in seconds (60..7200, default 1200). */
  sessionTimeoutSec?: number;
  /** HTTP request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for unit tests). */
  fetch?: FetchLike;
}

export interface InecoRegisterOrderInput {
  /** Unique merchant orderNumber (max 24 chars; truncated from right if longer). */
  orderNumber: string | number;
  /** Payment amount in major units (converted to minor units * 100). */
  amount: number;
  /** ISO 4217 currency ('AMD' | 'USD' | 'EUR' | 'RUB'). */
  currency: CurrencyAlpha | string;
  /** Return URL after payment. */
  returnUrl: string;
  /** Order description (max 250 chars). */
  description?: string;
  /** Checkout UI language ('hy' | 'en' | 'ru'). */
  language?: GatewayLanguage | string;
  /** Optional customer email. */
  email?: string;
  /** Override transaction mode ('sale' | 'preauth'). */
  transactionMode?: 'sale' | 'preauth';
  /** Override session timeout in seconds (60..7200). */
  sessionTimeoutSec?: number;
}

const INECO_STATUS_LABELS: Readonly<Record<number, string>> = Object.freeze({
  0: 'Order registered, not paid',
  1: 'Pre-authorized (amount held)',
  2: 'Deposited (completed)',
  3: 'Authorization reversed',
  4: 'Refunded',
  5: 'Authorization initiated via ACS',
  6: 'Authorization declined',
});

function mapInecoLanguage(lang?: string): 'hy' | 'en' | 'ru' {
  const short = (lang ?? 'en').trim().toLowerCase().slice(0, 2);
  if (short === 'hy' || short === 'am') return 'hy';
  if (short === 'ru') return 'ru';
  return 'en';
}

function readStr(obj: Readonly<Record<string, unknown>>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

/** Parse an Inecobank `getOrderStatusExtended.do` JSON response into a normalized {@link PaymentStatusResult}. */
export function parseInecoOrderStatus(
  data: Readonly<Record<string, unknown>>,
  pgOrderId: string,
  fallbackOrderNumber = '',
): PaymentStatusResult {
  const ec = readStr(data, 'errorCode', 'ErrorCode');
  const em = readStr(data, 'errorMessage', 'ErrorMessage');
  const rawOrderStatus = data.orderStatus ?? data.OrderStatus;
  const orderStatus =
    rawOrderStatus !== undefined && rawOrderStatus !== null && Number.isFinite(Number(rawOrderStatus))
      ? Math.trunc(Number(rawOrderStatus))
      : -1;
  const actionCode = readStr(data, 'actionCode');
  const actionDesc = readStr(data, 'actionCodeDescription');
  const orderNumber = readStr(data, 'orderNumber') || fallbackOrderNumber;
  const rrn = readStr(data, 'authRefNum');

  const cardInfoRaw = data.cardAuthInfo ?? data.cardAuthinfo;
  const cardInfo =
    typeof cardInfoRaw === 'object' && cardInfoRaw !== null && !Array.isArray(cardInfoRaw)
      ? (cardInfoRaw as Record<string, unknown>)
      : {};
  const cardMasked = readStr(cardInfo, 'pan', 'maskedPan');
  const approvalCode = readStr(cardInfo, 'approvalCode');

  const amountInfoRaw = data.paymentAmountInfo;
  const amountInfo =
    typeof amountInfoRaw === 'object' && amountInfoRaw !== null && !Array.isArray(amountInfoRaw)
      ? (amountInfoRaw as Record<string, unknown>)
      : {};

  let rawAmount: unknown = null;
  if (orderStatus === 2 && amountInfo.depositedAmount !== undefined && Number(amountInfo.depositedAmount) > 0) {
    rawAmount = amountInfo.depositedAmount;
  } else if (orderStatus === 1 && amountInfo.approvedAmount !== undefined && Number(amountInfo.approvedAmount) > 0) {
    rawAmount = amountInfo.approvedAmount;
  } else if (data.amount !== undefined && data.amount !== null) {
    rawAmount = data.amount;
  }

  const parsedMinor = rawAmount !== null ? Number(rawAmount) : Number.NaN;
  const amount = Number.isFinite(parsedMinor) ? Number((parsedMinor / 100).toFixed(2)) : null;
  const currency = data.currency !== undefined && data.currency !== null ? normalizeCurrency(String(data.currency)) : null;

  if (ec !== '0') {
    return makeFailedStatus({
      gatewayOrderId: orderNumber,
      paymentId: pgOrderId,
      actionCode,
      responseCode: ec,
      message:
        ec === ''
          ? em || actionDesc || 'Inecobank status response did not include an errorCode field.'
          : em || actionDesc || `Inecobank error code ${ec}.`,
      raw: { ...data },
    });
  }

  if (orderStatus < 0) {
    return makeFailedStatus({
      gatewayOrderId: orderNumber,
      paymentId: pgOrderId,
      message: 'Inecobank status response did not include an orderStatus field.',
      raw: { ...data },
    });
  }

  let status: PaymentTransactionStatus;
  if (orderStatus === 2) {
    status = 'completed';
  } else if (orderStatus === 1) {
    status = 'authorized';
  } else if (orderStatus === 4) {
    status = 'refunded';
  } else if (orderStatus === 0 || orderStatus === 5) {
    status = 'pending';
  } else {
    status = 'failed';
  }

  const label = em || INECO_STATUS_LABELS[orderStatus] || `OrderStatus ${orderStatus}`;
  const message = actionDesc !== '' ? `${label} (${actionDesc})` : label;

  return {
    verified: true,
    status,
    gatewayOrderId: orderNumber,
    paymentId: pgOrderId,
    rrn,
    approvalCode,
    actionCode,
    responseCode: String(orderStatus),
    amount,
    currency,
    cardMasked,
    message,
    httpReply: 'OK',
    httpStatus: 200,
    raw: { ...data },
  };
}

/** Inecobank Payment Gateway v1.3 REST API client. */
export class InecoClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly transactionMode: 'sale' | 'preauth';
  private readonly requestFormat: 'json' | 'form';
  private readonly sessionTimeoutSec: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: InecoConfig) {
    this.baseUrl = normalizeHttpsBaseUrl(config.baseUrl ?? INECO_DEFAULT_BASE_URL, 'Inecobank');
    this.username = config.username.trim();
    this.password = config.password;
    this.transactionMode = config.transactionMode === 'preauth' ? 'preauth' : 'sale';
    this.requestFormat = config.requestFormat === 'form' ? 'form' : 'json';
    this.sessionTimeoutSec = Math.max(60, Math.min(7200, Math.trunc(config.sessionTimeoutSec ?? 1200)));
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.fetchImpl = resolveFetch(config.fetch);
  }

  private isConfigured(): boolean {
    return this.username !== '' && this.password !== '';
  }

  private post(endpoint: string, params: Record<string, string | number>) {
    const isForm = this.requestFormat === 'form';
    const body = isForm
      ? new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()
      : JSON.stringify(params);

    return requestJson(
      this.fetchImpl,
      `${this.baseUrl}${endpoint}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': isForm
            ? 'application/x-www-form-urlencoded; charset=UTF-8'
            : 'application/json; charset=UTF-8',
        },
        body,
        timeoutMs: this.timeoutMs,
      },
      'Inecobank',
    );
  }

  /** Register an order via `/register.do` or `/registerPreAuth.do` and receive hosted `formUrl`. */
  async registerOrder(input: InecoRegisterOrderInput): Promise<RedirectCheckoutResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'Inecobank credentials (username and password) are incomplete.',
      };
    }

    const alpha = normalizeCurrency(input.currency);
    const currencyIso = alpha ? toNumericCurrency(alpha) : null;
    if (!alpha || !currencyIso) {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        message: `Currency "${input.currency}" is not supported by Inecobank.`,
      };
    }

    const minorAmount = toMinorUnits(input.amount, alpha);
    if (minorAmount === null || minorAmount <= 0) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        message: 'Payment amount must be greater than zero.',
      };
    }

    const isPreauth = (input.transactionMode ?? this.transactionMode) === 'preauth';
    const rawOrderNum = String(input.orderNumber).trim();
    const orderNumber = rawOrderNum.length > 24 ? rawOrderNum.slice(-24) : rawOrderNum;
    const timeout = Math.max(60, Math.min(7200, Math.trunc(input.sessionTimeoutSec ?? this.sessionTimeoutSec)));

    const body: Record<string, string | number> = {
      userName: this.username,
      password: this.password,
      orderNumber,
      amount: String(minorAmount),
      currency: currencyIso,
      returnUrl: input.returnUrl,
      description: cleanDescription(input.description ?? `Order #${orderNumber}`, 250),
      language: mapInecoLanguage(input.language),
      pageView: 'DESKTOP',
      sessionTimeoutSecs: String(timeout),
    };

    if (input.email && input.email.trim() !== '') {
      body.email = input.email.trim();
    }

    const resp = await this.post(isPreauth ? '/registerPreAuth.do' : '/register.do', body);
    if (!resp.ok) {
      return { ok: false, code: 'HTTP_ERROR', message: resp.error };
    }

    const data = resp.data;
    const hasErrorCode =
      (data.errorCode !== undefined && data.errorCode !== null) ||
      (data.ErrorCode !== undefined && data.ErrorCode !== null);
    const ecStr = readStr(data, 'errorCode', 'ErrorCode');
    const errorMessage = readStr(data, 'errorMessage', 'ErrorMessage');
    const pgOrderId = readStr(data, 'orderId');
    const formUrl = readStr(data, 'formUrl');

    if ((hasErrorCode && ecStr !== '0') || pgOrderId === '' || formUrl === '') {
      return {
        ok: false,
        code: ecStr || 'REGISTER_FAILED',
        message: `Inecobank registration failed: ${errorMessage || `errorCode ${ecStr || 'missing'}`}`,
        raw: data,
      };
    }

    if (!isSafeHttpsRedirectUrl(formUrl)) {
      return {
        ok: false,
        code: 'INVALID_REDIRECT_URL',
        message: 'Inecobank returned a non-HTTPS or invalid formUrl.',
        raw: data,
      };
    }

    return {
      ok: true,
      redirectUrl: formUrl,
      gatewayOrderId: orderNumber,
      paymentId: pgOrderId,
      trtype: isPreauth ? '0' : '1',
      raw: data,
    };
  }

  /** Query authoritative order status via `/getOrderStatusExtended.do`. */
  async getOrderStatus(lookup: { orderId?: string; orderNumber?: string }): Promise<PaymentStatusResult> {
    const pgOrderId = (lookup.orderId ?? '').trim();
    const orderNumber = (lookup.orderNumber ?? '').trim();

    if (!this.isConfigured()) {
      return makeFailedStatus({ status: 'rejected', message: 'Inecobank credentials are incomplete.' });
    }
    if (pgOrderId === '' && orderNumber === '') {
      return makeFailedStatus({
        status: 'rejected',
        message: 'Missing Inecobank orderId or orderNumber for status lookup.',
      });
    }

    const body: Record<string, string | number> = {
      userName: this.username,
      password: this.password,
    };
    if (pgOrderId !== '') {
      body.orderId = pgOrderId;
    } else {
      body.orderNumber = orderNumber;
    }

    const resp = await this.post('/getOrderStatusExtended.do', body);
    if (!resp.ok) {
      return makeFailedStatus({ gatewayOrderId: orderNumber, paymentId: pgOrderId, message: resp.error });
    }

    return parseInecoOrderStatus(resp.data, pgOrderId, orderNumber);
  }

  /** Verify an incoming Inecobank return/callback payload via authoritative `getOrderStatusExtended.do`. */
  async verifyCallback(payload: Readonly<Record<string, unknown>>): Promise<PaymentStatusResult> {
    const pgOrderId = readStr(payload, 'orderId', 'mdOrder', 'orderid', 'OrderId');
    const orderNumber = readStr(payload, 'orderNumber', 'ordernumber');
    return this.getOrderStatus({ orderId: pgOrderId, orderNumber });
  }

  /** Capture a pre-authorized payment (`/deposit.do`). */
  async deposit(
    orderId: string,
    amount: number,
    options?: { gatewayOrderId?: string; currency?: CurrencyAlpha | string },
  ): Promise<PaymentStatusResult> {
    const pgOrderId = orderId.trim();
    const minorAmount = toMinorUnits(amount, options?.currency ?? 'AMD');
    if (!this.isConfigured() || pgOrderId === '' || minorAmount === null || minorAmount <= 0) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: 'Invalid Inecobank credentials, orderId, or deposit amount.',
      });
    }

    const resp = await this.post('/deposit.do', {
      userName: this.username,
      password: this.password,
      orderId: pgOrderId,
      amount: String(minorAmount),
    });

    if (!resp.ok) {
      return makeFailedStatus({ gatewayOrderId: options?.gatewayOrderId ?? '', paymentId: pgOrderId, message: resp.error });
    }

    const ec = readStr(resp.data, 'errorCode', 'ErrorCode');
    const em = readStr(resp.data, 'errorMessage', 'ErrorMessage');
    const approved = ec === '0';

    return {
      verified: approved,
      status: approved ? 'completed' : 'failed',
      gatewayOrderId: options?.gatewayOrderId ?? '',
      paymentId: pgOrderId,
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: ec,
      amount: Number(amount.toFixed(2)),
      currency: options?.currency ? normalizeCurrency(options.currency) : null,
      cardMasked: '',
      message: em || (approved ? 'Pre-authorization deposited.' : `Inecobank deposit failed (${ec}).`),
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }

  /** Reverse an uncaptured pre-authorization (`/reverse.do`). */
  async reverse(
    orderId: string,
    options?: { amount?: number; gatewayOrderId?: string; currency?: CurrencyAlpha | string },
  ): Promise<PaymentStatusResult> {
    return this.reverseOrRefund('/reverse.do', orderId, options?.amount, options);
  }

  /** Refund a deposited payment (`/refund.do`). */
  async refund(
    orderId: string,
    amount: number,
    options?: { gatewayOrderId?: string; currency?: CurrencyAlpha | string },
  ): Promise<PaymentStatusResult> {
    return this.reverseOrRefund('/refund.do', orderId, amount, options);
  }

  private async reverseOrRefund(
    endpoint: '/reverse.do' | '/refund.do',
    orderId: string,
    amount: number | undefined,
    options?: { gatewayOrderId?: string; currency?: CurrencyAlpha | string },
  ): Promise<PaymentStatusResult> {
    const pgOrderId = orderId.trim();
    if (!this.isConfigured() || pgOrderId === '') {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: `Invalid Inecobank credentials or orderId for ${endpoint}.`,
      });
    }

    const body: Record<string, string | number> = {
      userName: this.username,
      password: this.password,
      orderId: pgOrderId,
    };

    if (amount !== undefined) {
      const minorAmount = toMinorUnits(amount, options?.currency ?? 'AMD');
      if (minorAmount === null || minorAmount <= 0) {
        return makeFailedStatus({
          gatewayOrderId: options?.gatewayOrderId ?? '',
          paymentId: pgOrderId,
          message: 'Refund/reversal amount must be greater than zero.',
        });
      }
      body.amount = String(minorAmount);
    } else if (endpoint === '/refund.do') {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: 'Refund amount is required for /refund.do.',
      });
    }

    const resp = await this.post(endpoint, body);
    if (!resp.ok) {
      return makeFailedStatus({ gatewayOrderId: options?.gatewayOrderId ?? '', paymentId: pgOrderId, message: resp.error });
    }

    const ec = readStr(resp.data, 'errorCode', 'ErrorCode');
    const em = readStr(resp.data, 'errorMessage', 'ErrorMessage');
    const approved = ec === '0';

    return {
      verified: approved,
      status: approved ? 'refunded' : 'failed',
      gatewayOrderId: options?.gatewayOrderId ?? '',
      paymentId: pgOrderId,
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: ec,
      amount: amount !== undefined ? Number(amount.toFixed(2)) : null,
      currency: options?.currency ? normalizeCurrency(options.currency) : null,
      cardMasked: '',
      message: em || (approved ? 'Operation succeeded.' : `Inecobank ${endpoint} failed (${ec}).`),
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }
}
