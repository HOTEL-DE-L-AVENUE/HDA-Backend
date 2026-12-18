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
    const creditPerson = String(item?.credit_person || '').trim();
    if (method === 'CREDIT' && !creditPerson) {
      throw new Error('Le nom de la personne est obligatoire pour un paiement à crédit.');
    }
    if (creditPerson.length > 255) throw new Error('Le nom de la personne ne peut pas dépasser 255 caractères.');
    return { moyen_paiement: method, montant: amount, credit_person: method === 'CREDIT' ? creditPerson : null };
  });

  const total = normalized.reduce((sum, item) => sum + item.montant, 0);
  if (!Number.isSafeInteger(total) || total > remaining) {
    throw new Error('Le montant encaissé dépasse le solde restant à payer.');
  }

  return { payments: normalized, total };
}

function canCorrectRestaurantPayment(payment, user, activeSession) {
  const role = String(user?.role || '').toLowerCase();
  if (['admin', 'manager'].includes(role)) return true;
  if (!['caisse', 'caissier'].includes(role)) return false;
  return Boolean(
    activeSession
    && !activeSession.fermeture_at
    && Number(activeSession.user_id) === Number(user?.id_admin)
    && Number(payment?.created_by) === Number(user?.id_admin)
    && Number(payment?.cashier_session_id) === Number(activeSession.id),
  );
}

function getRestaurantPaymentStatus(currentStatus, balanceAfterPayment) {
  if (Number(balanceAfterPayment) <= 0) return 'PAYEE';
  return ['PAYE', 'PAYEE'].includes(String(currentStatus || '').toUpperCase())
    ? 'SERVIE'
    : String(currentStatus || '').toUpperCase();
}

function normalizeRestaurantPaymentCorrection({ payment, method, reason, creditPerson, user, activeSession }) {
  const correctionReason = String(reason || '').trim();
  const normalizedMethod = String(method || '').trim().toUpperCase();
  const normalizedCreditPerson = String(creditPerson || '').trim();

  if (!correctionReason) throw new Error('Le motif de correction est obligatoire.');
  if (correctionReason.length > 500) throw new Error('Le motif ne peut pas dépasser 500 caractères.');
  if (!PAYMENT_METHODS.has(normalizedMethod)) throw new Error('Le nouveau mode de paiement est invalide.');
  if (normalizedMethod === String(payment?.moyen_paiement || '').trim().toUpperCase()) {
    throw new Error('Choisissez un mode différent du mode de paiement actuel.');
  }

  if (!canCorrectRestaurantPayment(payment, user, activeSession)) {
    if (['caisse', 'caissier'].includes(String(user?.role || '').toLowerCase())) {
      throw new Error('Une session ouverte de caisse est nécessaire pour corriger ce paiement.');
    }
    throw new Error('La correction du mode de paiement est réservée à la caisse et à l’administrateur.');
  }

  if (normalizedMethod === 'CREDIT' && !normalizedCreditPerson) {
    throw new Error('Le nom de la personne est obligatoire pour un paiement à crédit.');
  }
  if (normalizedCreditPerson.length > 255) throw new Error('Le nom de la personne ne peut pas dépasser 255 caractères.');
  return {
    moyen_paiement: normalizedMethod,
    credit_person: normalizedMethod === 'CREDIT' ? normalizedCreditPerson : null,
    motif: correctionReason,
  };
}

module.exports = {
  PAYMENT_METHODS,
  normalizeRestaurantPayments,
  normalizeRestaurantPaymentCorrection,
  canCorrectRestaurantPayment,
  getRestaurantPaymentStatus,
};
