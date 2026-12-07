const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canViewBarOrder,
  canAppendToBarOrder,
  canAppendToBarOrderByUser,
  canCancelBarOrder,
  canHardDeleteBarOrder,
} = require('../utils/barOrderAccess');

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

test('only the author of an active table order can add articles to its ticket', () => {
  const order = { created_by: 14 };
  assert.equal(canAppendToBarOrderByUser(order, { role: 'serveur', id_admin: 14 }), true);
  assert.equal(canAppendToBarOrderByUser(order, { role: 'serveur', id_admin: 15 }), false);
  assert.equal(canAppendToBarOrderByUser({ created_by: null }, { role: 'admin', id_admin: 14 }), false);
});

test('only the owner can cancel their waiting order; managers can cancel unpaid orders', () => {
  const waitingOrder = { created_by: 14, statut: 'EN_ATTENTE' };
  assert.equal(canCancelBarOrder(waitingOrder, { role: 'hotesse', id_admin: 14 }), true);
  assert.equal(canCancelBarOrder(waitingOrder, { role: 'serveur', id_admin: 15 }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'EN_PREPARATION' }, { role: 'hotesse', id_admin: 14 }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'SERVIE' }, { role: 'manager' }), true);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'EN_ATTENTE' }, { role: 'barman' }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'SERVIE', montant_paye: 100 }, { role: 'manager' }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'ENCAISSEE' }, { role: 'admin' }), false);
});

test('hard deletion is blocked for paid or payment-bearing Bar orders', () => {
  assert.equal(canHardDeleteBarOrder({ statut: 'EN_ATTENTE', has_payment_rows: false }), true);
  assert.equal(canHardDeleteBarOrder({ statut: 'ANNULEE', has_payment_rows: false }), true);
  assert.equal(canHardDeleteBarOrder({ statut: 'ENCAISSEE', has_payment_rows: false }), false);
  assert.equal(canHardDeleteBarOrder({ statut: 'SERVIE', has_payment_rows: true }), false);
});
