const SHARED_ACTIVE_STATUSES = new Set(['EN_PREPARATION', 'PRETE']);
const ORDER_OWNER_ROLES = new Set(['hotesse', 'serveur']);
const ORDER_START_ROLES = new Set(['admin', 'manager', 'caisse', 'caissier', 'barman', 'water', 'hotesse', 'serveur']);
const ORDER_READY_ROLES = new Set(['admin', 'manager', 'barman', 'water']);
const ORDER_SERVE_ROLES = new Set(['admin', 'manager', 'hotesse', 'serveur']);

function getUserId(user) {
  const id = Number(user?.id_admin ?? user?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function canViewBarOrder(order, user) {
  const role = String(user?.role || '').toLowerCase();
  if (['admin', 'manager', 'caisse', 'caissier', 'barman', 'water'].includes(role)) return true;
  if (!['hotesse', 'serveur'].includes(role)) return false;

  const userId = getUserId(user);
  if (userId === null) return false;
  return Number(order?.created_by) === userId
    || SHARED_ACTIVE_STATUSES.has(String(order?.statut || '').toUpperCase());
}

function getBarOrderVisibilityFilter(user) {
  const role = String(user?.role || '').toLowerCase();
  if (!['hotesse', 'serveur'].includes(role)) return { sql: '1 = 1', values: [] };
  const userId = getUserId(user);
  if (userId === null) return { sql: '1 = 0', values: [] };
  return {
    sql: "(bo.created_by = ? OR bo.statut IN ('EN_PREPARATION', 'PRETE'))",
    values: [userId],
  };
}

function canAppendToBarOrder(orderStatus) {
  return ['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE'].includes(String(orderStatus || '').toUpperCase());
}

function canAppendToBarOrderByUser(order, user) {
  const role = String(user?.role || '').toLowerCase();
  if (['caisse', 'caissier'].includes(role)) return false;
  if (!ORDER_OWNER_ROLES.has(role)) {
    return ['admin', 'manager', 'barman', 'water'].includes(role);
  }
  const userId = getUserId(user);
  return userId !== null && Number(order?.created_by) === userId;
}

function canModifyBarOrderMetadata(order, actorRole, actorUserId, updates) {
  const role = String(actorRole || '').toLowerCase();
  if (['caisse', 'caissier'].includes(role)) return false;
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
  if (['admin', 'manager'].includes(role)) return true;

  if (role !== 'hotesse' || status !== 'EN_ATTENTE') return false;
  const userId = getUserId(user);
  return userId !== null && Number(order?.created_by) === userId;
}

function canHardDeleteBarOrder(order) {
  const status = String(order?.statut || '').toUpperCase();
  return !order?.has_payment_rows && !['ENCAISSEE', 'CLOTUREE'].includes(status);
}

module.exports = {
  canViewBarOrder,
  getBarOrderVisibilityFilter,
  canAppendToBarOrder,
  canAppendToBarOrderByUser,
  canModifyBarOrderMetadata,
  canUserStartBarOrder,
  canUserMarkBarOrderReady,
  canUserServeBarOrder,
  canCancelBarOrder,
  canHardDeleteBarOrder,
};
