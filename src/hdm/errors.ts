import { redactString } from './redactor.js';
import type { ReceiptResponse } from './types.js';

export type HdmTaxErrorKind = 'configuration' | 'validation' | 'network' | 'api';

export class HdmTaxError extends Error {
  public readonly kind: HdmTaxErrorKind;
  public readonly httpStatus?: number;
  public readonly errorCode?: string | null;
  public readonly response?: ReceiptResponse;

  constructor(
    kind: HdmTaxErrorKind,
    message: string,
    options?: {
      httpStatus?: number;
      errorCode?: string | null;
      response?: ReceiptResponse;
      secrets?: readonly string[];
    },
  ) {
    super(redactString(message, options?.secrets ?? []));
    this.name = 'HdmTaxError';
    this.kind = kind;
    this.httpStatus = options?.httpStatus;
    this.errorCode = options?.errorCode;
    this.response = options?.response;
  }

  static invalidConfiguration(message: string, secrets: readonly string[] = []): HdmTaxError {
    return new HdmTaxError('configuration', message, { secrets });
  }

  static validation(message: string): HdmTaxError {
    return new HdmTaxError('validation', message);
  }

  static network(message: string, secrets: readonly string[] = []): HdmTaxError {
    return new HdmTaxError('network', message, { secrets });
  }

  static fromResponse(response: ReceiptResponse): HdmTaxError {
    return new HdmTaxError('api', response.error ?? `HDM.TAX request failed (HTTP ${response.httpStatus}).`, {
      httpStatus: response.httpStatus,
      errorCode: response.errorCode,
      response,
    });
  }
}

const ERROR_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  api_disabled: 'API access for this account has been switched off in HDM.TAX.',
  plan_required: 'The live API requires an active HDM.TAX plan.',
  '101': 'The tax service timed out or could not decode the request.',
  '102': 'The taxpayer identification number (TIN) is not registered.',
  '103': 'The cash register number (CRN) is invalid.',
  '104': 'The fiscal sequence number was out of order.',
  '105': 'The request JSON format was rejected by the tax service.',
  '152': 'The paid amounts are less than the receipt total.',
  '158': 'This receipt has already been returned.',
  '159': 'An item price or quantity is zero or negative.',
  '160': 'A discount percentage is out of range (must be between 0 and 100).',
  '161': 'An item product code (goodCode) is invalid.',
  '162': 'An item name (goodName) is invalid.',
  '163': 'An item was not found on the original receipt.',
  '164': 'An item unit of measure cannot be empty.',
  '165': 'An item full price cannot be zero.',
  '167': 'The card payment amount exceeds the receipt total.',
  '168': 'Cash amount exceeds the receipt total.',
  '175': 'The receipt being returned belongs to a different cash register (CRN).',
  '176': 'The original receipt does not exist at the tax service.',
  '177': 'Receipts of this type cannot be returned.',
  '178': 'The refund amount does not match the returned items.',
  '179': 'A partial-payment receipt must be returned in full.',
  '180': 'One or more items being returned are missing.',
  '181': 'The refund quantity for an item is invalid or exceeds what remains.',
  '182': 'A return receipt cannot be refunded again.',
  '183': 'An ADG classifier code is invalid.',
  '186': 'The prepayment amount is invalid.',
  '187': 'The item list is invalid for the selected receipt mode.',
  '188': 'Payment amounts do not match the receipt total.',
  '189': 'An amount has invalid rounding (at most 2 decimal places allowed).',
  '192': 'An ADG classifier code is required for every item.',
  '193': 'An invalid discount type code was sent.',
  '194': 'The cash register status does not allow this operation.',
  '195': 'Cash register activation failed.',
  '196': 'The cash register or certificate is not active.',
  '197': 'A required fiscal field is missing.',
  '198': 'A department number (dep) is missing or not configured on the register.',
  '199': 'This cash register has been blocked by the tax service.',
  '200': 'The tax regime configured on the register is invalid.',
  '201': 'The requested department does not exist on this register.',
  '202': 'The department already exists.',
  '400': 'Bad request rejected by the tax service.',
  '403': 'Unauthorized connection to the tax service.',
  '500': 'Internal error at the tax service.',
});

const RETRYABLE_CODES = new Set<string>(['101', '104', '194', '196', '403', '500']);

export function describeErrorCode(code: string | number | null | undefined): string | null {
  if (code === null || code === undefined || code === '') return null;
  const key = String(code);
  return Object.prototype.hasOwnProperty.call(ERROR_DESCRIPTIONS, key)
    ? (ERROR_DESCRIPTIONS[key] ?? null)
    : null;
}

export function isRetryableErrorCode(code: string | number | null | undefined): boolean {
  if (code === null || code === undefined || code === '') return false;
  return RETRYABLE_CODES.has(String(code));
}
