import { formatDecimal, isSupportedCurrency, normalizeCurrency } from '../currency.js';
import { normalizeHttpsBaseUrl } from '../internal/http-crypto.js';
import {
  AUTH_REQUEST_FIELDS,
  generateNonce,
  RESPONSE_FIELDS,
  signFields,
  utcTimestamp,
  verifyFields,
} from './signer.js';
import type {
  AcbaWay4CallbackResult,
  AcbaWay4CheckoutInput,
  AcbaWay4CheckoutResult,
  AcbaWay4Config,
} from './types.js';

export const DEFAULT_TEST_URL = 'https://mpi-test.acba.am:8443/cgi-bin/cgi_link';
export const DEFAULT_LIVE_URL = 'https://mpi.acba.am/cgi-bin/cgi_link';
export const SUPPORTED_CURRENCIES = Object.freeze(['AMD', 'USD', 'EUR', 'RUB'] as const);

export const TRTYPE_PREAUTH = '0' as const;
export const TRTYPE_SALE = '1' as const;
export const TRTYPE_COMPLETION = '21' as const;
export const TRTYPE_REVERSAL = '24' as const;

export const ALLOWED_M_INFO_KEYS = Object.freeze([
  'browserLanguage',
  'browserColorDepth',
  'browserScreenHeight',
  'browserScreenWidth',
  'browserTZ',
  'browserUserAgent',
  'browserIP',
  'browserAcceptHeader',
  'browserJavaEnabled',
  'browserJavascriptEnabled',
  'billAddrCity',
  'billAddrCountry',
  'billAddrLine1',
  'billAddrLine2',
  'billAddrPostCode',
  'billAddrState',
  'shipAddrCity',
  'shipAddrCountry',
  'shipAddrLine1',
  'shipAddrLine2',
  'shipAddrPostCode',
  'shipAddrState',
] as const);

function truncateAsciiSafe(value: string, maxLen: number): string {
  return value
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return globalThis.btoa(binary);
}

function mapLanguage(language: string): string {
  const lower = language.trim().toLowerCase().slice(0, 2);
  if (lower === 'hy' || lower === 'am') return 'hy';
  if (lower === 'ru') return 'ru';
  return 'en';
}

function buildMInfo(extra?: AcbaWay4CheckoutInput['extra']): string {
  if (!extra) return '';
  const info: Record<string, string> = {};
  for (const key of ALLOWED_M_INFO_KEYS) {
    const val = extra[key];
    if (val === null || val === undefined) continue;
    const str = String(val).trim();
    if (str !== '') {
      info[key] = str;
    }
  }
  if (Object.keys(info).length === 0) return '';
  return encodeBase64Utf8(JSON.stringify(info));
}

function resolveGatewayUrl(config: AcbaWay4Config): string {
  const explicit = (config.gatewayUrl ?? '').trim();
  const target = explicit !== '' ? explicit : config.environment === 'live' ? DEFAULT_LIVE_URL : DEFAULT_TEST_URL;
  return normalizeHttpsBaseUrl(target, 'ACBA WAY4');
}

/** Build a signed ACBA WAY4 checkout POST payload (`formAction` + `formFields`). */
export async function buildCheckoutForm(
  config: AcbaWay4Config,
  input: AcbaWay4CheckoutInput,
): Promise<AcbaWay4CheckoutResult> {
  const merchantId = config.merchantId.trim();
  const terminalId = config.terminalId.trim();
  const secretKey = config.secretKey.trim();

  if (merchantId === '' || terminalId === '' || secretKey === '') {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'ACBA Bank WAY4 credentials are incomplete for the selected environment.',
    };
  }

  if (merchantId.length > 15 || terminalId.length > 8) {
    return {
      ok: false,
      code: 'INVALID_CONFIGURATION',
      message: 'ACBA Bank WAY4 merchantId must be <= 15 chars and terminalId <= 8 chars.',
    };
  }

  const gatewayUrl = resolveGatewayUrl(config);

  if (!isSupportedCurrency(input.currency, SUPPORTED_CURRENCIES)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      message: `Currency ${input.currency} is not supported by ACBA Bank WAY4.`,
    };
  }

  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Payment amount must be greater than zero.',
    };
  }

  const formattedAmount = formatDecimal(input.amount, 2);
  if (formattedAmount.length > 12) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Payment amount exceeds ACBA WAY4 12-character AMOUNT limit.',
    };
  }

  let orderNum = String(input.orderId).replace(/\D+/g, '');
  if (orderNum === '') {
    return {
      ok: false,
      code: 'INVALID_ORDER_ID',
      message: 'ACBA WAY4 orderId must contain at least one digit.',
    };
  }
  if (orderNum.length > 32) {
    return {
      ok: false,
      code: 'INVALID_ORDER_ID',
      message: 'ACBA WAY4 orderId must not exceed 32 digits.',
    };
  }
  if (orderNum.length < 6) {
    orderNum = orderNum.padStart(6, '0');
  }

  const trtype = config.transactionMode === 'preauth' ? TRTYPE_PREAUTH : TRTYPE_SALE;
  const currencyAlpha = normalizeCurrency(input.currency) ?? '';
  const merchName = (config.merchantName ?? '').trim() || (input.merchantName ?? '');
  const merchUrl = (config.merchantUrl ?? '').trim() || (input.merchantUrl ?? '');

  const signedFields: Record<string, string> = {
    AMOUNT: formattedAmount,
    CURRENCY: currencyAlpha.slice(0, 3),
    ORDER: orderNum,
    DESC: truncateAsciiSafe(input.description ?? `Order ${orderNum}`, 50),
    MERCH_NAME: truncateAsciiSafe(merchName, 50),
    MERCH_URL: merchUrl.trim().slice(0, 250),
    MERCHANT: merchantId,
    TERMINAL: terminalId,
    EMAIL: (config.notificationEmail ?? '').trim().slice(0, 80),
    TRTYPE: trtype,
    COUNTRY: (config.countryCode ?? 'AM').trim().toUpperCase().slice(0, 2),
    MERCH_GMT: (config.merchGmt ?? '+4').trim().slice(0, 5),
    TIMESTAMP: input.timestamp ?? utcTimestamp(),
    NONCE: input.nonce ?? generateNonce(16),
    BACKREF: input.returnUrl.trim().slice(0, 250),
  };

  const pSign = await signFields(
    signedFields,
    AUTH_REQUEST_FIELDS,
    secretKey,
    config.macAlgorithm ?? 'sha1',
    config.secretKeyFormat ?? 'auto',
  );

  const formFields: Record<string, string> = {};
  for (const [key, value] of Object.entries(signedFields)) {
    if (value !== '') {
      formFields[key] = value;
    }
  }
  formFields.P_SIGN = pSign;

  if (config.sendMInfo !== false) {
    const mInfo = buildMInfo(input.extra);
    if (mInfo !== '') {
      formFields.M_INFO = mInfo;
    }
  }

  if (input.language && input.language.trim() !== '') {
    formFields.LANG = mapLanguage(input.language);
  }

  return {
    ok: true,
    formAction: gatewayUrl,
    formFields,
    gatewayOrderId: orderNum,
    trtype,
  };
}

/** Verify an inbound ACBA WAY4 HTTP/BACKREF callback payload (`TERMINAL` + `P_SIGN`). */
export async function verifyCallback(
  config: Pick<AcbaWay4Config, 'terminalId' | 'secretKey' | 'macAlgorithm' | 'secretKeyFormat'>,
  payload: Readonly<Record<string, unknown>>,
): Promise<AcbaWay4CallbackResult> {
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      data[key.trim().toUpperCase()] = String(value).trim();
    }
  }

  const base = {
    action: data.ACTION ?? null,
    responseCode: data.RC ?? null,
    orderId: data.ORDER ?? null,
    amount: data.AMOUNT ?? null,
    currency: data.CURRENCY ?? null,
    rrn: data.RRN ?? null,
    intRef: data.INT_REF ?? null,
    approval: data.APPROVAL ?? null,
    trtype: data.TRTYPE ?? null,
    data,
  };

  if (!config.terminalId.trim() || !config.secretKey.trim()) {
    return { ...base, verified: false, approved: false, message: 'ACBA Bank WAY4 credentials are not configured.' };
  }
  if (!data.ORDER || !Object.prototype.hasOwnProperty.call(data, 'ACTION')) {
    return { ...base, verified: false, approved: false, message: 'Missing required WAY4 callback parameters (ORDER / ACTION).' };
  }
  if ((data.TERMINAL ?? '') !== config.terminalId.trim()) {
    return { ...base, verified: false, approved: false, message: 'Terminal ID mismatch in ACBA WAY4 response.' };
  }

  const receivedSign = data.P_SIGN ?? '';
  const valid = await verifyFields(
    data,
    RESPONSE_FIELDS,
    receivedSign,
    config.secretKey,
    config.macAlgorithm ?? 'sha1',
    config.secretKeyFormat ?? 'auto',
  );

  if (!valid) {
    return { ...base, verified: false, approved: false, message: 'Invalid ACBA WAY4 cryptographic signature (P_SIGN).' };
  }

  const validTrtypes = new Set<string>([TRTYPE_PREAUTH, TRTYPE_SALE, TRTYPE_COMPLETION, TRTYPE_REVERSAL]);
  if (!validTrtypes.has(data.TRTYPE ?? '')) {
    return {
      ...base,
      verified: false,
      approved: false,
      message: `Unexpected or missing TRTYPE "${data.TRTYPE ?? ''}" in ACBA WAY4 response.`,
    };
  }

  const approved = data.ACTION === '0' && (data.RC === '00' || data.RC === '0');
  return {
    ...base,
    verified: true,
    approved,
    message: approved
      ? 'Transaction approved.'
      : `Transaction declined (ACTION=${data.ACTION}, RC=${data.RC ?? ''}).`,
  };
}
