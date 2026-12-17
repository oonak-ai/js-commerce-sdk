# `@oonak/commerce-sdk`

Zero-dependency TypeScript SDK for **HDM.TAX** fiscal e-receipts and **Armenian vPOS payment signing** (ACBA Bank WAY4 CGI 3.5.3 + ISO 4217 currency helpers).

Built on standard `fetch` and Web Crypto (`crypto.subtle`) — works out of the box in **Node.js 20+**, **Next.js App Router**, **Bun**, and **Cloudflare Workers / Edge runtimes**. Dual ESM + CommonJS builds with full TypeScript declarations.

- Hub: [oonatools.oonak.ai/tools/js-commerce-sdk](https://oonatools.oonak.ai/tools/js-commerce-sdk)
- Support: `hello@oonak.ai` · [oonatools.oonak.ai/contact](https://oonatools.oonak.ai/contact/)
- License: MIT (`Oonak / Future Systems LLC`)

## Installation

```bash
npm install @oonak/commerce-sdk
```

> **Note:** Initial npm publication is queued under the `@oonak` organization. Subpath exports allow tree-shakeable imports: `@oonak/commerce-sdk/hdm`, `@oonak/commerce-sdk/acba-way4`, and `@oonak/commerce-sdk/currency`.

## Quick Start

### 1. HDM.TAX Fiscal Receipts

```ts
import { HdmTaxClient } from '@oonak/commerce-sdk/hdm';

const hdm = new HdmTaxClient({
  environment: 'sandbox', // or 'live' (unconditionally requires https://)
  tokens: {
    sandbox: process.env.HDM_SANDBOX_TOKEN,
    live: process.env.HDM_LIVE_TOKEN,
  },
  language: 'hy',
});

// Non-destructive connectivity & credential check (GET /api/sandbox/hdm/0)
const status = await hdm.testConnection();

// Print a fiscal receipt (POST /api/sandbox/hdm/print)
const receipt = await hdm.print({
  uniqueCode: 'ORD202600042',
  cardAmount: 15000,
  items: [
    {
      adgCode: '6205',
      goodCode: 'SKU-42',
      goodName: 'Cotton Shirt',
      quantity: 1,
      price: 15000,
    },
  ],
});

if (receipt.pendingConfirmation) {
  // Never print again under a new uniqueCode; poll or reconcile with the same uniqueCode.
  console.warn('Receipt pending confirmation:', receipt.error);
}

// Fetch receipt by HDM ID (GET /api/sandbox/hdm/{id})
if (receipt.hdmId) {
  const fetched = await hdm.get(receipt.hdmId);
  console.log(fetched.fiscalCode, fetched.pdfUrl);
}
```

### 2. ACBA Bank WAY4 Signing & Callback Verification

```ts
import { buildCheckoutForm, verifyCallback } from '@oonak/commerce-sdk/acba-way4';

const config = {
  environment: 'test' as const,
  merchantId: '000000000000001',
  terminalId: '12345678',
  secretKey: process.env.ACBA_WAY4_SECRET!,
  macAlgorithm: 'sha256',
  merchantName: 'Oonak Shop',
  merchantUrl: 'https://shop.am',
};

const checkout = await buildCheckoutForm(config, {
  orderId: 42,
  amount: 15000,
  currency: 'AMD',
  description: 'Order #42',
  returnUrl: 'https://shop.am/return',
  language: 'hy',
  extra: { browserIP: '203.0.113.10', browserLanguage: 'hy-AM' },
});

if (checkout.ok) {
  // Render a POST form to checkout.formAction with checkout.formFields (includes P_SIGN & M_INFO)
}

// Verify inbound callback POST body
const result = await verifyCallback(config, req.body);
if (result.verified && result.approved) {
  // Mark order paid
}
```

### 3. Currency Helpers (Fail-Closed)

```ts
import { toNumericCurrency, toAlphaCurrency, toMinorUnits } from '@oonak/commerce-sdk/currency';

toNumericCurrency('AMD'); // '051'
toAlphaCurrency('51');    // 'AMD'
toAlphaCurrency('֏');     // 'AMD'
toAlphaCurrency('XYZ');   // null (never falls back to AMD)
toMinorUnits(1500.5, 'AMD'); // 150050
```

## Security Guarantees

- **HTTPS enforcement:** `HdmTaxClient` rejects `http://` in `live` mode unconditionally, and rejects `http://` in `sandbox` unless `allowInsecureHttp: true`.
- **No redirect credential leaks:** Outbound HDM requests set `redirect: 'error'`.
- **Automatic redaction:** API tokens and inline `X-Api-Token` / `Authorization` headers are redacted from error messages, raw response bodies, and `JSON.stringify(client)`.
- **Constant-time HMAC comparison:** `verifyFields` compares normalized uppercase hexadecimal MACs in constant time.
