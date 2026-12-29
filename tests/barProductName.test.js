const test = require('node:test');
const assert = require('node:assert/strict');
const { isSimilarBarProductName } = require('../models/barProduct.model');

test('bar product names match punctuation and accent variants', () => {
  assert.equal(isSimilarBarProductName('J&B (70 cl)', 'JB 70cl'), true);
  assert.equal(isSimilarBarProductName("Gordon's", 'Gordons'), true);
  assert.equal(isSimilarBarProductName('Café', 'Cafe'), true);
});

test('bar product names allow distinct formats but match an unspecified format', () => {
  assert.equal(isSimilarBarProductName('Whisky 70 cl', 'Whisky 1 L'), false);
  assert.equal(isSimilarBarProductName('Whisky 70 cl', 'Whisky'), true);
});
