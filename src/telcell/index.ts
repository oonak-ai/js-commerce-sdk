import { AMD_SYMBOL, formatDecimal, normalizeCurrency } from '../currency.js';
import { cleanDescription, normalizeHttpsBaseUrl, timingSafeEqualAscii, utf8ToBase64 } from '../internal/http-crypto.js';
import { md5Hex } from '../internal/md5.js';
import {
  makeFailedStatus,
  type FormPostCheckoutResult,
  type GatewayLanguage,
  type PaymentStatusResult,
  type PaymentTransactionStatus,
} from '../payments/types.js';

export const TELCELL_DEFAULT_URL = 'https://telcellmoney.am/invoices';
export const TELCELL_CURRENCY_SYMBOL = AMD_SYMBOL;
export const TELCELL_SUPPORTED_CURRENCIES = Object.freeze(['AMD'] as const);

export interface TelcellConfig {
  /** Merchant issuer email registered with Telcell. */
  issuer: string;
  /** Secret shop_key issued by Telcell Business. */
  shopKey: string;
  /** Invoice validity period in days (1..30, default 1). */
  validDays?: number;
  /** Override Telcell PostInvoice URL (defaults to https://telcellmoney.am/invoices). */
  gatewayUrl?: string;
}

export interface TelcellCheckoutInput {
  /** Unique merchant order ID (will be Base64-encoded into `issuer_id`). */
  issuerId: string | number;
  /** Invoice amount in AMD (> 0). */
  amount: number;
  /** Currency (must be AMD). */
  currency?: string;
  /** Product / order description (max 200 chars, Base64-encoded into `product`). */
  description?: string;
  /** Checkout UI language ('hy' | 'en' | 'ru'). */
  language?: GatewayLanguage | string;
  /** Override valid_days (1..30). */
  validDays?: number;
}

function mapTelcellLanguage(lang?: string): 'am' | 'en' | 'ru' {
  const short = (lang ?? 'en').trim().toLowerCase().slice(0, 2);
  if (short === 'hy' || short === 'am') return 'am';
  if (short === 'ru') return 'ru';
  return 'en';
}

/**
 * Compute outbound Telcell `security_code` (lowercase 32-char MD5):
 * `md5(shop_key + issuer + currency + price + base64(product) + base64(issuer_id) + valid_days)`
 */
export function computeTelcellRequestCode(params: {
  shopKey: string;
  issuer: string;
  currency: string;
  price: string;
  productBase64: string;
  issuerIdBase64: string;
  validDays: string;
}): string {
  const cleanedKey = params.shopKey.trim();
  if (cleanedKey === '') {
    throw new Error('Telcell shopKey must not be empty.');
  }
  return md5Hex(
    cleanedKey +
      params.issuer.trim() +
      params.currency +
      params.price +
      params.productBase64 +
      params.issuerIdBase64 +
      params.validDays,
  );
}

/**
 * Compute Telcell callback `checksum` (lowercase 32-char MD5):
 * `md5(shop_key + invoice + issuer_id + payment_id + currency + sum + time + status)`
 */
export function computeTelcellCallbackChecksum(params: {
  shopKey: string;
  invoice: string;
  issuerId: string;
  paymentId: string;
  currency: string;
  sum: string;
  time: string;
  status: string;
}): string {
  const cleanedKey = params.shopKey.trim();
  if (cleanedKey === '') {
    throw new Error('Telcell shopKey must not be empty.');
  }
  return md5Hex(
    cleanedKey +
      params.invoice +
      params.issuerId +
      params.paymentId +
      params.currency +
      params.sum +
      params.time +
      params.status,
  );
}

/** Timing-safe verification of incoming Telcell callback `checksum`. */
export function verifyTelcellCallbackChecksum(
  payload: Readonly<Record<string, unknown>>,
  shopKey: string,
): boolean {
  if (shopKey.trim() === '') return false;
  const received = typeof payload.checksum === 'string' ? payload.checksum.trim().toLowerCase() : '';
  if (received === '' || !/^[0-9a-f]{32}$/.test(received)) return false;

  const str = (key: string) => (payload[key] !== undefined && payload[key] !== null ? String(payload[key]) : '');
  const expected = computeTelcellCallbackChecksum({
    shopKey,
    invoice: str('invoice'),
    issuerId: str('issuer_id'),
    paymentId: str('payment_id'),
    currency: str('currency'),
    sum: str('sum'),
    time: str('time'),
    status: str('status'),
  });

  return timingSafeEqualAscii(expected.toLowerCase(), received);
}

/** Build a signed Telcell Wallet `PostInvoice` HTML POST form payload. */
export function buildTelcellCheckoutForm(
  config: TelcellConfig,
  input: TelcellCheckoutInput,
): FormPostCheckoutResult {
  const issuer = config.issuer.trim();
  const shopKey = config.shopKey.trim();
  if (issuer === '' || shopKey === '') {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'Telcell Wallet credentials (issuer and shopKey) are required.',
    };
  }

  const currency = normalizeCurrency(input.currency ?? 'AMD');
  if (currency !== 'AMD') {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      message: `Telcell Wallet only supports AMD currency (received "${input.currency ?? ''}").`,
    };
  }

  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Payment amount must be greater than zero.',
    };
  }

  const gatewayUrl = normalizeHttpsBaseUrl(config.gatewayUrl ?? TELCELL_DEFAULT_URL, 'Telcell');
  const issuerIdRaw = String(input.issuerId).trim();
  const price = Number.isInteger(input.amount) ? String(input.amount) : formatDecimal(input.amount, 2);
  const productBase64 = utf8ToBase64(cleanDescription(input.description ?? `Order #${issuerIdRaw}`, 200));
  const issuerIdBase64 = utf8ToBase64(issuerIdRaw);
  const validDays = String(Math.max(1, Math.min(30, Math.trunc(input.validDays ?? config.validDays ?? 1))));
  const lang = mapTelcellLanguage(input.language);

  const securityCode = computeTelcellRequestCode({
    shopKey,
    issuer,
    currency: TELCELL_CURRENCY_SYMBOL,
    price,
    productBase64,
    issuerIdBase64,
    validDays,
  });

  return {
    ok: true,
    formAction: gatewayUrl,
    gatewayOrderId: issuerIdRaw,
    formFields: {
      action: 'PostInvoice',
      issuer,
      currency: TELCELL_CURRENCY_SYMBOL,
      price,
      product: productBase64,
      issuer_id: issuerIdBase64,
      valid_days: validDays,
      lang,
      security_code: securityCode,
    },
  };
}

const ALLOWED_TELCELL_FIELDS = [
  'invoice',
  'issuer_id',
  'payment_id',
  'buyer',
  'currency',
  'sum',
  'time',
  'status',
  'checksum',
] as const;

function pickTelcellFields(payload: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_TELCELL_FIELDS) {
    const v = payload[key];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v).trim();
    }
  }
  return out;
}

/** Verify a Telcell Wallet server callback or handle an unsigned browser return. */
export function verifyTelcellCallback(
  config: TelcellConfig,
  payload: Readonly<Record<string, unknown>>,
  context: 'callback' | 'return' = 'callback',
): PaymentStatusResult {
  const issuer = config.issuer.trim();
  const shopKey = config.shopKey.trim();
  const safeRaw = pickTelcellFields(payload);

  if (issuer === '' || shopKey === '') {
    return makeFailedStatus({
      status: 'rejected',
      message: 'Telcell Wallet credentials are not configured.',
      raw: safeRaw,
    });
  }

  if (context === 'return' && (!safeRaw.checksum || safeRaw.checksum === '')) {
    return {
      verified: false,
      status: 'pending',
      gatewayOrderId: safeRaw.issuer_id ?? '',
      paymentId: '',
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: '',
      amount: null,
      currency: null,
      cardMasked: '',
      message: 'Waiting for Telcell Wallet payment confirmation.',
      httpReply: 'OK',
      httpStatus: 200,
      raw: safeRaw,
    };
  }

  for (const field of ['invoice', 'issuer_id', 'status', 'checksum'] as const) {
    if (!safeRaw[field] || safeRaw[field] === '') {
      return makeFailedStatus({
        status: 'rejected',
        message: `Missing required Telcell callback field: ${field}.`,
        raw: safeRaw,
      });
    }
  }

  if (!verifyTelcellCallbackChecksum(payload, shopKey)) {
    return makeFailedStatus({
      status: 'rejected',
      gatewayOrderId: safeRaw.issuer_id!,
      paymentId: safeRaw.invoice!,
      message: 'Invalid Telcell callback checksum.',
      raw: safeRaw,
    });
  }

  const rawStatus = safeRaw.status!.toUpperCase();
  const invoice = safeRaw.invoice!;
  const issuerId = safeRaw.issuer_id!;
  const paymentId = safeRaw.payment_id ?? '';
  const buyer = safeRaw.buyer ?? '';
  const rawSum = (safeRaw.sum ?? '').replace(/ /g, '').replace(/,/g, '.');
  const sum = rawSum !== '' && Number.isFinite(Number(rawSum)) ? Number(rawSum) : null;

  const rawCurrency = safeRaw.currency ?? '';
  const upperCurrency = rawCurrency.toUpperCase();
  const currency =
    upperCurrency === '051' || upperCurrency === 'AMD' || rawCurrency === TELCELL_CURRENCY_SYMBOL
      ? 'AMD'
      : upperCurrency !== ''
        ? upperCurrency
        : null;

  let status: PaymentTransactionStatus;
  let message: string;
  if (rawStatus === 'PAID') {
    if (sum === null || sum <= 0) {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: issuerId,
        paymentId: invoice,
        message: 'Telcell PAID callback is missing a valid payment amount (sum).',
        raw: safeRaw,
      });
    }
    status = 'completed';
    message = `Telcell invoice #${invoice} paid (Payment ID: ${paymentId}).`;
  } else if (rawStatus === 'NEW') {
    status = 'pending';
    message = `Telcell invoice #${invoice} created and awaiting payment.`;
  } else {
    status = 'failed';
    message = `Telcell invoice #${invoice} status: ${rawStatus}.`;
  }

  return {
    verified: true,
    status,
    gatewayOrderId: issuerId,
    paymentId: invoice,
    rrn: paymentId,
    approvalCode: '',
    actionCode: '',
    responseCode: rawStatus,
    amount: sum,
    currency,
    cardMasked: buyer !== '' ? `Telcell ${buyer}` : '',
    message,
    httpReply: 'OK',
    httpStatus: 200,
    raw: safeRaw,
  };
}
