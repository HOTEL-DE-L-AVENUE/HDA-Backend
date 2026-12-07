const PAYMENT_METHODS = new Set([
  'ESPECES', 'TPE', 'MVOLA', 'ORANGE_MONEY', 'CARTE', 'VIREMENT', 'CREDIT', 'GRATUIT',
]);

function normalizeRestaurantPayments(payments, balanceDue) {
  const remaining = Number(balanceDue);
  if (!Number.isSafeInteger(remaining) || remaining <= 0) {
    throw new Error('Aucun solde valide ne peut être encaissé.');
  }
  if (!Array.isArray(payments) || payments.length === 0) {
    throw new Error('Ajoutez au moins un mode de paiement.');
  }

  const seenMethods = new Set();
  const normalized = payments.map((item) => {
    const method = String(item?.moyen_paiement || '').trim().toUpperCase();
    const amount = Number(item?.montant);
    if (!PAYMENT_METHODS.has(method)) throw new Error('Un mode de paiement est invalide.');
    if (seenMethods.has(method)) throw new Error('Un mode de paiement ne peut être sélectionné qu’une seule fois.');
    seenMethods.add(method);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error(`Le montant du mode ${method} doit être un nombre entier positif.`);
    }
    return { moyen_paiement: method, montant: amount };
  });

  const total = normalized.reduce((sum, item) => sum + item.montant, 0);
  if (!Number.isSafeInteger(total) || total > remaining) {
    throw new Error('Le montant encaissé dépasse le solde restant à payer.');
  }

  return { payments: normalized, total };
}

function canCorrectRestaurantPayment(payment, user, activeSession) {
  const role = String(user?.role || '').toLowerCase();
  const userId = Number(user?.id_admin);
  if (role === 'admin' || role === 'manager') return true;
  const isOwnOpenSessionPayment = ['caisse', 'caissier'].includes(role)
    && Number(payment?.created_by) === userId
    && Number(payment?.cashier_session_id) > 0
    && Number(payment?.cashier_session_id) === Number(activeSession?.id)
    && Number(activeSession?.user_id) === userId
    && !activeSession?.fermeture_at;
  return isOwnOpenSessionPayment;
}

function getRestaurantPaymentStatus(currentStatus, balanceAfterPayment) {
  if (Number(balanceAfterPayment) <= 0) return 'PAYEE';
  return ['PAYE', 'PAYEE'].includes(String(currentStatus || '').toUpperCase())
    ? 'SERVIE'
    : String(currentStatus || '').toUpperCase();
}

function normalizeRestaurantPaymentCorrection({ payment, method, reason, user, activeSession }) {
  const correctionReason = String(reason || '').trim();
  const normalizedMethod = String(method || '').trim().toUpperCase();

  if (!correctionReason) throw new Error('Le motif de correction est obligatoire.');
  if (correctionReason.length > 500) throw new Error('Le motif ne peut pas dépasser 500 caractères.');
  if (!PAYMENT_METHODS.has(normalizedMethod)) throw new Error('Le nouveau mode de paiement est invalide.');
  if (normalizedMethod === String(payment?.moyen_paiement || '').trim().toUpperCase()) {
    throw new Error('Choisissez un mode différent du mode de paiement actuel.');
  }

  if (!canCorrectRestaurantPayment(payment, user, activeSession)) {
    throw new Error('La correction est réservée à l’auteur du paiement pendant sa session ouverte, ou à la direction.');
  }

  return { moyen_paiement: normalizedMethod, motif: correctionReason };
}

module.exports = {
  PAYMENT_METHODS,
  normalizeRestaurantPayments,
  normalizeRestaurantPaymentCorrection,
  canCorrectRestaurantPayment,
  getRestaurantPaymentStatus,
};
