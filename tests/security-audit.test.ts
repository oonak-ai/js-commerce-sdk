import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ArcaIpayClient,
  FastshiftClient,
  HdmTaxClient,
  HdmTaxError,
  InecoClient,
  SettlementVerificationError,
  assertValidSettlement,
  buildAmeriaOpaque,
  buildCheckoutForm,
  computeIdramChecksum,
  computeTelcellCallbackChecksum,
  computeTelcellRequestCode,
  normalizeAlgorithm,
  parseArcaOrderStatus,
  parseInecoOrderStatus,
  redactRecord,
  redactString,
  resolveKeyBytes,
  signFields,
  RESPONSE_FIELDS,
  utcTimestamp,
  verifyAmeriaOpaque,
  verifyCallback,
  verifySettlement,
  type PaymentStatusResult,
} from '../dist/esm/index.js';
import { isSafeHttpsRedirectUrl, normalizeHttpsBaseUrl, requestJson } from '../dist/esm/internal/http-crypto.js';

describe('Security parity & Idempotency-Key audit', () => {
  it('redacts Authorization Bearer/Basic/Token/ApiKey credentials', () => {
    assert.equal(
      redactString('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecret'),
      'Authorization: [REDACTED]',
    );
    assert.equal(redactString('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: [REDACTED]');
    assert.equal(redactString('X-Api-Token: hdm_tok_123'), 'X-Api-Token: [REDACTED]');
  });

  it('sends Idempotency-Key header on HDM print & refund and allows omitting uniqueCode', async () => {
    const seenHeaders: Record<string, string>[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const mockFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ success: true, status: 'confirmed', hdm_id: 77, receipt_number: '77' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const hdm = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'sb-token' },
      fetch: mockFetch,
    });

    const res = await hdm.print({
      idempotencyKey: 'order-42-attempt-1',
      cardAmount: 1000,
      items: [{ adgCode: '6205', goodCode: 'A1', goodName: 'Item', quantity: 1, price: 1000 }],
    });
    assert.equal(res.success, true);
    assert.equal(seenHeaders[0]!['Idempotency-Key'], 'order-42-attempt-1');
    assert.equal('uniqueCode' in seenBodies[0]!, false);

    const ref = await hdm.refund({
      receiptId: 77,
      idempotencyKey: 'refund-42-attempt-1',
      cardAmountForReturn: 1000,
      returnItemList: [{ receiptProductId: 0, quantity: 1 }],
    });
    assert.equal(ref.success, true);
    assert.equal(seenHeaders[1]!['Idempotency-Key'], 'refund-42-attempt-1');
    assert.equal('uniqueCode' in seenBodies[1]!, false);
  });

  it('never maps failed HTTP responses to confirmed or refunded and blocks traversal paths', async () => {
    const hdm = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'sb-token' },
      fetch: async () =>
        new Response(JSON.stringify({ success: false, status: 'printed', error: 'Cannot refund' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    const failedRefund = await hdm.refund({
      receiptId: 10,
      uniqueCode: 'REF10',
      cardAmountForReturn: 500,
      returnItemList: [{ receiptProductId: 0, quantity: 1 }],
    });
    assert.equal(failedRefund.success, false);
    assert.equal(failedRefund.status, 'failed');

    for (const badPath of ['', '%2e%2e/admin', 'print?x=1', 'print#frag', 'print\\x', 'print\tx']) {
      assert.throws(() => hdm.endpointUrl(badPath), HdmTaxError);
    }
  });

  it('sends ArCa-compatible Accept header (no HTTP 406) and validates redirect URLs', async () => {
    let seenAccept = '';
    const arca = new ArcaIpayClient({
      bank: 'araratbank',
      environment: 'test',
      username: 'u',
      password: 'p',
      fetch: async (_url, init) => {
        seenAccept = ((init?.headers ?? {}) as Record<string, string>).Accept ?? '';
        return new Response(
          JSON.stringify({ orderId: 'ORD-1', formUrl: 'http://evil.example/pay' }),
          { status: 200 },
        );
      },
    });
    const bad = await arca.registerOrder({
      orderNumber: '1',
      amount: 1000,
      currency: 'AMD',
      returnUrl: 'https://shop.am/ret',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_REDIRECT_URL');
    assert.match(seenAccept, /text\/plain/);

    const ineco = new InecoClient({
      username: 'u',
      password: 'p',
      fetch: async () =>
        new Response(
          JSON.stringify({ orderId: 'O1', formUrl: 'https://user:pass@pg.inecoecom.am/pay' }),
          { status: 200 },
        ),
    });
    const badIneco = await ineco.registerOrder({
      orderNumber: '1',
      amount: 1000,
      currency: 'AMD',
      returnUrl: 'https://shop.am/ret',
    });
    assert.equal(badIneco.ok, false);
    assert.equal(badIneco.code, 'INVALID_REDIRECT_URL');

    const fs = new FastshiftClient({ bearerToken: 'tok' });
    const badFs = await fs.registerOrder({ amount: 0.4, callbackUrl: 'https://shop.am/cb' });
    assert.equal(badFs.ok, false);
    assert.equal(badFs.code, 'INVALID_AMOUNT');
  });

  it('hardens ACBA WAY4 checkout, callback TRTYPE, signer algorithms, and URL validation', async () => {
    const cfg = {
      environment: 'test' as const,
      merchantId: '340000336',
      terminalId: '34540336',
      secretKey: '00112233445566778899AABBCCDDEEFF',
      macAlgorithm: 'sha256',
    };

    const oversized = await buildCheckoutForm(cfg, {
      orderId: 42,
      amount: 1234567890.5,
      currency: 'AMD',
      returnUrl: 'https://shop.am/cb',
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, 'INVALID_AMOUNT');

    const nonDigit = await buildCheckoutForm(cfg, {
      orderId: 'ORD-ABC',
      amount: 1000,
      currency: 'AMD',
      returnUrl: 'https://shop.am/cb',
    });
    assert.equal(nonDigit.ok, false);
    assert.equal(nonDigit.code, 'INVALID_ORDER_ID');

    await assert.rejects(() =>
      buildCheckoutForm({ ...cfg, gatewayUrl: 'http://mpi-test.acba.am/cgi' }, {
        orderId: 42,
        amount: 1000,
        currency: 'AMD',
        returnUrl: 'https://shop.am/cb',
      }),
    );

    const payload: Record<string, string> = {
      TERMINAL: cfg.terminalId,
      TRTYPE: '99',
      ORDER: '000042',
      AMOUNT: '1000.00',
      CURRENCY: 'AMD',
      ACTION: '0',
      RC: '00',
      APPROVAL: 'A1',
      RRN: '123456789012',
      INT_REF: 'ABCDEF',
      TIMESTAMP: utcTimestamp(),
      NONCE: 'AABBCCDDEEFF0011',
    };
    payload.P_SIGN = await signFields(payload, RESPONSE_FIELDS, cfg.secretKey, cfg.macAlgorithm);
    const cb = await verifyCallback(cfg, payload);
    assert.equal(cb.verified, false);
    assert.equal(cb.approved, false);

    assert.throws(() => normalizeAlgorithm('sha384'));
    assert.throws(() => resolveKeyBytes('not-hex!', 'hex'));
    assert.throws(() => resolveKeyBytes('   ', 'auto'));
  });

  it('enforces fail-closed settlement verification and URL / secret guards', async () => {
    const settled: PaymentStatusResult = {
      verified: true,
      status: 'completed',
      gatewayOrderId: '42',
      paymentId: 'P1',
      rrn: 'R1',
      approvalCode: 'A1',
      actionCode: '0',
      responseCode: '00',
      amount: 5000,
      currency: 'AMD',
      cardMasked: '',
      message: 'OK',
      httpReply: 'OK',
      httpStatus: 200,
      raw: {},
    };
    assert.equal(verifySettlement(settled, 5000, 'AMD'), true);
    assertValidSettlement(settled, 5000, '051');
    assert.equal(verifySettlement({ ...settled, verified: false }, 5000, 'AMD'), false);
    assert.equal(verifySettlement({ ...settled, status: 'pending' }, 5000, 'AMD'), false);
    assert.throws(() => assertValidSettlement(settled, 4999, 'AMD'), SettlementVerificationError);
    assert.throws(() => assertValidSettlement(settled, 5000, 'USD'), SettlementVerificationError);

    assert.throws(() => normalizeHttpsBaseUrl('https://user:pass@bank.am/api', 'Test'));
    assert.equal(isSafeHttpsRedirectUrl('https://user:pass@bank.am/pay'), false);
    assert.equal(isSafeHttpsRedirectUrl('https://bank.am/pay?id=1'), true);

    await assert.rejects(() => buildAmeriaOpaque(1, 2, '   '));
    assert.equal(await verifyAmeriaOpaque('1:2:0123456789abcdef', '   '), false);
    assert.throws(() =>
      computeIdramChecksum({
        recAccount: '1',
        amount: '10',
        secretKey: '  ',
        billNo: '1',
        payerAccount: '2',
        transId: '3',
        transDate: '24/12/2026',
      }),
    );
    assert.throws(() =>
      computeTelcellRequestCode({
        shopKey: '  ',
        issuer: 's',
        currency: '֏',
        price: '10',
        productBase64: 'YQ==',
        issuerIdBase64: 'MQ==',
        validDays: '1',
      }),
    );
    assert.throws(() =>
      computeTelcellCallbackChecksum({
        shopKey: '',
        invoice: '1',
        issuerId: '1',
        paymentId: '1',
        currency: '֏',
        sum: '10',
        time: 't',
        status: 'PAID',
      }),
    );
  });

  it('disables redirects and redacts credentials in requestJson() errors', async () => {
    let seenRedirect: RequestRedirect | undefined;
    const okRes = await requestJson(
      async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      'https://bank.am/api',
      { method: 'GET', headers: { Authorization: 'Bearer super_secret_tok' } },
      'TestBank',
    );
    assert.equal(okRes.ok, true);
    assert.equal(seenRedirect, 'error');

    const failRes = await requestJson(
      async () => {
        throw new Error(
          'connect failed to https://admin:s3cr3t@bank.am/api?token=qtok123&password=pw999&api_key=ak777 with Bearer super_secret_tok',
        );
      },
      'https://bank.am/api',
      { method: 'GET', headers: { Authorization: 'Bearer super_secret_tok' } },
      'TestBank',
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error.includes('s3cr3t'), false);
    assert.equal(failRes.error.includes('qtok123'), false);
    assert.equal(failRes.error.includes('pw999'), false);
    assert.equal(failRes.error.includes('ak777'), false);
    assert.equal(failRes.error.includes('super_secret_tok'), false);
  });

  it('fails closed in ArCa and Ineco when errorCode/ErrorCode is missing or empty', () => {
    const arcaMissing = parseArcaOrderStatus({ orderStatus: 2, amount: 10000 }, 'arca-1');
    assert.equal(arcaMissing.verified, false);
    assert.equal(arcaMissing.status, 'failed');

    const arcaEmpty = parseArcaOrderStatus({ errorCode: '', orderStatus: 2 }, 'arca-2');
    assert.equal(arcaEmpty.verified, false);
    assert.equal(arcaEmpty.status, 'failed');

    const inecoMissing = parseInecoOrderStatus({ orderStatus: 2, amount: 10000 }, 'ineco-1');
    assert.equal(inecoMissing.verified, false);
    assert.equal(inecoMissing.status, 'failed');

    const inecoEmpty = parseInecoOrderStatus({ ErrorCode: '   ', orderStatus: 2 }, 'ineco-2');
    assert.equal(inecoEmpty.verified, false);
    assert.equal(inecoEmpty.status, 'failed');
  });

  it('rejects FastShift path traversal, invalid orderNumber, and control chars in bearerToken', async () => {
    assert.throws(() => new FastshiftClient({ bearerToken: 'tok\r\nX-Inject: 1' }));
    assert.throws(() => new FastshiftClient({ bearerToken: 'tok\t' }));

    const fs = new FastshiftClient({
      bearerToken: 'valid-token',
      fetch: async () => new Response(JSON.stringify({ status: 'OK', data: {} }), { status: 200 }),
    });

    for (const badOrder of ['.', '..', '../admin', 'a/b', 'a\\b', 'ord\n1', 'ord\x7f1']) {
      const reg = await fs.registerOrder({
        orderNumber: badOrder,
        amount: 1000,
        callbackUrl: 'https://shop.am/cb',
      });
      assert.equal(reg.ok, false);
      assert.equal(reg.code, 'INVALID_ORDER_NUMBER');

      const st = await fs.getOrderStatus(badOrder);
      assert.equal(st.verified, false);
      assert.equal(st.status, 'rejected');

      const cb = await fs.verifyCallback({ order_number: badOrder });
      assert.equal(cb.verified, false);
      assert.equal(cb.status, 'rejected');
    }
  });

  it('rejects oversized ACBA WAY4 orderId (>32 digits) instead of silent truncation', async () => {
    const cfg = {
      environment: 'test' as const,
      merchantId: '340000336',
      terminalId: '34540336',
      secretKey: '00112233445566778899AABBCCDDEEFF',
      macAlgorithm: 'sha256',
    };
    const res = await buildCheckoutForm(cfg, {
      orderId: '1'.repeat(33),
      amount: 1000,
      currency: 'AMD',
      returnUrl: 'https://shop.am/cb',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ORDER_ID');
  });

  it('enforces strict HDM success === true, status alignment, pre-trim control char checks, and expanded redaction', async () => {
    // Non-boolean truthy success ("false") must fail
    const strSuccessClient = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'sb-tok' },
      fetch: async () =>
        new Response(JSON.stringify({ success: 'false', status: 'printed', hdm_id: 1 }), { status: 200 }),
    });
    const r1 = await strSuccessClient.get(1);
    assert.equal(r1.success, false);
    assert.equal(r1.status, 'failed');

    // success: true with status: 'failed' or 'pending' must align success = false
    const mismatchClient = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'sb-tok' },
      fetch: async () =>
        new Response(JSON.stringify({ success: true, status: 'pending', hdm_id: 2 }), { status: 200 }),
    });
    const r2 = await mismatchClient.get(2);
    assert.equal(r2.status, 'pending_confirmation');
    assert.equal(r2.success, false);

    // Pre-trim trailing \n / \t control chars in tokens and baseUrl must be rejected
    const badTokClient = new HdmTaxClient({
      environment: 'sandbox',
      tokens: { sandbox: 'sb-tok\n' },
      fetch: async () => new Response('{}', { status: 200 }),
    });
    await assert.rejects(() => badTokClient.get(1), HdmTaxError);

    const badUrlClient = new HdmTaxClient({
      baseUrl: 'https://hdm.tax\t',
      environment: 'sandbox',
      tokens: { sandbox: 'sb-tok' },
      fetch: async () => new Response('{}', { status: 200 }),
    });
    assert.throws(() => badUrlClient.endpointUrl('print'), HdmTaxError);

    // Expanded redactor checks
    const redactedStr = redactString(
      'https://alice:hunter2@hdm.tax/api?token=t1&password=p2&api_key=k3 Bearer standalone_tok Basic dXNlcjpwYXNz',
    );
    for (const leaked of ['alice', 'hunter2', 't1', 'p2', 'k3', 'standalone_tok', 'dXNlcjpwYXNz']) {
      assert.equal(redactedStr.includes(leaked), false, `Expected "${leaked}" to be redacted in "${redactedStr}"`);
    }

    const redactedRec = redactRecord({
      api_key: 'k1',
      apikey: 'k2',
      'x-api-key': 'k3',
      access_token: 'at1',
      refresh_token: 'rt1',
      client_secret: 'cs1',
      private_key: 'pk1',
      cookie: 'sid=abc',
      'set-cookie': 'sid=def',
    });
    for (const val of Object.values(redactedRec)) {
      assert.equal(val, '[REDACTED]');
    }
  });
});
