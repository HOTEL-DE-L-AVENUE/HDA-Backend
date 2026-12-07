function canServeRestaurantOrder(orderStatus, pendingKitchenItems) {
  const status = String(orderStatus || '').toUpperCase();
  return ['EN_COURS', 'PRETE'].includes(status) && Number(pendingKitchenItems) === 0;
}

module.exports = { canServeRestaurantOrder };
