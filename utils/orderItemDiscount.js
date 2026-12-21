const ApiError = require('./ApiError');

const MAX_ORDER_ITEM_DISCOUNT_PERCENT = 15;
const DISCOUNT_OWNER_ROLES = new Set(['hotesse', 'serveur']);
const ADMIN_ROLES = new Set(['admin', 'super_admin', 'superadmin', 'super admin']);

function normalizeDiscountedItem(item, priceField) {
  const discount = Number(item.remise_pourcentage ?? 0);
  const catalogPrice = Number(item.prix_catalogue ?? item[priceField] ?? item.prix ?? 0);
  if (!Number.isFinite(discount) || discount < 0 || discount > MAX_ORDER_ITEM_DISCOUNT_PERCENT) {
    throw ApiError.badRequest(`La remise doit être comprise entre 0 et ${MAX_ORDER_ITEM_DISCOUNT_PERCENT} %.`);
  }
  if (!Number.isFinite(catalogPrice) || catalogPrice < 0) {
    throw ApiError.badRequest('Le prix de l’article est invalide.');
  }
  const isOffered = Boolean(item.offert);
  const appliedDiscount = isOffered ? 0 : discount;
  const price = isOffered ? 0 : Math.round((catalogPrice * (1 - appliedDiscount / 100) + Number.EPSILON) * 100) / 100;
  return {
    ...item,
    [priceField]: price,
    ...(priceField === 'prix' ? { prix_unitaire: price } : {}),
    prix_catalogue: catalogPrice,
    remise_pourcentage: appliedDiscount,
  };
}

function canApplyOrderItemDiscount(actorRole, actorUserId, orderCreatorId) {
  const role = String(actorRole || '').trim().toLowerCase();
  if (ADMIN_ROLES.has(role)) return true;
  const userId = Number(actorUserId);
  return DISCOUNT_OWNER_ROLES.has(role)
    && Number.isSafeInteger(userId)
    && userId > 0
    && Number(orderCreatorId) === userId;
}

function assertOrderItemDiscountAllowed(items, actorRole, actorUserId, orderCreatorId) {
  if ((items || []).some((item) => Number(item.remise_pourcentage) > 0)
      && !canApplyOrderItemDiscount(actorRole, actorUserId, orderCreatorId)) {
    throw ApiError.forbidden('Seul le créateur de la commande ou un administrateur peut appliquer une remise.');
  }
}

module.exports = {
  MAX_ORDER_ITEM_DISCOUNT_PERCENT,
  normalizeDiscountedItem,
  canApplyOrderItemDiscount,
  assertOrderItemDiscountAllowed,
};
