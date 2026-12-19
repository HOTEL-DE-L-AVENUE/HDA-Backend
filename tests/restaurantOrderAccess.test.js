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
const restaurantModel = require('../models/restaurantModel');
const { activeOrderByTableHandler } = require('../controllers/restaurantController');

test('crée les tables standard manquantes même si les IDs ne correspondent pas aux numéros', () => {
  const missing = restaurantModel.getMissingStandardRestaurantTableNumbers([
    { id: 2, numero: 'TB1' },
    { id: 18, numero: 'T3' },
  ]);
  assert.deepEqual(missing, [2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
});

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
    table_id: null,
    moyen_paiement_prevu: 'ESPECES',
    notes: 'Sans sauce',
    location_type: 'Chambre',
    special_person_name: 'Aina Rabe — Chambre 101',
    hotel_reservation_id: 25,
    room_id: 3,
  };
  const unchanged = {
    clientId: 0,
    tableId: 0,
    moyenPaiementPrevu: 'ESPECES',
    notes: 'Sans sauce',
    locationType: 'Chambre',
    specialPersonName: 'Aina Rabe — Chambre 101',
    hotelReservationId: 25,
    roomId: 3,
  };

  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, unchanged), true);
  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, { ...unchanged, notes: 'Avec sauce' }), false);
  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, { ...unchanged, tableId: 8 }), false);
  assert.equal(canModifyRestaurantOrderMetadata(order, 'hotesse', 15, { ...unchanged, hotelReservationId: 26 }), false);
});

test('n’autorise l’ajout que sur une commande Restaurant encore active', () => {
  assert.equal(isEditableRestaurantOrderStatus('EN_ATTENTE'), true);
  assert.equal(isEditableRestaurantOrderStatus('EN_COURS'), true);
  assert.equal(isEditableRestaurantOrderStatus('PRETE'), true);
  assert.equal(isEditableRestaurantOrderStatus('SERVIE'), true);
  assert.equal(isEditableRestaurantOrderStatus('PAYEE'), false);
  assert.equal(isEditableRestaurantOrderStatus('ANNULEE'), false);
});

test('partage le détail du ticket occupé uniquement lorsque le statut le permet', async () => {
  const originalActiveOrderByTable = restaurantModel.activeOrderByTable;
  restaurantModel.activeOrderByTable = async () => ({
    id: 8,
    table_id: 4,
    created_by: 12,
    statut: 'EN_COURS',
    creator_prenom: 'Aina',
    creator_nom: 'Rakoto',
    client_prenom: 'Aina',
    client_nom: 'Rabe',
    special_person_name: 'Aina Rabe — Chambre 101',
    created_at: '2026-12-07 12:00:00',
    montant_total: 25000,
    items: [{ product_nom: 'Plat confidentiel', quantite: 2 }],
  });
  const response = {
    status(status) { this.statusCode = status; return this; },
    json(body) { this.body = body; return body; },
  };

  try {
    await activeOrderByTableHandler({ params: { tableId: '4' }, user: { role: 'serveur', id_admin: 13 } }, response);
    assert.deepEqual(response.body.data, {
      occupied: true,
      can_add: false,
      table_id: 4,
      statut: 'EN_COURS',
      creator_name: 'Aina Rakoto',
      details_available: true,
      client_nom: 'Rabe',
      client_prenom: 'Aina',
      special_person_name: 'Aina Rabe — Chambre 101',
      created_at: '2026-12-07 12:00:00',
      montant_total: 25000,
      items: [{
        product_nom: 'Plat confidentiel',
        quantite: 2,
        consommation: null,
        cuisson: null,
        statut_cuisine: null,
      }],
    });

    const ownerResponse = {
      status(status) { this.statusCode = status; return this; },
      json(body) { this.body = body; return body; },
    };
    await activeOrderByTableHandler({ params: { tableId: '4' }, user: { role: 'serveur', id_admin: 12 } }, ownerResponse);
    assert.equal(ownerResponse.body.data.can_add, true);
    assert.equal(ownerResponse.body.data.items[0].product_nom, 'Plat confidentiel');

    restaurantModel.activeOrderByTable = async () => ({
      table_id: 4,
      created_by: 12,
      statut: 'EN_ATTENTE',
      creator_prenom: 'Aina',
      creator_nom: 'Rakoto',
      items: [{ product_nom: 'Plat confidentiel', quantite: 2 }],
    });
    const pendingResponse = {
      status(status) { this.statusCode = status; return this; },
      json(body) { this.body = body; return body; },
    };
    await activeOrderByTableHandler({ params: { tableId: '4' }, user: { role: 'serveur', id_admin: 13 } }, pendingResponse);
    assert.deepEqual(pendingResponse.body.data, {
      occupied: true,
      can_add: false,
      table_id: 4,
      statut: 'EN_ATTENTE',
      creator_name: 'Aina Rakoto',
      details_available: false,
    });
  } finally {
    restaurantModel.activeOrderByTable = originalActiveOrderByTable;
  }
});

test('réserve l’annulation aux commandes en attente de l’hôtesse propriétaire et à la direction', () => {
  const pendingOrder = { created_by: 12, statut: 'EN_ATTENTE' };
  assert.equal(canCancelRestaurantOrder(pendingOrder, { role: 'hotesse', id_admin: 12 }), true);
  assert.equal(canCancelRestaurantOrder(pendingOrder, { role: 'hotesse', id_admin: 13 }), false);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'EN_COURS' }, { role: 'hotesse', id_admin: 12 }), false);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'SERVIE' }, { role: 'manager' }), true);
  assert.equal(canCancelRestaurantOrder({ ...pendingOrder, statut: 'PAYEE' }, { role: 'admin' }), false);
});
