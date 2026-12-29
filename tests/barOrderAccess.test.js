const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canViewBarOrder,
  canAppendToBarOrder,
  canAppendToBarOrderByUser,
  canModifyBarOrderMetadata,
  canUserStartBarOrder,
  canStartBarOrder,
  canUserMarkBarOrderReady,
  canUserServeBarOrder,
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

test('only active Bar orders can receive appended items', () => {
  for (const status of ['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE']) {
    assert.equal(canAppendToBarOrder(status), true);
  }
  for (const status of ['ENCAISSEE', 'CLOTUREE', 'ANNULEE']) {
    assert.equal(canAppendToBarOrder(status), false);
  }
  assert.equal(canAppendToBarOrder('UNKNOWN'), false);
});

test('the order author and admins can add articles to an active table order', () => {
  const order = { created_by: 14 };
  assert.equal(canAppendToBarOrderByUser(order, { role: 'serveur', id_admin: 14 }), true);
  assert.equal(canAppendToBarOrderByUser(order, { role: 'serveur', id_admin: 15 }), false);
  for (const role of ['admin', 'manager', 'caisse', 'caissier', 'barman', 'water']) {
    assert.equal(canAppendToBarOrderByUser(order, { role, id_admin: 15 }), true);
  }
  assert.equal(canAppendToBarOrderByUser({ created_by: null }, { role: 'admin', id_admin: 14 }), true);
  assert.equal(canAppendToBarOrderByUser(order, { role: 'hotesse', id_admin: 15 }), false);
});

test('only the owner hostess can cancel their waiting order; managers can cancel unpaid orders', () => {
  const waitingOrder = { created_by: 14, statut: 'EN_ATTENTE' };
  assert.equal(canCancelBarOrder(waitingOrder, { role: 'hotesse', id_admin: 14 }), true);
  assert.equal(canCancelBarOrder(waitingOrder, { role: 'serveur', id_admin: 15 }), false);
  assert.equal(canCancelBarOrder(waitingOrder, { role: 'serveur', id_admin: 14 }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'EN_PREPARATION' }, { role: 'hotesse', id_admin: 14 }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'SERVIE' }, { role: 'manager' }), true);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'EN_ATTENTE' }, { role: 'barman' }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'SERVIE', montant_paye: 100 }, { role: 'manager' }), false);
  assert.equal(canCancelBarOrder({ ...waitingOrder, statut: 'ENCAISSEE' }, { role: 'admin' }), false);
});

test('cashiers can manage Bar order lifecycle while hostesses start only their own orders', () => {
  for (const role of ['admin', 'manager', 'caisse', 'caissier', 'barman', 'water', 'hotesse', 'croupier', 'receptioniste']) {
    assert.equal(canUserStartBarOrder({ role }), true);
  }
  for (const role of ['admin', 'manager', 'caisse', 'caissier']) {
    assert.equal(canUserMarkBarOrderReady({ role }), true);
  }
  for (const role of ['hotesse', 'serveur', 'barman', 'water']) {
    assert.equal(canUserMarkBarOrderReady({ role }), false);
  }
  for (const role of ['admin', 'manager', 'caisse', 'caissier']) {
    assert.equal(canUserServeBarOrder({ role }), true);
  }
  for (const role of ['hotesse', 'serveur']) {
    assert.equal(canUserServeBarOrder({ role }), false);
  }

  const hostessOrder = { created_by: 14 };
  assert.equal(canStartBarOrder(hostessOrder, { role: 'hotesse', id_admin: 14 }), true);
  assert.equal(canStartBarOrder(hostessOrder, { role: 'hotesse', id_admin: 15 }), false);
  assert.equal(canStartBarOrder(hostessOrder, { role: 'caisse', id_admin: 15 }), true);
});

test('a different server or hostess can add items without changing Bar order metadata', () => {
  const order = {
    created_by: 14,
    client_name: 'Client',
    table_id: 3,
    nombre_personnes: 2,
    moyen_paiement: 'ESPECES',
    observation: 'VIP',
  };
  const unchanged = {
    clientName: 'Client',
    tableId: 3,
    nombrePersonnes: 2,
    moyenPaiement: 'ESPECES',
    observation: 'VIP',
  };
  assert.equal(canModifyBarOrderMetadata(order, 'serveur', 15, unchanged), true);
  assert.equal(canModifyBarOrderMetadata(order, 'hotesse', 15, { ...unchanged, tableId: 4 }), false);
  assert.equal(canModifyBarOrderMetadata(order, 'serveur', 14, { ...unchanged, tableId: 4 }), true);
  assert.equal(canModifyBarOrderMetadata(order, 'admin', 15, { ...unchanged, tableId: 4 }), true);
});

test('hard deletion is blocked for paid or payment-bearing Bar orders', () => {
  assert.equal(canHardDeleteBarOrder({ statut: 'EN_ATTENTE', has_payment_rows: false }), true);
  assert.equal(canHardDeleteBarOrder({ statut: 'ANNULEE', has_payment_rows: false }), true);
  assert.equal(canHardDeleteBarOrder({ statut: 'ENCAISSEE', has_payment_rows: false }), false);
  assert.equal(canHardDeleteBarOrder({ statut: 'SERVIE', has_payment_rows: true }), false);
});
