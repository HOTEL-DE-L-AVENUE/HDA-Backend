const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateDiscountedOrderTotal,
  normalizeOrderDiscountPercent,
  canManageOrderDiscount,
} = require('../utils/orderItemDiscount');

test('applies a global percentage to the full order subtotal', () => {
  assert.equal(calculateDiscountedOrderTotal(50000, 50), 25000);
  assert.equal(calculateDiscountedOrderTotal(50000, 25), 37500);
});

test('accepts discounts above 15 percent and rejects rates over 100 percent', () => {
  assert.equal(normalizeOrderDiscountPercent(50), 50);
  assert.throws(() => normalizeOrderDiscountPercent(100.01), /100 %/);
});

test('only cashiers and administrators can manage order discounts', () => {
  for (const role of ['caisse', 'caissier', 'admin', 'super_admin']) {
    assert.equal(canManageOrderDiscount(role), true);
  }
  for (const role of ['hotesse', 'serveur', 'manager', 'barman']) {
    assert.equal(canManageOrderDiscount(role), false);
  }
});
