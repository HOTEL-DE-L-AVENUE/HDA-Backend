const test = require('node:test');
const assert = require('node:assert/strict');
const { canViewBarOrder, canAppendToBarOrder } = require('../utils/barOrderAccess');

test('Bar hosts and servers see their own orders and shared orders once preparation starts', () => {
  const colleague = { role: 'serveur', id_admin: 14 };
  assert.equal(canViewBarOrder({ created_by: 14, statut: 'EN_ATTENTE' }, colleague), true);
  assert.equal(canViewBarOrder({ created_by: 15, statut: 'EN_ATTENTE' }, colleague), false);
  assert.equal(canViewBarOrder({ created_by: 15, statut: 'EN_PREPARATION' }, colleague), true);
  assert.equal(canViewBarOrder({ created_by: 15, statut: 'PRETE' }, colleague), true);
  assert.equal(canViewBarOrder({ created_by: 15, statut: 'SERVIE' }, colleague), false);
});

test('Bar cashier, preparation, manager, and admin roles keep the global order view', () => {
  for (const role of ['admin', 'manager', 'caisse', 'caissier', 'barman', 'water']) {
    assert.equal(canViewBarOrder({ created_by: 15, statut: 'EN_ATTENTE' }, { role }), true);
  }
});

test('only unpaid and non-cancelled Bar orders can receive appended items', () => {
  for (const status of ['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE']) {
    assert.equal(canAppendToBarOrder(status), true);
  }
  for (const status of ['ENCAISSEE', 'CLOTUREE', 'ANNULEE']) {
    assert.equal(canAppendToBarOrder(status), false);
  }
});
