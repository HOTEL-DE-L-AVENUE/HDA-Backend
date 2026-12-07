const SHARED_ACTIVE_STATUSES = new Set(['EN_PREPARATION', 'PRETE']);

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
  return !['ENCAISSEE', 'CLOTUREE', 'ANNULEE'].includes(String(orderStatus || '').toUpperCase());
}

module.exports = { canViewBarOrder, getBarOrderVisibilityFilter, canAppendToBarOrder };
