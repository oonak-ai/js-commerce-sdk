export type Way4MacAlgorithm = 'sha1' | 'sha256' | 'sha512';
export type Way4KeyFormat = 'auto' | 'hex' | 'raw';
export type Way4Environment = 'test' | 'live';
export type Way4TransactionMode = 'sale' | 'preauth';

export interface AcbaWay4Config {
  gatewayUrl?: string;
  environment?: Way4Environment;
  merchantId: string;
  terminalId: string;
  secretKey: string;
  macAlgorithm?: string;
  secretKeyFormat?: Way4KeyFormat;
  transactionMode?: Way4TransactionMode;
  merchantName?: string;
  merchantUrl?: string;
  notificationEmail?: string;
  countryCode?: string;
  merchGmt?: string;
  sendMInfo?: boolean;
}

export interface AcbaWay4CheckoutInput {
  orderId: string | number;
  amount: number;
  currency: string;
  returnUrl: string;
  description?: string;
  merchantName?: string;
  merchantUrl?: string;
  language?: string;
  /** Optional 3DS2 browser/address fields (filtered by {@link ALLOWED_M_INFO_KEYS}). */
  extra?: Record<string, string | number | boolean | null | undefined>;
  /** Optional deterministic override for TIMESTAMP (YYYYMMDDHHMMSS UTC). */
  timestamp?: string;
  /** Optional deterministic override for NONCE (hex string). */
  nonce?: string;
}

export interface AcbaWay4CheckoutForm {
  ok: true;
  formAction: string;
  formFields: Record<string, string>;
  gatewayOrderId: string;
  trtype: '0' | '1';
}

export interface AcbaWay4CheckoutError {
  ok: false;
  code:
    | 'NOT_CONFIGURED'
    | 'INVALID_CONFIGURATION'
    | 'UNSUPPORTED_CURRENCY'
    | 'INVALID_AMOUNT'
    | 'INVALID_ORDER_ID';
  message: string;
}

export type AcbaWay4CheckoutResult = AcbaWay4CheckoutForm | AcbaWay4CheckoutError;

export interface AcbaWay4CallbackResult {
  verified: boolean;
  approved: boolean;
  action: string | null;
  responseCode: string | null;
  orderId: string | null;
  amount: string | null;
  currency: string | null;
  rrn: string | null;
  intRef: string | null;
  approval: string | null;
  trtype: string | null;
  message: string;
  data: Record<string, string>;
}
