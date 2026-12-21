import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  buildIdramCheckoutForm,
  computeIdramChecksum,
  verifyIdramCallback,
  verifyIdramChecksum,
} from '../dist/esm/idram/index.js';
import { md5Hex } from '../dist/esm/internal/md5.js';
import {
  buildTelcellCheckoutForm,
  computeTelcellCallbackChecksum,
  computeTelcellRequestCode,
  TELCELL_CURRENCY_SYMBOL,
  verifyTelcellCallback,
  verifyTelcellCallbackChecksum,
} from '../dist/esm/telcell/index.js';
import {
  FastshiftClient,
  generateFastshiftOrderNumber,
  parseFastshiftStatusResponse,
} from '../dist/esm/fastshift/index.js';

function mockFetch(handler: (url: string, init?: RequestInit) => { status?: number; body: unknown }) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const res = handler(String(input), init);
    return new Response(JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

describe('RFC 1321 MD5 helper', () => {
  it('matches standard RFC 1321 and UTF-8 node:crypto MD5 vectors', () => {
    const vectors = [
      '',
      'a',
      'abc',
      'message digest',
      'abcdefghijklmnopqrstuvwxyz',
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
      '12345678901234567890123456789012345678901234567890123456789012345678901234567890',
      'TelcellSecretKeyshop@example.am֏2500T3JkZXIgIzE=',
    ];
    for (const v of vectors) {
      const expected = createHash('md5').update(v, 'utf8').digest('hex');
      assert.equal(md5Hex(v), expected);
    }
  });
});

describe('Idram & Rocket Line', () => {
  const cfg = {
    recAccount: '100000114',
    secretKey: 'IdramSecretKey123',
    email: 'orders@example.am',
  };

  it('builds checkout form and rejects non-AMD currency', () => {
    const form = buildIdramCheckoutForm(cfg, {
      billNo: '77100200',
      amount: 4500,
      currency: 'AMD',
      description: 'Order #77100200',
      language: 'hy',
      extraFields: { order_id: 200, EDP_IGNORED: 'nope' },
    });
    assert.equal(form.ok, true);
    if (form.ok) {
      assert.equal(form.formFields.EDP_LANGUAGE, 'AM');
      assert.equal(form.formFields.EDP_AMOUNT, '4500.00');
      assert.equal(form.formFields.EDP_REC_ACCOUNT, '100000114');
      assert.equal(form.formFields.EDP_EMAIL, 'orders@example.am');
      assert.equal(form.formFields.order_id, '200');
      assert.equal(form.formFields.EDP_IGNORED, undefined);
    }

    const bad = buildIdramCheckoutForm(cfg, { billNo: '1', amount: 100, currency: 'USD' });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, 'UNSUPPORTED_CURRENCY');
  });

  it('validates EDP_PRECHECK and signed payment confirmations while stripping untrusted fields', () => {
    const pre = verifyIdramCallback(cfg, {
      EDP_PRECHECK: 'YES',
      EDP_BILL_NO: '77100200',
      EDP_REC_ACCOUNT: '100000114',
      EDP_AMOUNT: '4500.00',
      injected: '<script>x</script>',
    });
    assert.equal(pre.verified, true);
    assert.equal(pre.status, 'precheck');
    assert.equal(pre.amount, 4500);
    assert.equal(pre.raw.injected, undefined);

    const badAcc = verifyIdramCallback(cfg, {
      EDP_PRECHECK: 'YES',
      EDP_BILL_NO: '77100200',
      EDP_REC_ACCOUNT: '999999999',
      EDP_AMOUNT: '4500.00',
    });
    assert.equal(badAcc.verified, false);
    assert.equal(badAcc.status, 'rejected');

    const cs = computeIdramChecksum({
      recAccount: '100000114',
      amount: '4500.00',
      secretKey: 'IdramSecretKey123',
      billNo: '77100200',
      payerAccount: '200000555',
      transId: '12345678901234',
      transDate: '21/12/2026',
    });
    assert.equal(cs.length, 32);

    const paidPayload = {
      EDP_REC_ACCOUNT: '100000114',
      EDP_AMOUNT: '4500.00',
      EDP_BILL_NO: '77100200',
      EDP_PAYER_ACCOUNT: '200000555',
      EDP_TRANS_ID: '12345678901234',
      EDP_TRANS_DATE: '21/12/2026',
      EDP_CHECKSUM: cs,
    };
    assert.equal(verifyIdramChecksum(paidPayload, cfg.recAccount, cfg.secretKey), true);

    const ok = verifyIdramCallback(cfg, paidPayload);
    assert.equal(ok.verified, true);
    assert.equal(ok.status, 'completed');
    assert.equal(ok.rrn, '12345678901234');

    const tampered = verifyIdramCallback(cfg, { ...paidPayload, EDP_CHECKSUM: 'A'.repeat(32) });
    assert.equal(tampered.verified, false);
    assert.equal(tampered.status, 'rejected');
  });
});

describe('Telcell Wallet', () => {
  const cfg = {
    issuer: 'merchant@example.am',
    shopKey: 'TelcellSecretKey',
    validDays: 2,
  };

  it('builds Base64-encoded PostInvoice form with valid MD5 security_code', () => {
    const form = buildTelcellCheckoutForm(cfg, {
      issuerId: '88123456',
      amount: 2500,
      description: 'Պատվեր #88123456',
      language: 'hy',
    });
    assert.equal(form.ok, true);
    if (form.ok) {
      assert.equal(form.formFields.action, 'PostInvoice');
      assert.equal(form.formFields.currency, TELCELL_CURRENCY_SYMBOL);
      assert.equal(form.formFields.price, '2500');
      assert.equal(form.formFields.lang, 'am');
      assert.equal(form.formFields.valid_days, '2');
      const expectedCode = computeTelcellRequestCode({
        shopKey: cfg.shopKey,
        issuer: cfg.issuer,
        currency: TELCELL_CURRENCY_SYMBOL,
        price: '2500',
        productBase64: form.formFields.product!,
        issuerIdBase64: form.formFields.issuer_id!,
        validDays: '2',
      });
      assert.equal(form.formFields.security_code, expectedCode);
    }
  });

  it('verifies PAID/NEW/REJECTED callbacks, rejects missing sum, and preserves non-AMD currency', () => {
    const mkPayload = (status: string, sum: string, currency = '051') => {
      const base = {
        invoice: 'INV999',
        issuer_id: '88123456',
        payment_id: status === 'PAID' ? 'PAY777' : '',
        buyer: '+37499000000',
        currency,
        sum,
        time: '2026-12-21 14:30:00',
        status,
      };
      const checksum = computeTelcellCallbackChecksum({
        shopKey: cfg.shopKey,
        invoice: base.invoice,
        issuerId: base.issuer_id,
        paymentId: base.payment_id,
        currency: base.currency,
        sum: base.sum,
        time: base.time,
        status: base.status,
      });
      return { ...base, checksum };
    };

    const paid = mkPayload('PAID', '2500.00');
    assert.equal(verifyTelcellCallbackChecksum(paid, cfg.shopKey), true);
    const resPaid = verifyTelcellCallback(cfg, { ...paid, untrusted: 'x' });
    assert.equal(resPaid.verified, true);
    assert.equal(resPaid.status, 'completed');
    assert.equal(resPaid.amount, 2500);
    assert.equal(resPaid.currency, 'AMD');
    assert.equal(resPaid.raw.untrusted, undefined);

    const resNew = verifyTelcellCallback(cfg, mkPayload('NEW', '2500.00'));
    assert.equal(resNew.verified, true);
    assert.equal(resNew.status, 'pending');

    const resRej = verifyTelcellCallback(cfg, mkPayload('REJECTED', '2500.00'));
    assert.equal(resRej.verified, true);
    assert.equal(resRej.status, 'failed');

    const resNoSum = verifyTelcellCallback(cfg, mkPayload('PAID', ''));
    assert.equal(resNoSum.verified, false);
    assert.equal(resNoSum.status, 'rejected');

    const resEur = verifyTelcellCallback(cfg, mkPayload('PAID', '2500.00', 'EUR'));
    assert.equal(resEur.verified, true);
    assert.equal(resEur.currency, 'EUR');
  });
});

describe('FastShift Wallet', () => {
  it('registers orders and verifies status with fail-closed checks', async () => {
    const uuid = generateFastshiftOrderNumber();
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    let capturedAuth = '';
    const client = new FastshiftClient({
      bearerToken: 'fs-secret-token',
      environment: 'test',
      fetch: mockFetch((url, init) => {
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        if (url.endsWith('/vpos/order/register')) {
          return {
            body: {
              status: 'OK',
              data: {
                redirect_url: 'https://test-merchants.fastshift.am/pay/abc',
                order: { order_number: uuid },
              },
            },
          };
        }
        return {
          body: {
            status: 'OK',
            data: { order: { status: 'completed', amount: 4500, order_number: uuid, id: 'FS-TX-1' } },
          },
        };
      }),
    });

    const reg = await client.registerOrder({
      orderNumber: uuid,
      amount: 4500,
      callbackUrl: 'https://shop.example/return',
      description: 'Test FastShift',
    });
    assert.equal(reg.ok, true);
    assert.equal(capturedAuth, 'Bearer fs-secret-token');
    if (reg.ok) {
      assert.equal(reg.redirectUrl, 'https://test-merchants.fastshift.am/pay/abc');
      assert.equal(reg.gatewayOrderId, uuid);
    }

    const cb = await client.verifyCallback({ order_number: uuid });
    assert.equal(cb.verified, true);
    assert.equal(cb.status, 'completed');
    assert.equal(cb.amount, 4500);
    assert.equal(cb.rrn, 'FS-TX-1');

    // Flat schema, empty status fail-closed, order_number mismatch rejection
    const flat = parseFastshiftStatusResponse(
      { status: 'OK', data: { status: 'completed', amount: '4500', order_number: uuid } },
      uuid,
    );
    assert.equal(flat.verified, true);
    assert.equal(flat.status, 'completed');

    const empty = parseFastshiftStatusResponse({ status: 'OK', data: {} }, uuid);
    assert.equal(empty.verified, false);

    const mismatch = parseFastshiftStatusResponse(
      { status: 'OK', data: { order: { status: 'completed', amount: 4500, order_number: 'other-uuid' } } },
      uuid,
    );
    assert.equal(mismatch.verified, false);
    assert.equal(mismatch.status, 'rejected');
  });
});
