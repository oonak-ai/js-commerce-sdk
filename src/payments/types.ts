export type GatewayEnvironment = 'test' | 'live';
export type GatewayLanguage = 'hy' | 'en' | 'ru';

export type PaymentTransactionStatus =
  | 'completed'
  | 'authorized'
  | 'pending'
  | 'precheck'
  | 'refunded'
  | 'failed'
  | 'rejected';

export interface PaymentStatusResult {
  verified: boolean;
  status: PaymentTransactionStatus;
  gatewayOrderId: string;
  paymentId: string;
  rrn: string;
  approvalCode: string;
  actionCode: string;
  responseCode: string;
  amount: number | null;
  currency: string | null;
  cardMasked: string;
  message: string;
  httpReply: string;
  httpStatus: number;
  raw: Record<string, unknown>;
}

export interface RedirectCheckoutSuccess {
  ok: true;
  redirectUrl: string;
  gatewayOrderId: string;
  paymentId: string;
  trtype?: '0' | '1';
  opaque?: string;
  raw: Record<string, unknown>;
}

export interface RedirectCheckoutError {
  ok: false;
  code: string;
  message: string;
  raw?: Record<string, unknown>;
}

export type RedirectCheckoutResult = RedirectCheckoutSuccess | RedirectCheckoutError;

export interface FormPostCheckoutSuccess {
  ok: true;
  formAction: string;
  formFields: Record<string, string>;
  gatewayOrderId: string;
}

export interface FormPostCheckoutError {
  ok: false;
  code: 'NOT_CONFIGURED' | 'UNSUPPORTED_CURRENCY' | 'INVALID_AMOUNT';
  message: string;
}

export type FormPostCheckoutResult = FormPostCheckoutSuccess | FormPostCheckoutError;

export function makeFailedStatus(
  overrides: Partial<PaymentStatusResult> & { message: string },
): PaymentStatusResult {
  return {
    verified: false,
    status: 'failed',
    gatewayOrderId: '',
    paymentId: '',
    rrn: '',
    approvalCode: '',
    actionCode: '',
    responseCode: '',
    amount: null,
    currency: null,
    cardMasked: '',
    httpReply: 'ERROR',
    httpStatus: 400,
    raw: {},
    ...overrides,
  };
}
