const test = require('node:test');
const assert = require('node:assert/strict');
const { canServeRestaurantOrder } = require('../utils/restaurantKitchenRules');

test('empêche de servir une commande avec des plats encore en préparation', () => {
  assert.equal(canServeRestaurantOrder('EN_COURS', 1), false);
  assert.equal(canServeRestaurantOrder('PRETE', 1), false);
});

test('autorise le service quand aucune ligne cuisine ne reste à préparer', () => {
  assert.equal(canServeRestaurantOrder('EN_COURS', 0), true);
  assert.equal(canServeRestaurantOrder('PRETE', 0), true);
  assert.equal(canServeRestaurantOrder('ANNULEE', 0), false);
});
