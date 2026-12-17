import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateExactLinePricing,
  describeErrorCode,
  HdmTaxClient,
  HdmTaxError,
  isRetryableErrorCode,
  makeUniqueCode,
  sanitizeAdgCode,
  sanitizeText,
  validateEmarks,
  validatePartnerTin,
  validateUniqueCode,
} from '../dist/esm/hdm/index.js';

describe('HDM sanitizers and error codes', () => {
  it('validates uniqueCode, TIN, ADG, text, and eMarks', () => {
    assert.equal(validateUniqueCode('ORD123'), 'ORD123');
    assert.throws(() => validateUniqueCode('ORD-123'), HdmTaxError);
    assert.equal(makeUniqueCode('order_#42-2026!'), 'order422026');
    assert.equal(validatePartnerTin('01293707'), '01293707');
    assert.equal(validatePartnerTin(''), null);
    assert.throws(() => validatePartnerTin('12345'), HdmTaxError);
    assert.equal(sanitizeAdgCode(' 62.05-abc '), '62.05');
    assert.equal(sanitizeText('<b>Coffee</b>   Latte'), 'Coffee Latte');

    const validMark = '0'.repeat(31);
    assert.deepEqual(validateEmarks([validMark, validMark, '  ']), [validMark]);
    assert.throws(() => validateEmarks(['short']), HdmTaxError);
  });

  it('computes SRC-exact line pricing for repeating decimals and discounts', () => {
    const exact = calculateExactLinePricing(3, 1000, 1000);
    assert.equal(exact.price, 333.34);
    assert.equal(exact.discount, 0.02);
    assert.equal(exact.discountType, 4);

    const discounted = calculateExactLinePricing(2, 2000, 1500);
    assert.equal(discounted.price, 1000);
    assert.equal(discounted.discount, 500);
    assert.equal(discounted.discountType, 4);
  });

  it('describes and classifies retryable error codes', () => {
    assert.match(describeErrorCode('101') ?? '', /timed out/i);
    assert.equal(isRetryableErrorCode(101), true);
    assert.equal(isRetryableErrorCode('152'), false);
    assert.equal(describeErrorCode('99999'), null);
  });
});

describe('HdmTaxClient', () => {
  it('enforces HTTPS and redacts tokens in JSON and errors', () => {
    const liveHttp = new HdmTaxClient({
      baseUrl: 'http://hdm.tax',
      environment: 'live',
      allowInsecureHttp: true,
      tokens: { live: 'super-secret-live-token' },
    });
    assert.throws(() => liveHttp.endpointUrl('print'), /HTTPS/);

    const serialized = JSON.stringify(liveHttp);
    assert.equal(serialized.includes('super-secret-live-token'), false);
    assert.equal(serialized.includes('[REDACTED]'), true);

    assert.equal(
      new HdmTaxClient({ environment: 'sandbox' }).endpointUrl('print'),
      'https://hdm.tax/api/sandbox/hdm/print',
    );
    assert.equal(
      new HdmTaxClient({ environment: 'live' }).endpointUrl('print'),
      'https://hdm.tax/api/hdm/print',
    );
  });

  it('prints receipts with exact wire format and parses confirmed responses', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const client = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'tok_sb_123456' },
      language: 'en',
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            success: true,
            status: 'printed',
            hdm_id: 987,
            receipt_number: '10042',
            pdf_url: 'https://hdm.tax/r/10042.pdf',
            data: { fiscal: 'FISC123', crn: 'CRN001', sn: 'SN001', qr: 'https://qr.example' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const mark = '1'.repeat(30);
    const res = await client.print({
      uniqueCode: 'ORD42',
      cardAmount: 15000,
      partnerTin: '01293707',
      eMarks: [mark],
      items: [{ adgCode: '6205', goodCode: 'SKU1', goodName: 'Shirt', quantity: 1, price: 15000 }],
    });

    assert.equal(capturedUrl, 'https://hdm.tax/api/sandbox/hdm/print');
    assert.equal(capturedInit?.redirect, 'error');
    const headers = capturedInit?.headers as Record<string, string>;
    assert.equal(headers['X-Api-Token'], 'tok_sb_123456');
    assert.equal(headers['X-Language'], 'en');

    const body = JSON.parse(String(capturedInit?.body));
    assert.equal(body.uniqueCode, 'ORD42');
    assert.equal(body.cardAmount, 15000);
    assert.equal(body.cashAmount, 0);
    assert.equal(body.partnerTin, '01293707');
    assert.deepEqual(body.eMarks, [mark]);
    assert.equal(body.items[0].unit, 'հատ');

    assert.equal(res.success, true);
    assert.equal(res.status, 'confirmed');
    assert.equal(res.hdmId, 987);
    assert.equal(res.fiscalCode, 'FISC123');
    assert.equal(res.pendingConfirmation, false);
  });

  it('sends lowercase emarks on refund and marks 5xx/network errors as pendingConfirmation', async () => {
    let sentBody: Record<string, unknown> = {};
    const mark = '2'.repeat(32);

    const client = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'tok_secret_xyz' },
      fetch: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response('Upstream error leaking tok_secret_xyz', { status: 502 });
      },
    });

    const res = await client.refund({
      receiptId: '987',
      uniqueCode: 'REF42',
      cardAmountForReturn: 5000,
      emarks: [mark],
      returnItemList: [{ receiptProductId: 0, quantity: 1 }],
    });

    assert.equal(sentBody.receiptId, 987);
    assert.deepEqual(sentBody.emarks, [mark]);
    assert.equal(res.success, false);
    assert.equal(res.status, 'pending_confirmation');
    assert.equal(res.pendingConfirmation, true);
    assert.equal(res.retryable, true);
    assert.equal(JSON.stringify(res.raw).includes('tok_secret_xyz'), false);
  });

  it('treats HTTP 404 with HDM JSON shape as valid connection', async () => {
    const client = new HdmTaxClient({
      environment: 'live',
      tokens: { live: 'tok_live_abc' },
      fetch: async (url) => {
        assert.equal(String(url), 'https://hdm.tax/api/hdm/0');
        return new Response(JSON.stringify({ success: false, error: 'Not found' }), { status: 404 });
      },
    });

    const conn = await client.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.httpStatus, 404);
    assert.match(conn.message, /LIVE/);
  });
});
