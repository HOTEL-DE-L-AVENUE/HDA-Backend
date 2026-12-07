const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getRestaurantOrderOwnerId,
  canAccessRestaurantOrder,
  canViewRestaurantOrder,
  canUserStartRestaurantOrder,
  canUserServeRestaurantOrder,
  canModifyRestaurantOrderMetadata,
  isEditableRestaurantOrderStatus,
  canCancelRestaurantOrder,
} = require('../utils/restaurantOrderAccess');

test('limite les listes de serveurs et hôtesses à leur propre identifiant', () => {
  assert.equal(getRestaurantOrderOwnerId({ role: 'hotesse', id_admin: 12 }), 12);
  assert.equal(getRestaurantOrderOwnerId({ role: 'SERVEUR', id_admin: 34 }), 34);
});

test('ne donne pas de portée propriétaire aux rôles de caisse et de gestion', () => {
  assert.equal(getRestaurantOrderOwnerId({ role: 'caissier', id_admin: 12 }), undefined);
  assert.equal(getRestaurantOrderOwnerId({ role: 'admin', id_admin: 1 }), undefined);
});

test('ne permet la lecture directe d’une commande qu’à son propriétaire', () => {
  const order = { created_by: 12 };
  assert.equal(canAccessRestaurantOrder(order, { role: 'hotesse', id_admin: 12 }), true);
  assert.equal(canAccessRestaurantOrder(order, { role: 'hotesse', id_admin: 13 }), false);
  assert.equal(canAccessRestaurantOrder(order, { role: 'caisse', id_admin: 13 }), true);
  assert.equal(canAccessRestaurantOrder(order, { role: 'hotesse' }), false);
});

test('partage les commandes démarrées et prêtes avec les hôtesses et serveurs autorisés', () => {
  const otherHostess = { role: 'hotesse', id_admin: 13 };
  assert.equal(canViewRestaurantOrder({ created_by: 12, statut: 'EN_ATTENTE' }, otherHostess), false);
  assert.equal(canViewRestaurantOrder({ created_by: 12, statut: 'EN_COURS' }, otherHostess), true);
  assert.equal(canViewRestaurantOrder({ created_by: 12, statut: 'PRETE' }, otherHostess), true);
  assert.equal(canViewRestaurantOrder({ created_by: 12, statut: 'SERVIE' }, otherHostess), false);
  assert.equal(canViewRestaurantOrder({ created_by: 12, statut: 'PAYEE' }, { role: 'manager' }), true);
});

test('applique les rôles distincts pour démarrer et servir une commande', () => {
  assert.equal(canUserStartRestaurantOrder({ role: 'caissier' }), true);
  assert.equal(canUserStartRestaurantOrder({ role: 'cuisine' }), false);
  assert.equal(canUserServeRestaurantOrder({ role: 'serveur' }), true);
  assert.equal(canUserServeRestaurantOrder({ role: 'caisse' }), false);
});

test('permet à une autre hôtesse d’ajouter des articles sans changer les informations du ticket', () => {
  const order = {
    created_by: 12,
    client_id: null,
    table_id: 7,
    moyen_paiement_prevu: 'ESPECES',
    notes: 'Sans sauce',
    location_type: null,
    special_person_name: null,
  };
  const unchanged = {
    clientId: 0,
    tableId: 7,
    moyenPaiementPrevu: 'ESPECES',
    notes: 'Sans sauce',
    locationType: undefined,
    specialPersonName: undefined,
  };

  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, unchanged), true);
  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, { ...unchanged, notes: 'Avec sauce' }), false);
  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, { ...unchanged, tableId: 8 }), false);
});

test('n’autorise l’ajout que sur une commande Restaurant encore active', () => {
  assert.equal(isEditableRestaurantOrderStatus('EN_ATTENTE'), true);
  assert.equal(isEditableRestaurantOrderStatus('EN_COURS'), true);
  assert.equal(isEditableRestaurantOrderStatus('PRETE'), true);
  assert.equal(isEditableRestaurantOrderStatus('SERVIE'), true);
  assert.equal(isEditableRestaurantOrderStatus('PAYEE'), false);
  assert.equal(isEditableRestaurantOrderStatus('ANNULEE'), false);
});

test('réserve l’annulation aux commandes en attente de l’hôtesse propriétaire et à la direction', () => {
  const pendingOrder = { created_by: 12, statut: 'EN_ATTENTE' };
  assert.equal(canCancelRestaurantOrder(pendingOrder, { role: 'hotesse', id_admin: 12 }), true);
  assert.equal(canCancelRestaurantOrder(pendingOrder, { role: 'hotesse', id_admin: 13 }), false);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'EN_COURS' }, { role: 'hotesse', id_admin: 12 }), false);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'SERVIE' }, { role: 'manager' }), true);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'PAYEE' }, { role: 'admin' }), false);
});
