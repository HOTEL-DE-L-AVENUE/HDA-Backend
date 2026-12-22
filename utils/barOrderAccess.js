const ORDER_OWNER_ROLES = new Set(['hotesse']);
const ADMIN_ROLES = new Set(['admin', 'super_admin', 'superadmin', 'super admin']);
const ORDER_START_ROLES = new Set([...ADMIN_ROLES, 'manager', 'receptioniste', 'croupier', 'caisse', 'caissier', 'barman', 'water', 'hotesse']);
const ORDER_READY_ROLES = new Set([...ADMIN_ROLES, 'manager', 'caisse', 'caissier', 'croupier']);
const ORDER_SERVE_ROLES = new Set([...ADMIN_ROLES, 'manager', 'barman', 'water', 'caisse', 'caissier', 'croupier']);

function getUserId(user) {
  const id = Number(user?.id_admin ?? user?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function canViewBarOrder(order, user) {
  const role = String(user?.role || '').toLowerCase();
  if (ADMIN_ROLES.has(role) || ['manager', 'caisse', 'caissier', 'croupier', 'barman', 'water'].includes(role)) return true;
  if (role !== 'hotesse') return false;

  const userId = getUserId(user);
  if (userId === null) return false;
  return Number(order?.created_by) === userId;
}

function getBarOrderVisibilityFilter(user) {
  const role = String(user?.role || '').toLowerCase();
  if (role !== 'hotesse') return { sql: '1 = 1', values: [] };
  const userId = getUserId(user);
  if (userId === null) return { sql: '1 = 0', values: [] };
  return {
    sql: 'bo.created_by = ?',
    values: [userId],
  };
}

function getBarOrderHistoryVisibilityFilter(user) {
  const role = String(user?.role || '').trim().toLowerCase();
  if (ADMIN_ROLES.has(role)) return { sql: '1 = 1', values: [] };
  if (role === 'croupier') return { sql: '1 = 1', values: [] };

  const userId = getUserId(user);
  if (userId === null) return null;

  if (['caisse', 'caissier'].includes(role)) {
    return {
      sql: `(bo.paid_by = ? OR EXISTS (
        SELECT 1 FROM bar_order_payments own_payment
         WHERE own_payment.order_id = bo.id AND own_payment.created_by = ?
      ))`,
      values: [userId, userId],
    };
  }
  if (['hotesse', 'serveur'].includes(role)) {
    return { sql: 'bo.created_by = ?', values: [userId] };
  }
  return null;
}

function canAppendToBarOrder(orderStatus) {
  return ['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE'].includes(String(orderStatus || '').toUpperCase());
}

function canAppendToBarOrderByUser(order, user) {
  const role = String(user?.role || '').toLowerCase();
  if (!order || ['caisse', 'caissier'].includes(role)) return false;
  if (ADMIN_ROLES.has(role)) return true;
  const userId = getUserId(user);
  return userId !== null && Number(order.created_by) === userId;
}

function canModifyBarOrderMetadata(order, actorRole, actorUserId, updates) {
  const role = String(actorRole || '').toLowerCase();
  if (['caisse', 'caissier'].includes(role)) {
    // Cashiers manage service regardless of who opened the order/table.
    return true;
  }
  if (!ORDER_OWNER_ROLES.has(role)) return true;

  const userId = Number(actorUserId);
  if (Number.isSafeInteger(userId) && userId > 0 && Number(order?.created_by) === userId) return true;

  const currentClient = String(order?.client_name || '').trim() || 'Client anonyme';
  const requestedClient = String(updates.clientName || '').trim() || 'Client anonyme';
  const requestedTable = updates.tableId === undefined
    ? Number(order?.table_id) || null
    : Number(updates.tableId) || null;
  const currentValue = (value) => value == null ? '' : String(value);

  return currentClient === requestedClient
    && (Number(order?.table_id) || null) === requestedTable
    && Number(order?.nombre_personnes || 1) === Number(updates.nombrePersonnes || 1)
    && String(order?.moyen_paiement || 'ESPECES') === String(updates.moyenPaiement || 'ESPECES')
    && currentValue(order?.observation) === currentValue(updates.observation)
    && (Number(order?.hotel_reservation_id) || null) === (Number(updates.hotelReservationId) || null)
    && (Number(order?.room_id) || null) === (Number(updates.roomId) || null)
    && currentValue(order?.room_guest_name) === currentValue(updates.roomGuestName)
    && Boolean(order?.room_account_paid) === Boolean(updates.roomAccountPaid);
}

function canUserStartBarOrder(user) {
  return ORDER_START_ROLES.has(String(user?.role || '').toLowerCase());
}

function canUserMarkBarOrderReady(user) {
  return ORDER_READY_ROLES.has(String(user?.role || '').toLowerCase());
}

function canUserServeBarOrder(user) {
  return ORDER_SERVE_ROLES.has(String(user?.role || '').toLowerCase());
}

function canCancelBarOrder(order, user) {
  const role = String(user?.role || '').toLowerCase();
  const status = String(order?.statut || '').toUpperCase();
  const hasPayments = Boolean(order?.has_payments) || Number(order?.montant_paye || 0) > 0;
  if (hasPayments || !['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE'].includes(status)) return false;
  if (ADMIN_ROLES.has(role) || ['manager', 'croupier'].includes(role)) return true;

  return false;
}

function canHardDeleteBarOrder(order) {
  const status = String(order?.statut || '').toUpperCase();
  return !order?.has_payment_rows && !['ENCAISSEE', 'CLOTUREE'].includes(status);
}

module.exports = {
  canViewBarOrder,
  getBarOrderVisibilityFilter,
  getBarOrderHistoryVisibilityFilter,
  canAppendToBarOrder,
  canAppendToBarOrderByUser,
  canModifyBarOrderMetadata,
  canUserStartBarOrder,
  canUserMarkBarOrderReady,
  canUserServeBarOrder,
  canCancelBarOrder,
  canHardDeleteBarOrder,
};
