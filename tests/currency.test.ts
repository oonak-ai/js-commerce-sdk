import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AMD_SYMBOL,
  currencyDecimals,
  formatDecimal,
  fromMinorUnits,
  isSupportedCurrency,
  toAlphaCurrency,
  toMinorUnits,
  toNumericCurrency,
} from '../dist/esm/currency.js';

describe('currency helpers', () => {
  it('maps ISO 4217 alpha/numeric/symbol codes and fails closed on unknown', () => {
    assert.equal(toNumericCurrency('AMD'), '051');
    assert.equal(toNumericCurrency('usd'), '840');
    assert.equal(toNumericCurrency('EUR'), '978');
    assert.equal(toNumericCurrency('RUB'), '643');
    assert.equal(toNumericCurrency('XYZ'), null);

    assert.equal(toAlphaCurrency('051'), 'AMD');
    assert.equal(toAlphaCurrency('51'), 'AMD');
    assert.equal(toAlphaCurrency(AMD_SYMBOL), 'AMD');
    assert.equal(toAlphaCurrency(' 978 '), 'EUR');
    assert.equal(toAlphaCurrency(''), null);
    assert.equal(toAlphaCurrency('999'), null);
  });

  it('converts major and minor units accurately', () => {
    assert.equal(currencyDecimals('AMD'), 2);
    assert.equal(currencyDecimals('AMD', true), 0);
    assert.equal(currencyDecimals('UNKNOWN'), null);

    assert.equal(toMinorUnits(1500.5, 'AMD'), 150050);
    assert.equal(toMinorUnits(1500.5, 'AMD', true), 1501);
    assert.equal(toMinorUnits(10, 'UNKNOWN'), null);

    assert.equal(fromMinorUnits(150050, 'AMD'), 1500.5);
    assert.equal(fromMinorUnits(1501, 'AMD', true), 1501);
    assert.equal(fromMinorUnits(100, 'UNKNOWN'), null);

    assert.equal(formatDecimal(1500), '1500.00');
    assert.equal(formatDecimal(-0, 2), '0.00');
    assert.equal(isSupportedCurrency('051', ['AMD', 'USD']), true);
    assert.equal(isSupportedCurrency('GBP', ['AMD', 'USD']), false);
  });
});
