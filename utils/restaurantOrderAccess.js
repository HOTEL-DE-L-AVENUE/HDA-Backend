const ORDER_OWNER_ROLES = new Set(['hotesse', 'serveur']);
const ADMIN_ROLES = new Set(['admin', 'super_admin', 'superadmin', 'super admin']);
const ORDER_START_ROLES = new Set([...ADMIN_ROLES, 'manager', 'caisse', 'caissier', 'croupier', 'hotesse', 'serveur']);
const ORDER_SERVE_ROLES = new Set([...ADMIN_ROLES, 'manager', 'hotesse', 'serveur', 'caisse', 'caissier', 'croupier']);

function getRestaurantOrderOwnerId(user) {
  const role = String(user?.role || '').toLowerCase();
  if (!ORDER_OWNER_ROLES.has(role)) return undefined;

  const userId = Number(user?.id_admin ?? user?.id);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

function canAccessRestaurantOrder(order, user) {
  const ownerId = getRestaurantOrderOwnerId(user);
  if (ownerId === undefined) return true;
  return ownerId !== null && Number(order?.created_by) === ownerId;
}

function canViewRestaurantOrder(order, user) {
  if (String(user?.role || '').toLowerCase() === 'hotesse') {
    const ownerId = getRestaurantOrderOwnerId(user);
    return ownerId !== null && Number(order?.created_by) === ownerId;
  }
  const ownerId = getRestaurantOrderOwnerId(user);
  if (ownerId === undefined) return true;
  if (ownerId === null) return false;
  if (Number(order?.created_by) === ownerId) return true;
  return ['EN_COURS', 'PRETE'].includes(String(order?.statut || '').toUpperCase());
}

function canUserStartRestaurantOrder(user) {
  return ORDER_START_ROLES.has(String(user?.role || '').toLowerCase());
}

function canUserServeRestaurantOrder(user) {
  return ORDER_SERVE_ROLES.has(String(user?.role || '').toLowerCase());
}

function canModifyRestaurantOrderMetadata(order, actorRole, actorUserId, updates) {
  const role = String(actorRole || '').toLowerCase();
  if (!ORDER_OWNER_ROLES.has(role)) return true;
  if (actorUserId != null && Number(order?.created_by) === Number(actorUserId)) return true;

  const sameText = (requested, current) => String(requested || '') === String(current || '');
  const samePaymentMethod = sameText(updates.moyenPaiementPrevu, order?.moyen_paiement_prevu)
    || (!order?.moyen_paiement_prevu && String(updates.moyenPaiementPrevu || '') === 'ESPECES');
  return Number(updates.clientId || 0) === Number(order?.client_id || 0)
    && Number(updates.tableId || 0) === Number(order?.table_id || 0)
    && sameText(updates.notes, order?.notes)
    && sameText(updates.locationType, order?.location_type)
    && sameText(updates.specialPersonName, order?.special_person_name)
    && Number(updates.hotelReservationId || 0) === Number(order?.hotel_reservation_id || 0)
    && Number(updates.roomId || 0) === Number(order?.room_id || 0)
    && samePaymentMethod;
}

function isEditableRestaurantOrderStatus(status) {
  return ['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE'].includes(String(status || '').toUpperCase());
}

function canCancelRestaurantOrder(order, user) {
  const role = String(user?.role || '').toLowerCase();
  const status = String(order?.statut || '').toUpperCase();
  if (!['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE'].includes(status)) return false;
  if (ADMIN_ROLES.has(role) || ['manager', 'croupier'].includes(role)) return true;
  return false;
}

module.exports = {
  getRestaurantOrderOwnerId,
  canAccessRestaurantOrder,
  canViewRestaurantOrder,
  canUserStartRestaurantOrder,
  canUserServeRestaurantOrder,
  canModifyRestaurantOrderMetadata,
  isEditableRestaurantOrderStatus,
  canCancelRestaurantOrder,
};
