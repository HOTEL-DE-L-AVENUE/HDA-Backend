function canServeRestaurantOrder(orderStatus, pendingKitchenItems) {
  const status = String(orderStatus || '').toUpperCase();
  return status === 'PRETE' && Number(pendingKitchenItems) === 0;
}

function getRestaurantStatusAfterStart(kitchenItemCount, pendingKitchenItems) {
  return Number(kitchenItemCount) === 0 || Number(pendingKitchenItems) === 0
    ? 'PRETE'
    : 'EN_COURS';
}

module.exports = { canServeRestaurantOrder, getRestaurantStatusAfterStart };
