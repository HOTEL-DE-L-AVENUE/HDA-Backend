const ORDER_OWNER_ROLES = new Set(['hotesse', 'serveur']);

function getRestaurantOrderOwnerId(user) {
  const role = String(user?.role || '').toLowerCase();
  if (!ORDER_OWNER_ROLES.has(role)) return undefined;

  const userId = Number(user?.id_admin);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

function canAccessRestaurantOrder(order, user) {
  const ownerId = getRestaurantOrderOwnerId(user);
  if (ownerId === undefined) return true;
  return ownerId !== null && Number(order?.created_by) === ownerId;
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
    && samePaymentMethod;
}

function isEditableRestaurantOrderStatus(status) {
  return ['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE'].includes(String(status || '').toUpperCase());
}

function canCancelRestaurantOrder(order, user) {
  const role = String(user?.role || '').toLowerCase();
  const status = String(order?.statut || '').toUpperCase();
  if (!['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE'].includes(status)) return false;
  if (role === 'admin' || role === 'manager') return true;
  return role === 'hotesse'
    && status === 'EN_ATTENTE'
    && canAccessRestaurantOrder(order, user);
}

module.exports = {
  getRestaurantOrderOwnerId,
  canAccessRestaurantOrder,
  canModifyRestaurantOrderMetadata,
  isEditableRestaurantOrderStatus,
  canCancelRestaurantOrder,
};
