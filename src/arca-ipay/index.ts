import { normalizeCurrency, toMinorUnits, toNumericCurrency, type CurrencyAlpha } from '../currency.js';
import type { FetchLike } from '../hdm/types.js';
import {
  appendQueryParams,
  cleanDescription,
  isSafeHttpsRedirectUrl,
  normalizeHttpsBaseUrl,
  requestJson,
  resolveFetch,
} from '../internal/http-crypto.js';
import {
  makeFailedStatus,
  type GatewayEnvironment,
  type GatewayLanguage,
  type PaymentStatusResult,
  type PaymentTransactionStatus,
  type RedirectCheckoutResult,
} from '../payments/types.js';

export const ARCA_DEFAULT_TEST_URL = 'https://ipaytest.arca.am:8445/payment/rest';
export const ARCA_DEFAULT_LIVE_URL = 'https://ipay.arca.am/payment/rest';
export const ARCA_SUPPORTED_CURRENCIES = Object.freeze(['AMD', 'USD', 'EUR', 'RUB'] as const);

export type ArcaBankSlug = 'araratbank' | 'conversebank' | 'armeconombank' | 'arca';

export const ARCA_BANKS: Readonly<Record<ArcaBankSlug, { name: string; testBaseUrl: string; liveBaseUrl: string }>> =
  Object.freeze({
    araratbank: {
      name: 'AraratBank',
      testBaseUrl: ARCA_DEFAULT_TEST_URL,
      liveBaseUrl: ARCA_DEFAULT_LIVE_URL,
    },
    conversebank: {
      name: 'Converse Bank',
      testBaseUrl: ARCA_DEFAULT_TEST_URL,
      liveBaseUrl: ARCA_DEFAULT_LIVE_URL,
    },
    armeconombank: {
      name: 'ArmEconomBank',
      testBaseUrl: ARCA_DEFAULT_TEST_URL,
      liveBaseUrl: ARCA_DEFAULT_LIVE_URL,
    },
    arca: {
      name: 'ArCa / BPC IPay',
      testBaseUrl: ARCA_DEFAULT_TEST_URL,
      liveBaseUrl: ARCA_DEFAULT_LIVE_URL,
    },
  });

export interface ArcaTerminalCredentials {
  username: string;
  password: string;
}

export interface ArcaIpayConfig {
  /** Default BPC IPay API userName (used for AMD or any currency without an override). */
  username: string;
  /** Default BPC IPay API password. */
  password: string;
  /** Optional per-currency terminal credentials (common for Armenian banks with separate USD/EUR/RUB terminals). */
  currencyCredentials?: Partial<Record<CurrencyAlpha, ArcaTerminalCredentials>>;
  /** Optional acquiring bank label ('araratbank' | 'conversebank' | 'armeconombank' | 'arca'). */
  bank?: ArcaBankSlug;
  /** 'test' (default) or 'live'. */
  environment?: GatewayEnvironment;
  /** Override REST base URL (defaults to ipaytest.arca.am:8445 or ipay.arca.am). */
  baseUrl?: string;
  /** 'sale' (register.do, default) or 'preauth' (registerPreAuth.do). */
  transactionMode?: 'sale' | 'preauth';
  /** Send `jsonParams={"FORCE_3DS2":"true"}` (default true). */
  force3ds2?: boolean;
  /** Session timeout in seconds (60..7200, default 1200). */
  sessionTimeoutSec?: number;
  /** HTTP request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for unit tests). */
  fetch?: FetchLike;
}

export interface ArcaRegisterOrderInput {
  /** Unique merchant orderNumber (max 32 chars). */
  orderNumber: string | number;
  /** Payment amount in major units (converted to minor units * 100). */
  amount: number;
  /** ISO 4217 currency ('AMD' | 'USD' | 'EUR' | 'RUB'). */
  currency: CurrencyAlpha | string;
  /** Success return URL. */
  returnUrl: string;
  /** Optional explicit failure return URL (defaults to `returnUrl` with `?status=fail`). */
  failUrl?: string;
  /** Order description (max 250 chars). */
  description?: string;
  /** Checkout UI language ('hy' | 'en' | 'ru'). */
  language?: GatewayLanguage | string;
  /** Override transaction mode ('sale' | 'preauth'). */
  transactionMode?: 'sale' | 'preauth';
  /** Override FORCE_3DS2 flag. */
  force3ds2?: boolean;
  /** Override session timeout in seconds (60..7200). */
  sessionTimeoutSec?: number;
}

const ARCA_STATUS_LABELS: Readonly<Record<number, string>> = Object.freeze({
  0: 'Order registered, not paid',
  1: 'Pre-authorized (amount held)',
  2: 'Deposited (completed)',
  3: 'Authorization reversed',
  4: 'Refunded',
  5: 'Authorization initiated via ACS',
  6: 'Authorization declined',
});

function mapArcaLanguage(lang?: string): 'hy' | 'en' | 'ru' {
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

/** Parse an ArCa / BPC IPay `getOrderStatusExtended.do` JSON response into a normalized {@link PaymentStatusResult}. */
export function parseArcaOrderStatus(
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
  const actionCode = readStr(data, 'actionCode', 'SvfeResponse');
  const actionDesc = readStr(data, 'actionCodeDescription');
  const orderNumber = readStr(data, 'orderNumber', 'OrderNumber') || fallbackOrderNumber;
  const rrn = readStr(data, 'authRefNum');

  const cardInfoRaw = data.cardAuthInfo;
  const cardInfo =
    typeof cardInfoRaw === 'object' && cardInfoRaw !== null && !Array.isArray(cardInfoRaw)
      ? (cardInfoRaw as Record<string, unknown>)
      : {};
  const cardMasked = readStr(cardInfo, 'pan', 'maskedPan') || readStr(data, 'Pan');
  const approvalCode = readStr(cardInfo, 'approvalCode') || readStr(data, 'approvalCode');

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
  } else if (data.Amount !== undefined && data.Amount !== null) {
    rawAmount = data.Amount;
  }

  const parsedMinor = rawAmount !== null ? Number(rawAmount) : Number.NaN;
  const amount = Number.isFinite(parsedMinor) ? Number((parsedMinor / 100).toFixed(2)) : null;
  const rawCurr = readStr(data, 'currency', 'currencyCode');
  const currency = rawCurr !== '' ? normalizeCurrency(rawCurr) : null;

  if (ec !== '0') {
    return makeFailedStatus({
      gatewayOrderId: orderNumber,
      paymentId: pgOrderId,
      actionCode,
      responseCode: ec,
      message:
        ec === ''
          ? em || actionDesc || 'BPC IPay status response did not include an errorCode field.'
          : em || actionDesc || `BPC IPay error code ${ec}.`,
      raw: { ...data },
    });
  }

  if (orderStatus < 0) {
    return makeFailedStatus({
      gatewayOrderId: orderNumber,
      paymentId: pgOrderId,
      message: 'BPC IPay status response did not include an orderStatus field.',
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

  const label = em || ARCA_STATUS_LABELS[orderStatus] || `OrderStatus ${orderStatus}`;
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

/** ArCa / BPC IPay REST API client (AraratBank, Converse Bank, ArmEconomBank). */
export class ArcaIpayClient {
  private readonly bankName: string;
  private readonly baseUrl: string;
  private readonly defaultCredentials: ArcaTerminalCredentials;
  private readonly currencyCredentials: Partial<Record<CurrencyAlpha, ArcaTerminalCredentials>>;
  private readonly transactionMode: 'sale' | 'preauth';
  private readonly force3ds2: boolean;
  private readonly sessionTimeoutSec: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: ArcaIpayConfig) {
    const bank = ARCA_BANKS[config.bank ?? 'arca'];
    this.bankName = bank.name;
    const env = config.environment ?? 'test';
    const defaultUrl = env === 'live' ? bank.liveBaseUrl : bank.testBaseUrl;
    this.baseUrl = normalizeHttpsBaseUrl(config.baseUrl ?? defaultUrl, this.bankName);
    this.defaultCredentials = {
      username: config.username.trim(),
      password: config.password,
    };
    this.currencyCredentials = config.currencyCredentials ?? {};
    this.transactionMode = config.transactionMode === 'preauth' ? 'preauth' : 'sale';
    this.force3ds2 = config.force3ds2 ?? true;
    this.sessionTimeoutSec = Math.max(60, Math.min(7200, Math.trunc(config.sessionTimeoutSec ?? 1200)));
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.fetchImpl = resolveFetch(config.fetch);
  }

  /** Resolve terminal credentials for a specific currency (falling back to default terminal). */
  resolveCredentials(currency?: CurrencyAlpha | string): ArcaTerminalCredentials {
    const alpha = currency ? normalizeCurrency(currency) : null;
    if (alpha && this.currencyCredentials[alpha]) {
      const override = this.currencyCredentials[alpha]!;
      if (override.username.trim() !== '' && override.password !== '') {
        return { username: override.username.trim(), password: override.password };
      }
    }
    return this.defaultCredentials;
  }

  private postForm(endpoint: string, params: Record<string, string>) {
    return requestJson(
      this.fetchImpl,
      `${this.baseUrl}${endpoint}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams(params).toString(),
        timeoutMs: this.timeoutMs,
      },
      this.bankName,
    );
  }

  /** Register an order via `/register.do` or `/registerPreAuth.do` and receive hosted `formUrl`. */
  async registerOrder(input: ArcaRegisterOrderInput): Promise<RedirectCheckoutResult> {
    const alpha = normalizeCurrency(input.currency);
    const currencyIso = alpha ? toNumericCurrency(alpha) : null;
    if (!alpha || !currencyIso) {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        message: `Currency "${input.currency}" is not supported by ${this.bankName}.`,
      };
    }

    const creds = this.resolveCredentials(alpha);
    if (creds.username === '' || creds.password === '') {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        message: `${this.bankName} credentials are incomplete for ${alpha}.`,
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
    const orderNumber = String(input.orderNumber).trim().slice(0, 32);
    const timeout = Math.max(60, Math.min(7200, Math.trunc(input.sessionTimeoutSec ?? this.sessionTimeoutSec)));
    const failUrl = input.failUrl ?? appendQueryParams(input.returnUrl, { status: 'fail' });

    const params: Record<string, string> = {
      userName: creds.username,
      password: creds.password,
      orderNumber,
      amount: String(minorAmount),
      currency: currencyIso,
      returnUrl: input.returnUrl,
      failUrl,
      description: cleanDescription(input.description ?? `Order #${orderNumber}`, 250),
      language: mapArcaLanguage(input.language),
      pageView: 'DESKTOP',
      sessionTimeoutSecs: String(timeout),
    };

    if (input.force3ds2 ?? this.force3ds2) {
      params.jsonParams = JSON.stringify({ FORCE_3DS2: 'true' });
    }

    const resp = await this.postForm(isPreauth ? '/registerPreAuth.do' : '/register.do', params);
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
        message: `${this.bankName} order registration failed: ${errorMessage || `errorCode ${ecStr || 'missing'}`}`,
        raw: data,
      };
    }

    if (!isSafeHttpsRedirectUrl(formUrl)) {
      return {
        ok: false,
        code: 'INVALID_REDIRECT_URL',
        message: `${this.bankName} returned a non-HTTPS or invalid formUrl.`,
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
  async getOrderStatus(lookup: {
    orderId?: string;
    orderNumber?: string;
    currency?: CurrencyAlpha | string;
  }): Promise<PaymentStatusResult> {
    const pgOrderId = (lookup.orderId ?? '').trim();
    const orderNumber = (lookup.orderNumber ?? '').trim();
    const creds = this.resolveCredentials(lookup.currency);

    if (creds.username === '' || creds.password === '') {
      return makeFailedStatus({ status: 'rejected', message: `${this.bankName} credentials are incomplete.` });
    }
    if (pgOrderId === '' && orderNumber === '') {
      return makeFailedStatus({
        status: 'rejected',
        message: `Missing ${this.bankName} orderId or orderNumber for status lookup.`,
      });
    }

    const params: Record<string, string> = {
      userName: creds.username,
      password: creds.password,
    };
    if (pgOrderId !== '') {
      params.orderId = pgOrderId;
    } else {
      params.orderNumber = orderNumber;
    }

    const resp = await this.postForm('/getOrderStatusExtended.do', params);
    if (!resp.ok) {
      return makeFailedStatus({ gatewayOrderId: orderNumber, paymentId: pgOrderId, message: resp.error });
    }

    return parseArcaOrderStatus(resp.data, pgOrderId, orderNumber);
  }

  /** Verify an incoming BPC IPay return/callback payload via authoritative `getOrderStatusExtended.do`. */
  async verifyCallback(
    payload: Readonly<Record<string, unknown>>,
    currency?: CurrencyAlpha | string,
  ): Promise<PaymentStatusResult> {
    const pgOrderId = readStr(payload, 'orderId', 'mdOrder', 'orderid', 'OrderId');
    const orderNumber = readStr(payload, 'orderNumber', 'OrderNumber', 'ordernumber');
    return this.getOrderStatus({ orderId: pgOrderId, orderNumber, currency });
  }

  /** Capture a pre-authorized payment (`/deposit.do`). */
  async deposit(
    orderId: string,
    amount: number,
    options?: { gatewayOrderId?: string; currency?: CurrencyAlpha | string },
  ): Promise<PaymentStatusResult> {
    const pgOrderId = orderId.trim();
    const creds = this.resolveCredentials(options?.currency);
    const minorAmount = toMinorUnits(amount, options?.currency ?? 'AMD');
    if (creds.username === '' || creds.password === '' || pgOrderId === '' || minorAmount === null || minorAmount <= 0) {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: `Invalid ${this.bankName} credentials, orderId, or deposit amount.`,
      });
    }

    const resp = await this.postForm('/deposit.do', {
      userName: creds.username,
      password: creds.password,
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
      message: em || (approved ? 'Pre-authorization deposited.' : `${this.bankName} deposit failed (${ec}).`),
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
    const creds = this.resolveCredentials(options?.currency);
    if (creds.username === '' || creds.password === '' || pgOrderId === '') {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: `Invalid ${this.bankName} credentials or orderId for ${endpoint}.`,
      });
    }

    const params: Record<string, string> = {
      userName: creds.username,
      password: creds.password,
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
      params.amount = String(minorAmount);
    } else if (endpoint === '/refund.do') {
      return makeFailedStatus({
        gatewayOrderId: options?.gatewayOrderId ?? '',
        paymentId: pgOrderId,
        message: 'Refund amount is required for /refund.do.',
      });
    }

    const resp = await this.postForm(endpoint, params);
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
      message: em || (approved ? 'Operation succeeded.' : `${this.bankName} ${endpoint} failed (${ec}).`),
      httpReply: approved ? 'OK' : 'ERROR',
      httpStatus: approved ? 200 : 400,
      raw: resp.data,
    };
  }
}
