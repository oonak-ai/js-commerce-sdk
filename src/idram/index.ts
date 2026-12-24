import { formatDecimal, normalizeCurrency } from '../currency.js';
import { cleanDescription, normalizeHttpsBaseUrl, timingSafeEqualAscii } from '../internal/http-crypto.js';
import { md5Hex } from '../internal/md5.js';
import {
  makeFailedStatus,
  type FormPostCheckoutResult,
  type GatewayLanguage,
  type PaymentStatusResult,
} from '../payments/types.js';

export const IDRAM_DEFAULT_URL = 'https://banking.idram.am/Payment/GetPayment';
export const IDRAM_SUPPORTED_CURRENCIES = Object.freeze(['AMD'] as const);

export interface IdramConfig {
  /** Merchant IdramID (EDP_REC_ACCOUNT). */
  recAccount: string;
  /** Merchant SECRET_KEY issued by Idram. */
  secretKey: string;
  /** Optional merchant notification email (EDP_EMAIL). */
  email?: string;
  /** Override Idram GetPayment URL (defaults to https://banking.idram.am/Payment/GetPayment). */
  gatewayUrl?: string;
}

export interface IdramCheckoutInput {
  /** Merchant bill/order ID (EDP_BILL_NO). */
  billNo: string | number;
  /** Payment amount in AMD (> 0). */
  amount: number;
  /** Currency (must be AMD). */
  currency?: string;
  /** Order description shown on Idram checkout (max 200 chars). */
  description?: string;
  /** Checkout UI language ('hy' | 'en' | 'ru'). */
  language?: GatewayLanguage | string;
  /** Optional passthrough merchant fields (non-EDP_ keys) returned to your SUCCESS/FAIL URL. */
  extraFields?: Record<string, string | number>;
}

function mapIdramLanguage(lang?: string): 'AM' | 'EN' | 'RU' {
  const short = (lang ?? 'en').trim().toLowerCase().slice(0, 2);
  if (short === 'hy' || short === 'am') return 'AM';
  if (short === 'ru') return 'RU';
  return 'EN';
}

/**
 * Compute uppercase 32-character MD5 `EDP_CHECKSUM` per Idram Merchant API spec (Section 4b):
 * `strtoupper(md5(EDP_REC_ACCOUNT:EDP_AMOUNT:SECRET_KEY:EDP_BILL_NO:EDP_PAYER_ACCOUNT:EDP_TRANS_ID:EDP_TRANS_DATE))`
 */
export function computeIdramChecksum(params: {
  recAccount: string;
  amount: string;
  secretKey: string;
  billNo: string;
  payerAccount: string;
  transId: string;
  transDate: string;
}): string {
  const cleanedAccount = params.recAccount.trim();
  const cleanedSecret = params.secretKey.trim();
  if (cleanedAccount === '' || cleanedSecret === '') {
    throw new Error('Idram recAccount and secretKey must not be empty.');
  }
  const source = [
    cleanedAccount,
    params.amount,
    cleanedSecret,
    params.billNo,
    params.payerAccount,
    params.transId,
    params.transDate,
  ].join(':');
  return md5Hex(source).toUpperCase();
}

/** Timing-safe verification of incoming Idram `EDP_CHECKSUM`. */
export function verifyIdramChecksum(
  payload: Readonly<Record<string, unknown>>,
  recAccount: string,
  secretKey: string,
): boolean {
  if (recAccount.trim() === '' || secretKey.trim() === '') return false;
  const received = typeof payload.EDP_CHECKSUM === 'string' ? payload.EDP_CHECKSUM.trim().toUpperCase() : '';
  if (received === '' || !/^[0-9A-F]{32}$/.test(received)) return false;

  const expected = computeIdramChecksum({
    recAccount,
    amount: payload.EDP_AMOUNT !== undefined && payload.EDP_AMOUNT !== null ? String(payload.EDP_AMOUNT) : '',
    secretKey,
    billNo: payload.EDP_BILL_NO !== undefined && payload.EDP_BILL_NO !== null ? String(payload.EDP_BILL_NO) : '',
    payerAccount:
      payload.EDP_PAYER_ACCOUNT !== undefined && payload.EDP_PAYER_ACCOUNT !== null
        ? String(payload.EDP_PAYER_ACCOUNT)
        : '',
    transId: payload.EDP_TRANS_ID !== undefined && payload.EDP_TRANS_ID !== null ? String(payload.EDP_TRANS_ID) : '',
    transDate:
      payload.EDP_TRANS_DATE !== undefined && payload.EDP_TRANS_DATE !== null ? String(payload.EDP_TRANS_DATE) : '',
  });

  return timingSafeEqualAscii(expected, received);
}

/** Build an Idram / Rocket Line hosted HTML POST checkout form payload. */
export function buildIdramCheckoutForm(
  config: IdramConfig,
  input: IdramCheckoutInput,
): FormPostCheckoutResult {
  const recAccount = config.recAccount.trim();
  const secretKey = config.secretKey.trim();
  if (recAccount === '' || secretKey === '') {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'Idram credentials (recAccount and secretKey) are required.',
    };
  }

  const currency = normalizeCurrency(input.currency ?? 'AMD');
  if (currency !== 'AMD') {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      message: `Idram only supports AMD currency (received "${input.currency ?? ''}").`,
    };
  }

  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Payment amount must be greater than zero.',
    };
  }

  const gatewayUrl = normalizeHttpsBaseUrl(config.gatewayUrl ?? IDRAM_DEFAULT_URL, 'Idram');
  const billNo = String(input.billNo).trim();
  const fields: Record<string, string> = {
    EDP_LANGUAGE: mapIdramLanguage(input.language),
    EDP_REC_ACCOUNT: recAccount,
    EDP_DESCRIPTION: cleanDescription(input.description ?? `Order #${billNo}`, 200),
    EDP_AMOUNT: formatDecimal(input.amount, 2),
    EDP_BILL_NO: billNo,
  };

  if (config.email && config.email.trim() !== '') {
    fields.EDP_EMAIL = config.email.trim();
  }

  if (input.extraFields) {
    for (const [k, v] of Object.entries(input.extraFields)) {
      if (!k.toUpperCase().startsWith('EDP_') && k.trim() !== '') {
        fields[k.trim()] = String(v);
      }
    }
  }

  return {
    ok: true,
    formAction: gatewayUrl,
    formFields: fields,
    gatewayOrderId: billNo,
  };
}

const ALLOWED_IDRAM_FIELDS = [
  'EDP_PRECHECK',
  'EDP_BILL_NO',
  'EDP_REC_ACCOUNT',
  'EDP_PAYER_ACCOUNT',
  'EDP_AMOUNT',
  'EDP_TRANS_ID',
  'EDP_TRANS_DATE',
  'EDP_CHECKSUM',
  'status',
] as const;

function pickIdramFields(payload: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_IDRAM_FIELDS) {
    const v = payload[key];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v).trim();
    }
  }
  return out;
}

/**
 * Verify an Idram RESULT_URL callback (`precheck` or signed payment confirmation)
 * or handle an unsigned browser return (`context: 'return'`).
 */
export function verifyIdramCallback(
  config: IdramConfig,
  payload: Readonly<Record<string, unknown>>,
  context: 'callback' | 'return' = 'callback',
): PaymentStatusResult {
  const recAccount = config.recAccount.trim();
  const secretKey = config.secretKey.trim();
  const safeRaw = pickIdramFields(payload);

  if (recAccount === '' || secretKey === '') {
    return makeFailedStatus({
      status: 'rejected',
      message: 'Idram credentials are not configured.',
      raw: safeRaw,
    });
  }

  if (context === 'return') {
    const billNo = safeRaw.EDP_BILL_NO ?? '';
    const statusParam = (safeRaw.status ?? '').toLowerCase();
    if (statusParam === 'fail') {
      return makeFailedStatus({
        status: 'failed',
        gatewayOrderId: billNo,
        message: 'Idram payment was cancelled or declined.',
        raw: safeRaw,
      });
    }
    return {
      verified: false,
      status: 'pending',
      gatewayOrderId: billNo,
      paymentId: '',
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: '',
      amount: null,
      currency: 'AMD',
      cardMasked: '',
      message: 'Waiting for Idram server payment confirmation.',
      httpReply: 'OK',
      httpStatus: 200,
      raw: safeRaw,
    };
  }

  // Step (a): Preliminary order authenticity check (EDP_PRECHECK=YES)
  if ((safeRaw.EDP_PRECHECK ?? '').toUpperCase() === 'YES') {
    const billNo = safeRaw.EDP_BILL_NO ?? '';
    const recvAccount = safeRaw.EDP_REC_ACCOUNT ?? '';
    const amountRaw = safeRaw.EDP_AMOUNT ?? '';
    const parsedAmount = Number(amountRaw);

    if (billNo === '' || recvAccount === '' || amountRaw === '' || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return makeFailedStatus({
        status: 'rejected',
        message: 'Incomplete Idram EDP_PRECHECK parameters.',
        raw: safeRaw,
      });
    }

    if (!timingSafeEqualAscii(recAccount, recvAccount)) {
      return makeFailedStatus({
        status: 'rejected',
        gatewayOrderId: billNo,
        message: 'Idram EDP_REC_ACCOUNT mismatch.',
        raw: safeRaw,
      });
    }

    return {
      verified: true,
      status: 'precheck',
      gatewayOrderId: billNo,
      paymentId: '',
      rrn: '',
      approvalCode: '',
      actionCode: '',
      responseCode: 'PRECHECK',
      amount: parsedAmount,
      currency: 'AMD',
      cardMasked: '',
      message: 'Idram pre-check validated.',
      httpReply: 'OK',
      httpStatus: 200,
      raw: safeRaw,
    };
  }

  // Step (b): Signed payment confirmation
  const required = [
    'EDP_BILL_NO',
    'EDP_REC_ACCOUNT',
    'EDP_PAYER_ACCOUNT',
    'EDP_AMOUNT',
    'EDP_TRANS_ID',
    'EDP_TRANS_DATE',
    'EDP_CHECKSUM',
  ] as const;

  for (const field of required) {
    if (!safeRaw[field] || safeRaw[field] === '') {
      return makeFailedStatus({
        status: 'rejected',
        message: `Missing required Idram confirmation field: ${field}.`,
        raw: safeRaw,
      });
    }
  }

  if (!timingSafeEqualAscii(recAccount, safeRaw.EDP_REC_ACCOUNT!)) {
    return makeFailedStatus({
      status: 'rejected',
      gatewayOrderId: safeRaw.EDP_BILL_NO!,
      message: 'Idram EDP_REC_ACCOUNT mismatch.',
      raw: safeRaw,
    });
  }

  // Verify checksum against original un-trimmed amount/fields just like Idram's exact wire bytes
  if (!verifyIdramChecksum(payload, recAccount, secretKey)) {
    return makeFailedStatus({
      status: 'rejected',
      gatewayOrderId: safeRaw.EDP_BILL_NO!,
      message: 'Invalid Idram EDP_CHECKSUM signature.',
      raw: safeRaw,
    });
  }

  const parsedAmount = Number(safeRaw.EDP_AMOUNT);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return makeFailedStatus({
      status: 'rejected',
      gatewayOrderId: safeRaw.EDP_BILL_NO!,
      message: 'Invalid Idram EDP_AMOUNT value.',
      raw: safeRaw,
    });
  }

  return {
    verified: true,
    status: 'completed',
    gatewayOrderId: safeRaw.EDP_BILL_NO!,
    paymentId: safeRaw.EDP_PAYER_ACCOUNT!,
    rrn: safeRaw.EDP_TRANS_ID!,
    approvalCode: '',
    actionCode: '',
    responseCode: '00',
    amount: parsedAmount,
    currency: 'AMD',
    cardMasked: `Idram #${safeRaw.EDP_PAYER_ACCOUNT!}`,
    message: `Idram payment confirmed (Trans ID: ${safeRaw.EDP_TRANS_ID!}).`,
    httpReply: 'OK',
    httpStatus: 200,
    raw: safeRaw,
  };
}
