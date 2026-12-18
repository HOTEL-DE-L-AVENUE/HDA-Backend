const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeRestaurantPayments,
  normalizeRestaurantPaymentCorrection,
  getRestaurantPaymentStatus,
} = require('../utils/restaurantPaymentRules');

test('accepte les paiements mixtes et partiels sans dépasser le solde', () => {
  assert.deepEqual(normalizeRestaurantPayments([
    { moyen_paiement: 'MVOLA', montant: 12000 },
    { moyen_paiement: 'ESPECES', montant: 3000 },
  ], 20000), {
    payments: [
      { moyen_paiement: 'MVOLA', montant: 12000, credit_person: null },
      { moyen_paiement: 'ESPECES', montant: 3000, credit_person: null },
    ],
    total: 15000,
  });
});

test('rejette les montants invalides, les doublons et le dépassement du solde', () => {
  assert.throws(() => normalizeRestaurantPayments([], 1000), /au moins un mode/);
  assert.throws(() => normalizeRestaurantPayments([{ moyen_paiement: 'ESPECES', montant: 0 }], 1000), /positif/);
  assert.throws(() => normalizeRestaurantPayments([
    { moyen_paiement: 'ESPECES', montant: 500 },
    { moyen_paiement: 'ESPECES', montant: 500 },
  ], 1000), /une seule fois/);
  assert.throws(() => normalizeRestaurantPayments([{ moyen_paiement: 'TPE', montant: 1200 }], 1000), /dépasse/);
});

test('exige et conserve le nom du débiteur pour les paiements à crédit', () => {
  assert.deepEqual(normalizeRestaurantPayments([
    { moyen_paiement: 'CREDIT', montant: 2000, credit_person: '  Aina  ' },
  ], 5000), {
    payments: [{ moyen_paiement: 'CREDIT', montant: 2000, credit_person: 'Aina' }],
    total: 2000,
  });
  assert.throws(() => normalizeRestaurantPayments([
    { moyen_paiement: 'CREDIT', montant: 2000 },
  ], 5000), /nom de la personne est obligatoire/);
});

test('autorise la correction par le caissier uniquement pour son paiement et sa session ouverte', () => {
  const payment = { created_by: 7, cashier_session_id: 12 };
  const user = { id_admin: 7, role: 'caisse' };

  assert.deepEqual(normalizeRestaurantPaymentCorrection({
    payment,
    method: 'ESPECES',
    reason: 'Erreur de sélection',
    user,
    activeSession: { id: 12, user_id: 7 },
  }), { moyen_paiement: 'ESPECES', credit_person: null, motif: 'Erreur de sélection' });

  assert.throws(() => normalizeRestaurantPaymentCorrection({
    payment,
    method: 'ESPECES',
    reason: 'Erreur de sélection',
    user,
    activeSession: { id: 12, user_id: 7, fermeture_at: '2026-12-07 10:00:00' },
  }), /session ouverte/);
  assert.throws(() => normalizeRestaurantPaymentCorrection({
    payment: { ...payment, moyen_paiement: 'ESPECES' },
    method: 'ESPECES',
    reason: 'Vérification',
    user,
    activeSession: { id: 12, user_id: 7 },
  }), /mode différent/);
  assert.throws(() => normalizeRestaurantPaymentCorrection({
    payment,
    method: 'ESPECES',
    reason: 'Erreur de sélection',
    user: { ...user, id_admin: 8 },
    activeSession: { id: 12, user_id: 7 },
  }), /session ouverte/);
});

test('admin et manager peuvent corriger hors session ; motif obligatoire', () => {
  for (const role of ['admin', 'manager']) {
    assert.deepEqual(normalizeRestaurantPaymentCorrection({
      payment: { created_by: null, cashier_session_id: null },
      method: 'MVOLA',
      reason: 'Correction validée',
      user: { id_admin: 1, role },
      activeSession: null,
    }), { moyen_paiement: 'MVOLA', credit_person: null, motif: 'Correction validée' });
  }

  assert.deepEqual(normalizeRestaurantPaymentCorrection({
    payment: { created_by: null, cashier_session_id: null },
    method: 'CREDIT',
    creditPerson: 'Aina',
    reason: 'Crédit client',
    user: { id_admin: 1, role: 'admin' },
    activeSession: null,
  }), { moyen_paiement: 'CREDIT', credit_person: 'Aina', motif: 'Crédit client' });
  assert.throws(() => normalizeRestaurantPaymentCorrection({
    payment: { created_by: null, cashier_session_id: null },
    method: 'CREDIT',
    reason: 'Crédit client',
    user: { id_admin: 1, role: 'admin' },
  }), /nom de la personne est obligatoire/);
  assert.throws(() => normalizeRestaurantPaymentCorrection({
    payment: {},
    method: 'MVOLA',
    reason: ' ',
    user: { role: 'admin' },
  }), /motif/);
});

test('une commande reste servie après un paiement partiel et devient payée au solde nul', () => {
  assert.equal(getRestaurantPaymentStatus('SERVIE', 5000), 'SERVIE');
  assert.equal(getRestaurantPaymentStatus('SERVIE', 0), 'PAYEE');
  assert.equal(getRestaurantPaymentStatus('PAYEE', 5000), 'SERVIE');
});
