const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canServeRestaurantOrder,
  getRestaurantStatusAfterStart,
} = require('../utils/restaurantKitchenRules');

test('empêche de servir une commande avec des plats encore en préparation', () => {
  assert.equal(canServeRestaurantOrder('EN_COURS', 1), false);
  assert.equal(canServeRestaurantOrder('PRETE', 1), false);
});

test('autorise le service quand aucune ligne cuisine ne reste à préparer', () => {
  assert.equal(canServeRestaurantOrder('EN_COURS', 0), false);
  assert.equal(canServeRestaurantOrder('PRETE', 0), true);
  assert.equal(canServeRestaurantOrder('ANNULEE', 0), false);
});

test('démarrer envoie les plats à la cuisine et passe directement à prête sans ligne cuisine', () => {
  assert.equal(getRestaurantStatusAfterStart(2, 2), 'EN_COURS');
  assert.equal(getRestaurantStatusAfterStart(2, 0), 'PRETE');
  assert.equal(getRestaurantStatusAfterStart(0, 0), 'PRETE');
});
