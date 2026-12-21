# `@oonak/commerce-sdk`

Zero-dependency TypeScript SDK for **HDM.TAX** fiscal e-receipts and **all 9 Armenian payment gateways**:
- **Bank Card Gateways:** ACBA Bank (WAY4 CGI 3.5.3), Ameriabank (vPOS 3.1), Inecobank (PG v1.3), ArCa / BPC IPay (AraratBank, Converse Bank, ArmEconomBank)
- **E-Wallets & BNPL:** Idram & Rocket Line, Telcell Wallet, FastShift Wallet
- **Utilities:** Fail-closed ISO 4217 currency & minor-unit helpers (`AMD`, `USD`, `EUR`, `RUB`)

Built on standard `fetch` and Web Crypto (`crypto.subtle`) — works out of the box in **Node.js 20+**, **Next.js App Router**, **Bun**, and **Cloudflare Workers / Edge runtimes**. Dual ESM + CommonJS builds with full TypeScript declarations.

- npm: [npmjs.com/package/@oonak/commerce-sdk](https://www.npmjs.com/package/@oonak/commerce-sdk)
- Hub: [oonatools.oonak.ai/tools/js-commerce-sdk](https://oonatools.oonak.ai/tools/js-commerce-sdk)
- Support: `hello@oonak.ai` · [oonatools.oonak.ai/contact](https://oonatools.oonak.ai/contact/)
- License: MIT (`Oonak / Future Systems LLC`)

## Installation

```bash
npm install @oonak/commerce-sdk
```

Tree-shakeable subpath exports:
- `@oonak/commerce-sdk/hdm`
- `@oonak/commerce-sdk/acba-way4`
- `@oonak/commerce-sdk/ameria-vpos`
- `@oonak/commerce-sdk/ineco`
- `@oonak/commerce-sdk/arca-ipay`
- `@oonak/commerce-sdk/idram`
- `@oonak/commerce-sdk/telcell`
- `@oonak/commerce-sdk/fastshift`
- `@oonak/commerce-sdk/currency`

## Quick Start

### 1. HDM.TAX Fiscal Receipts

```ts
import { HdmTaxClient } from '@oonak/commerce-sdk/hdm';

const hdm = new HdmTaxClient({
  environment: 'sandbox', // or 'live'
  tokens: {
    sandbox: process.env.HDM_SANDBOX_TOKEN,
    live: process.env.HDM_LIVE_TOKEN,
  },
  language: 'hy',
});

const status = await hdm.testConnection();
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
```

### 2. ACBA Bank (WAY4 CGI 3.5.3)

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
});

const result = await verifyCallback(config, req.body);
```

### 3. Ameriabank (vPOS 3.1)

```ts
import { AmeriaVposClient } from '@oonak/commerce-sdk/ameria-vpos';

const ameria = new AmeriaVposClient({
  environment: 'test',
  clientId: process.env.AMERIA_CLIENT_ID!,
  username: process.env.AMERIA_USERNAME!,
  password: process.env.AMERIA_PASSWORD!,
  testOrderIdOffset: 2800000,
});

const init = await ameria.initPayment({
  orderId: 42,
  amount: 15000,
  currency: 'AMD',
  returnUrl: 'https://shop.am/api/ameria/return',
  language: 'hy',
});

// Authoritative server-to-server verification on BackURL return
const status = await ameria.verifyCallback(req.query);
// Capture pre-auth or refund:
// await ameria.confirmPayment(status.paymentId, 15000);
// await ameria.refundPayment(status.paymentId, 5000);
```

### 4. Inecobank (Payment Gateway v1.3)

```ts
import { InecoClient } from '@oonak/commerce-sdk/ineco';

const ineco = new InecoClient({
  username: process.env.INECO_USERNAME!,
  password: process.env.INECO_PASSWORD!,
  transactionMode: 'sale', // or 'preauth'
});

const reg = await ineco.registerOrder({
  orderNumber: 'ORD-42',
  amount: 15000,
  currency: 'AMD',
  returnUrl: 'https://shop.am/api/ineco/return',
  language: 'hy',
});

const status = await ineco.verifyCallback(req.query);
```

### 5. ArCa / BPC IPay (AraratBank, Converse Bank, ArmEconomBank)

```ts
import { ArcaIpayClient } from '@oonak/commerce-sdk/arca-ipay';

const arca = new ArcaIpayClient({
  bank: 'araratbank', // 'araratbank' | 'conversebank' | 'armeconombank' | 'arca'
  environment: 'test',
  username: process.env.ARARAT_AMD_USER!,
  password: process.env.ARARAT_AMD_PASS!,
  currencyCredentials: {
    USD: { username: process.env.ARARAT_USD_USER!, password: process.env.ARARAT_USD_PASS! },
  },
});

const reg = await arca.registerOrder({
  orderNumber: 'ORD-42',
  amount: 50,
  currency: 'USD',
  returnUrl: 'https://shop.am/api/ararat/return',
});

const status = await arca.verifyCallback(req.query, 'USD');
```

### 6. Idram & Rocket Line

```ts
import { buildIdramCheckoutForm, verifyIdramCallback } from '@oonak/commerce-sdk/idram';

const idramConfig = {
  recAccount: process.env.IDRAM_REC_ACCOUNT!,
  secretKey: process.env.IDRAM_SECRET_KEY!,
};

const form = buildIdramCheckoutForm(idramConfig, {
  billNo: '77100200',
  amount: 4500,
  description: 'Order #77100200',
});

// Handles both EDP_PRECHECK=YES and signed EDP_CHECKSUM confirmations
const cb = verifyIdramCallback(idramConfig, req.body);
```

### 7. Telcell Wallet

```ts
import { buildTelcellCheckoutForm, verifyTelcellCallback } from '@oonak/commerce-sdk/telcell';

const telcellConfig = {
  issuer: process.env.TELCELL_ISSUER!,
  shopKey: process.env.TELCELL_SHOP_KEY!,
};

const form = buildTelcellCheckoutForm(telcellConfig, {
  issuerId: '88123456',
  amount: 2500,
  description: 'Order #88123456',
});

const cb = verifyTelcellCallback(telcellConfig, req.body);
```

### 8. FastShift Wallet

```ts
import { FastshiftClient } from '@oonak/commerce-sdk/fastshift';

const fastshift = new FastshiftClient({
  environment: 'test',
  bearerToken: process.env.FASTSHIFT_BEARER_TOKEN!,
});

const reg = await fastshift.registerOrder({
  amount: 4500,
  callbackUrl: 'https://shop.am/api/fastshift/return',
  description: 'Order #42',
});

const status = await fastshift.verifyCallback(req.body);
```

### 9. Currency Helpers (Fail-Closed)

```ts
import { toNumericCurrency, toAlphaCurrency, toMinorUnits } from '@oonak/commerce-sdk/currency';

toNumericCurrency('AMD'); // '051'
toAlphaCurrency('51');    // 'AMD'
toAlphaCurrency('֏');     // 'AMD'
toAlphaCurrency('XYZ');   // null (never falls back to AMD)
toMinorUnits(1500.5, 'AMD'); // 150050
```

## Security Guarantees

- **HTTPS enforcement:** All REST gateway clients and `HdmTaxClient` require `https://` base URLs.
- **Authoritative verification:** Ameriabank, Inecobank, ArCa IPay, and FastShift always verify payment state server-to-server; browser returns are never trusted blindly.
- **Fail-closed parsing:** Incomplete status responses, unknown currencies, missing sums, or mismatched `order_number` / `Opaque` tokens fail closed (`verified: false`).
- **Constant-time verification:** HMAC (`P_SIGN`, Ameriabank `Opaque`) and MD5 (`EDP_CHECKSUM`, Telcell `checksum`) signatures are compared in constant time.
