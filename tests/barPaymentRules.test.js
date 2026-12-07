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
      { moyen_paiement: 'MVOLA', montant: 20000 },
      { moyen_paiement: 'ESPECES', montant: 10000 },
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
  }), { moyen_paiement: 'MVOLA', motif: 'Terminal choisi par erreur' });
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
