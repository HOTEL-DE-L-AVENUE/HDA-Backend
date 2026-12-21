const ApiError = require('./ApiError');

const MAX_ORDER_DISCOUNT_PERCENT = 100;
const ADMIN_ROLES = new Set(['admin', 'super_admin', 'superadmin', 'super admin']);
const CASHIER_ROLES = new Set(['caisse', 'caissier']);

function normalizeDiscountedItem(item, priceField) {
  const catalogPrice = Number(item.prix_catalogue ?? item[priceField] ?? item.prix ?? 0);
  if (!Number.isFinite(catalogPrice) || catalogPrice < 0) {
    throw ApiError.badRequest('Le prix de l’article est invalide.');
  }
  const isOffered = Boolean(item.offert);
  const price = isOffered ? 0 : catalogPrice;
  return {
    ...item,
    [priceField]: price,
    ...(priceField === 'prix' ? { prix_unitaire: price } : {}),
    prix_catalogue: catalogPrice,
    remise_pourcentage: 0,
  };
}

function normalizeOrderDiscountPercent(value) {
  const discount = Number(value ?? 0);
  if (!Number.isFinite(discount) || discount < 0 || discount > MAX_ORDER_DISCOUNT_PERCENT) {
    throw ApiError.badRequest(`La remise globale doit être comprise entre 0 et ${MAX_ORDER_DISCOUNT_PERCENT} %.`);
  }
  return discount;
}

function calculateDiscountedOrderTotal(subtotal, discountPercent) {
  const discountAmount = Math.round((Number(subtotal) * discountPercent / 100 + Number.EPSILON) * 100) / 100;
  return Math.max(0, Math.round((Number(subtotal) - discountAmount + Number.EPSILON) * 100) / 100);
}

function canManageOrderDiscount(actorRole) {
  const role = String(actorRole || '').trim().toLowerCase();
  return ADMIN_ROLES.has(role) || CASHIER_ROLES.has(role);
}

module.exports = {
  MAX_ORDER_DISCOUNT_PERCENT,
  normalizeDiscountedItem,
  normalizeOrderDiscountPercent,
  calculateDiscountedOrderTotal,
  canManageOrderDiscount,
};
