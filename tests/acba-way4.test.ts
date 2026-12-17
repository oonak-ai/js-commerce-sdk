import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUTH_REQUEST_FIELDS,
  buildCheckoutForm,
  buildMacSource,
  RESPONSE_FIELDS,
  signFields,
  verifyCallback,
  verifyFields,
} from '../dist/esm/acba-way4/index.js';

const SECRET_HEX = '00112233445566778899AABBCCDDEEFF';

describe('ACBA WAY4 signer & checkout', () => {
  it('builds length-prefixed MAC source using UTF-8 byte lengths and signs sha1/sha256/sha512', async () => {
    const fields = { ORDER: '000042', AMOUNT: '1500.00' };
    const order = ['ORDER', 'AMOUNT', 'MISSING'];
    assert.equal(buildMacSource(fields, order), '600004271500.00-');

    // Armenian UTF-8 byte length check: 'Ա' is 2 UTF-8 bytes
    assert.equal(buildMacSource({ DESC: 'Ա' }, ['DESC']), '2Ա');

    for (const algo of ['sha1', 'sha256', 'sha512']) {
      const sig = await signFields(fields, order, SECRET_HEX, algo, 'auto');
      assert.equal(await verifyFields(fields, order, sig, SECRET_HEX, algo, 'auto'), true);
      assert.equal(await verifyFields(fields, order, sig, '', algo, 'auto'), false);
    }

    await assert.rejects(() => signFields(fields, order, '   ', 'sha256'));
  });

  it('matches PHP AcbaWay4DriverTest checkout fields and verifies callbacks', async () => {
    const config = {
      environment: 'test' as const,
      merchantId: '000000000000001',
      terminalId: '12345678',
      secretKey: SECRET_HEX,
      macAlgorithm: 'sha256',
      merchantName: 'Oonak Shop',
      merchantUrl: 'https://shop.am',
    };

    const form = await buildCheckoutForm(config, {
      orderId: 42,
      amount: 15000,
      currency: 'AMD',
      description: 'Order #42',
      returnUrl: 'https://shop.am/return',
      language: 'hy',
      timestamp: '20261217120000',
      nonce: 'AABBCCDDEEFF00112233445566778899',
      extra: {
        browserIP: '203.0.113.10',
        browserLanguage: 'hy-AM',
        ignoredKey: 'should-not-appear',
      },
    });

    assert.equal(form.ok, true);
    if (!form.ok) return;

    assert.equal(form.gatewayOrderId, '000042');
    assert.equal(form.trtype, '1');
    assert.equal(form.formFields.AMOUNT, '15000.00');
    assert.equal(form.formFields.CURRENCY, 'AMD');
    assert.equal(form.formFields.LANG, 'hy');
    assert.ok(form.formFields.P_SIGN);
    assert.ok(form.formFields.M_INFO);

    const decodedMInfo = JSON.parse(Buffer.from(form.formFields.M_INFO, 'base64').toString('utf8'));
    assert.deepEqual(decodedMInfo, { browserLanguage: 'hy-AM', browserIP: '203.0.113.10' });

    const validReq = await verifyFields(
      form.formFields,
      AUTH_REQUEST_FIELDS,
      form.formFields.P_SIGN,
      SECRET_HEX,
      'sha256',
      'auto',
    );
    assert.equal(validReq, true);

    // Unsupported currency fails cleanly
    const badCurrency = await buildCheckoutForm(config, {
      orderId: 100001,
      amount: 5000,
      currency: 'GBP',
      returnUrl: 'https://shop.am/return',
    });
    assert.equal(badCurrency.ok, false);
    if (!badCurrency.ok) {
      assert.equal(badCurrency.code, 'UNSUPPORTED_CURRENCY');
    }

    // Signed callback verification
    const cbFields: Record<string, string> = {
      TERMINAL: '12345678',
      TRTYPE: '1',
      ORDER: '000042',
      AMOUNT: '15000.00',
      CURRENCY: 'AMD',
      ACTION: '0',
      RC: '00',
      APPROVAL: '123456',
      RRN: '123456789012',
      INT_REF: 'INTREF01',
      TIMESTAMP: '20261217120100',
      NONCE: '11223344556677889900AABBCCDDEEFF',
    };
    cbFields.P_SIGN = await signFields(cbFields, RESPONSE_FIELDS, SECRET_HEX, 'sha256', 'auto');

    const cbResult = await verifyCallback(config, cbFields);
    assert.equal(cbResult.verified, true);
    assert.equal(cbResult.approved, true);

    const tampered = await verifyCallback(config, { ...cbFields, AMOUNT: '1.00' });
    assert.equal(tampered.verified, false);
    assert.equal(tampered.approved, false);
  });
});
