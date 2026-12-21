import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AmeriaVposClient,
  buildAmeriaOpaque,
  buildVposOrderId,
  parseAmeriaPaymentDetails,
  verifyAmeriaOpaque,
} from '../dist/esm/ameria-vpos/index.js';
import { ArcaIpayClient, parseArcaOrderStatus } from '../dist/esm/arca-ipay/index.js';
import { InecoClient, parseInecoOrderStatus } from '../dist/esm/ineco/index.js';

function mockFetch(handler: (url: string, init?: RequestInit) => { status?: number; body: unknown }) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const res = handler(String(input), init);
    return new Response(JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

describe('Ameriabank vPOS 3.1', () => {
  it('builds 32-bit test offset OrderIDs and signs/verifies Opaque tokens', async () => {
    const oid = buildVposOrderId(42, { environment: 'test', testOrderIdOffset: 2800000, nowSec: 123456 });
    assert.ok(Number.isInteger(oid) && oid >= 2800000 && oid < 2900000);

    const opaque = await buildAmeriaOpaque(42, oid, 'secPass123');
    assert.equal(await verifyAmeriaOpaque(opaque, 'secPass123'), true);
    assert.equal(await verifyAmeriaOpaque(opaque, 'wrongSecret'), false);
    assert.equal(await verifyAmeriaOpaque('tampered:value', 'secPass123'), false);
  });

  it('runs InitPayment, GetPaymentDetails, ConfirmPayment, CancelPayment, and RefundPayment', async () => {
    const calls: string[] = [];
    let generatedOpaque = '';

    const client = new AmeriaVposClient({
      clientId: 'CID-UUID-1',
      username: 'ameria_user',
      password: 'ameria_password',
      environment: 'test',
      testOrderIdOffset: 2800000,
      fetch: mockFetch((url, init) => {
        calls.push(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (url.endsWith('/api/VPOS/InitPayment')) {
          generatedOpaque = String(body.Opaque ?? '');
          return { body: { ResponseCode: 1, PaymentID: 'PAY-UUID-999' } };
        }
        if (url.endsWith('/api/VPOS/GetPaymentDetails')) {
          return {
            body: {
              ResponseCode: '00',
              OrderStatus: 2,
              OrderID: 2842100,
              Amount: 10000,
              ApprovedAmount: 7500,
              Currency: '051',
              Opaque: generatedOpaque,
              rrn: 'RRN12345',
              ApprovalCode: 'APP99',
              CardNumber: '411111******1111',
            },
          };
        }
        return { body: { ResponseCode: '00', ResponseMessage: 'OK' } };
      }),
    });

    const init = await client.initPayment({
      orderId: 42,
      amount: 10000,
      currency: 'AMD',
      returnUrl: 'https://shop.example/return',
      language: 'hy',
    });
    assert.equal(init.ok, true);
    if (init.ok) {
      assert.equal(init.paymentId, 'PAY-UUID-999');
      assert.equal(
        init.redirectUrl,
        'https://servicestest.ameriabank.am/VPOS/Payments/Pay?id=PAY-UUID-999&lang=am',
      );
    }

    const cb = await client.verifyCallback({ paymentID: 'PAY-UUID-999', orderID: '2842100' });
    assert.equal(cb.verified, true);
    assert.equal(cb.status, 'completed');
    assert.equal(cb.amount, 7500);
    assert.equal(cb.currency, 'AMD');
    assert.equal(cb.rrn, 'RRN12345');

    const conf = await client.confirmPayment('PAY-UUID-999', 7500, { currency: 'AMD' });
    assert.equal(conf.verified, true);
    assert.equal(conf.status, 'completed');

    const cancel = await client.cancelPayment('PAY-UUID-999');
    assert.equal(cancel.verified, true);
    assert.equal(cancel.status, 'refunded');

    const ref = await client.refundPayment('PAY-UUID-999', 2500, { currency: 'AMD' });
    assert.equal(ref.verified, true);
    assert.equal(ref.status, 'refunded');

    assert.equal(calls.length, 5);
  });

  it('fails closed on empty status response and rejects forged Opaque', async () => {
    const empty = parseAmeriaPaymentDetails({}, 'pay-1');
    assert.equal(empty.verified, false);

    const client = new AmeriaVposClient({
      clientId: 'CID',
      username: 'u',
      password: 'p',
      fetch: mockFetch(() => ({
        body: { ResponseCode: '00', OrderStatus: 2, Opaque: '42:2800042:0000000000000000' },
      })),
    });
    const forged = await client.getPaymentDetails('pay-2');
    assert.equal(forged.verified, false);
    assert.equal(forged.status, 'rejected');
  });
});

describe('Inecobank Payment Gateway v1.3', () => {
  it('registers sale/preauth orders in minor units, verifies status, deposits, reverses, and refunds', async () => {
    let lastBody: Record<string, unknown> = {};
    let lastUrl = '';

    const client = new InecoClient({
      username: 'ineco_api',
      password: 'ineco_secret',
      transactionMode: 'preauth',
      fetch: mockFetch((url, init) => {
        lastUrl = url;
        lastBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (url.endsWith('/registerPreAuth.do')) {
          return {
            body: {
              errorCode: 0,
              orderId: 'ineco-uuid-1',
              formUrl: 'https://pg.inecoecom.am/payment/merchants/test/payment_hy.html?mdOrder=ineco-uuid-1',
            },
          };
        }
        if (url.endsWith('/getOrderStatusExtended.do')) {
          return {
            body: {
              errorCode: 0,
              orderStatus: 2,
              orderNumber: 'ORD-100',
              amount: 1000000,
              paymentAmountInfo: { depositedAmount: 600000 },
              currency: '051',
              authRefNum: 'INECO-RRN',
              cardAuthInfo: { pan: '522222******2222', approvalCode: '123456' },
            },
          };
        }
        return { body: { errorCode: 0, errorMessage: 'Success' } };
      }),
    });

    const reg = await client.registerOrder({
      orderNumber: 'ORD-100',
      amount: 10000,
      currency: 'AMD',
      returnUrl: 'https://shop.example/return',
      language: 'hy',
    });
    assert.equal(reg.ok, true);
    assert.ok(lastUrl.endsWith('/registerPreAuth.do'));
    assert.equal(lastBody.amount, '1000000');
    assert.equal(lastBody.currency, '051');

    const cb = await client.verifyCallback({ orderId: 'ineco-uuid-1' });
    assert.equal(cb.verified, true);
    assert.equal(cb.status, 'completed');
    assert.equal(cb.amount, 6000);
    assert.equal(cb.currency, 'AMD');
    assert.equal(cb.cardMasked, '522222******2222');

    const dep = await client.deposit('ineco-uuid-1', 6000, { currency: 'AMD' });
    assert.equal(dep.verified, true);
    assert.equal(lastBody.amount, '600000');

    const rev = await client.reverse('ineco-uuid-1');
    assert.equal(rev.verified, true);

    const ref = await client.refund('ineco-uuid-1', 2000, { currency: 'AMD' });
    assert.equal(ref.verified, true);
    assert.equal(lastBody.amount, '200000');

    const empty = parseInecoOrderStatus({}, 'ineco-empty');
    assert.equal(empty.verified, false);
  });
});

describe('ArCa / BPC IPay (AraratBank, Converse Bank, ArmEconomBank)', () => {
  it('routes per-currency credentials, sends form-encoded FORCE_3DS2, and parses status responses', async () => {
    let lastParams = new URLSearchParams();
    let lastContentType = '';

    const client = new ArcaIpayClient({
      bank: 'araratbank',
      environment: 'test',
      username: 'amd_terminal',
      password: 'amd_password',
      currencyCredentials: {
        USD: { username: 'usd_terminal', password: 'usd_password' },
      },
      fetch: mockFetch((url, init) => {
        lastContentType = String((init?.headers as Record<string, string>)?.['Content-Type'] ?? '');
        lastParams = new URLSearchParams(String(init?.body ?? ''));
        if (url.endsWith('/register.do')) {
          return {
            body: {
              errorCode: '0',
              orderId: 'arca-uuid-77',
              formUrl: 'https://ipaytest.arca.am:8445/payment/merchants/ararat/payment_en.html?mdOrder=arca-uuid-77',
            },
          };
        }
        if (url.endsWith('/getOrderStatusExtended.do')) {
          return {
            body: {
              ErrorCode: '0',
              OrderStatus: 1,
              OrderNumber: 'AR-77',
              Amount: 5000,
              paymentAmountInfo: { approvedAmount: 5000 },
              currency: '840',
              Pan: '411111******1111',
              approvalCode: 'OK777',
            },
          };
        }
        return { body: { errorCode: '0' } };
      }),
    });

    const reg = await client.registerOrder({
      orderNumber: 'AR-77',
      amount: 50,
      currency: 'USD',
      returnUrl: 'https://shop.example/return',
    });
    assert.equal(reg.ok, true);
    assert.ok(lastContentType.includes('application/x-www-form-urlencoded'));
    assert.equal(lastParams.get('userName'), 'usd_terminal');
    assert.equal(lastParams.get('currency'), '840');
    assert.equal(lastParams.get('amount'), '5000');
    assert.equal(lastParams.get('jsonParams'), '{"FORCE_3DS2":"true"}');
    assert.equal(lastParams.get('failUrl'), 'https://shop.example/return?status=fail');

    const cb = await client.verifyCallback({ mdOrder: 'arca-uuid-77' }, 'USD');
    assert.equal(cb.verified, true);
    assert.equal(cb.status, 'authorized');
    assert.equal(cb.amount, 50);
    assert.equal(cb.currency, 'USD');
    assert.equal(cb.cardMasked, '411111******1111');

    const dep = await client.deposit('arca-uuid-77', 50, { currency: 'USD' });
    assert.equal(dep.verified, true);
    assert.equal(lastParams.get('userName'), 'usd_terminal');

    const empty = parseArcaOrderStatus({}, 'arca-empty');
    assert.equal(empty.verified, false);
  });
});
