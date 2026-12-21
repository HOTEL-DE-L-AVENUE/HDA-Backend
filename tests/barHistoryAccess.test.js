const test = require('node:test');
const assert = require('node:assert/strict');
const { getBarOrderHistoryVisibilityFilter } = require('../utils/barOrderAccess');

test('admin can view the full Bar payment history', () => {
  assert.deepEqual(getBarOrderHistoryVisibilityFilter({ role: 'admin' }), {
    sql: '1 = 1',
    values: [],
  });
});

test('cashiers can view only their own Bar payments', () => {
  const filter = getBarOrderHistoryVisibilityFilter({ role: 'caissier', id_admin: 21 });
  assert.deepEqual(filter.values, [21, 21]);
  assert.match(filter.sql, /bo\.paid_by = \?/);
  assert.match(filter.sql, /own_payment\.created_by = \?/);
});

test('hosts and servers can view only orders they created', () => {
  for (const role of ['hotesse', 'serveur']) {
    assert.deepEqual(getBarOrderHistoryVisibilityFilter({ role, id_admin: 21 }), {
      sql: 'bo.created_by = ?',
      values: [21],
    });
  }
});

test('manager and users without an id cannot view Bar payment history', () => {
  assert.equal(getBarOrderHistoryVisibilityFilter({ role: 'manager', id_admin: 21 }), null);
  assert.equal(getBarOrderHistoryVisibilityFilter({ role: 'serveur' }), null);
});
