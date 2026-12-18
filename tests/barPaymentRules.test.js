const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeBarOrderPayments,
  canCorrectBarOrderPayment,
  normalizeBarOrderPaymentCorrection,
} = require('../utils/barPaymentRules');

test('Bar accepts mixed and partial payments within the remaining balance', () => {
  assert.deepEqual(normalizeBarOrderPayments([
    { moyen_paiement: 'MVOLA', montant: 20000 },
    { moyen_paiement: 'ESPECES', montant: 10000 },
  ], 50000), {
    payments: [
      { moyen_paiement: 'MVOLA', montant: 20000, credit_person: null },
      { moyen_paiement: 'ESPECES', montant: 10000, credit_person: null },
    ],
    total: 30000,
  });
});

test('Bar payment validation rejects duplicate methods, non-positive amounts, and overpayment', () => {
  assert.throws(() => normalizeBarOrderPayments([
    { moyen_paiement: 'ESPECES', montant: 10000 },
    { moyen_paiement: 'ESPECES', montant: 5000 },
  ], 30000), /une seule fois/);
  assert.throws(() => normalizeBarOrderPayments([
    { moyen_paiement: 'MVOLA', montant: 0 },
  ], 30000), /entier positif/);
  assert.throws(() => normalizeBarOrderPayments([
    { moyen_paiement: 'TPE', montant: 40000 },
  ], 30000), /dépasse le solde/);
});

test('Bar credit payments require and preserve the debtor name', () => {
  assert.deepEqual(normalizeBarOrderPayments([
    { moyen_paiement: 'CREDIT', montant: 2000, credit_person: '  Aina  ' },
  ], 5000), {
    payments: [{ moyen_paiement: 'CREDIT', montant: 2000, credit_person: 'Aina' }],
    total: 2000,
  });
  assert.throws(() => normalizeBarOrderPayments([
    { moyen_paiement: 'CREDIT', montant: 2000 },
  ], 5000), /nom de la personne est obligatoire/);
});

test('Bar cashiers can correct only their own payment in their active session', () => {
  const payment = { created_by: 5, cashier_session_id: 21, moyen_paiement: 'ESPECES' };
  const session = { id: 21, user_id: 5, fermeture_at: null };
  assert.equal(canCorrectBarOrderPayment(payment, { role: 'caissier', id_admin: 5 }, session), true);
  assert.equal(canCorrectBarOrderPayment(payment, { role: 'caissier', id_admin: 6 }, session), false);
  assert.equal(canCorrectBarOrderPayment(payment, { role: 'caissier', id_admin: 5 }, { ...session, fermeture_at: '2026-12-07 10:00:00' }), false);
  assert.equal(canCorrectBarOrderPayment(payment, { role: 'manager', id_admin: 6 }, null), true);
  assert.equal(canCorrectBarOrderPayment(payment, { role: 'admin', id_admin: 6 }, null), true);
});

test('Bar payment corrections require a reason and a different method', () => {
  const payment = { created_by: 5, cashier_session_id: 21, moyen_paiement: 'ESPECES' };
  const session = { id: 21, user_id: 5, fermeture_at: null };
  assert.deepEqual(normalizeBarOrderPaymentCorrection({
    payment,
    method: 'MVOLA',
    reason: 'Terminal choisi par erreur',
    user: { role: 'caissier', id_admin: 5 },
    activeSession: session,
  }), { moyen_paiement: 'MVOLA', credit_person: null, motif: 'Terminal choisi par erreur' });
  assert.deepEqual(normalizeBarOrderPaymentCorrection({
    payment,
    method: 'CREDIT',
    creditPerson: 'Aina',
    reason: 'Crédit client',
    user: { role: 'admin' },
  }), { moyen_paiement: 'CREDIT', credit_person: 'Aina', motif: 'Crédit client' });
  assert.throws(() => normalizeBarOrderPaymentCorrection({
    payment,
    method: 'CREDIT',
    reason: 'Crédit client',
    user: { role: 'admin' },
  }), /nom de la personne est obligatoire/);
  assert.throws(() => normalizeBarOrderPaymentCorrection({
    payment,
    method: 'ESPECES',
    reason: 'Même mode',
    user: { role: 'admin' },
  }), /différent/);
  assert.throws(() => normalizeBarOrderPaymentCorrection({
    payment,
    method: 'MVOLA',
    reason: '',
    user: { role: 'admin' },
  }), /obligatoire/);
});
