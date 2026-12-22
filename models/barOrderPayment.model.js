const { pool, withTransaction } = require('../config/db');
const ApiError = require('../utils/ApiError');
const {
  normalizeBarOrderPayments,
  normalizeBarOrderPaymentCorrection,
} = require('../utils/barPaymentRules');
const {
  normalizeOrderDiscountPercent,
  calculateDiscountedOrderTotal,
  canManageOrderDiscount,
} = require('../utils/orderItemDiscount');

let schemaReady;

async function ensureBarOrderPaymentSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS bar_order_payments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          order_id BIGINT UNSIGNED NOT NULL,
          moyen_paiement VARCHAR(30) NOT NULL,
          credit_person VARCHAR(255) NULL,
          montant DECIMAL(10,2) NOT NULL,
          date_paiement DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          created_by BIGINT UNSIGNED NULL,
          cashier_session_id BIGINT UNSIGNED NULL,
          payment_group_id BIGINT UNSIGNED NULL,
          reversal_of_payment_id BIGINT UNSIGNED NULL,
          correction_of_payment_id BIGINT UNSIGNED NULL,
          correction_reason VARCHAR(500) NULL,
          PRIMARY KEY (id),
          KEY idx_bar_order_payments_order (order_id, date_paiement),
          KEY idx_bar_order_payments_group (payment_group_id),
          KEY idx_bar_order_payments_reversal (reversal_of_payment_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      const [columns] = await pool.query('SHOW COLUMNS FROM bar_order_payments');
      if (!columns.some((column) => column.Field === 'credit_person')) {
        await pool.query('ALTER TABLE bar_order_payments ADD COLUMN credit_person VARCHAR(255) NULL AFTER moyen_paiement');
      }

      await pool.query(
        `INSERT INTO bar_order_payments (order_id, moyen_paiement, montant, date_paiement, created_by)
         SELECT bo.id, COALESCE(NULLIF(bo.moyen_paiement, ''), 'ESPECES'), bo.montant_total,
                COALESCE(bo.cloture_at, bo.created_at, NOW()), bo.created_by
           FROM bar_orders bo
          WHERE bo.statut IN ('ENCAISSEE', 'CLOTUREE')
            AND bo.montant_total > 0
            AND NOT EXISTS (
              SELECT 1 FROM bar_order_payments payment
               WHERE payment.order_id = bo.id
            )`
      );
    })().catch((error) => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

function mapPayment(row) {
  return {
    id: Number(row.id),
    order_id: Number(row.order_id),
    moyen_paiement: row.moyen_paiement,
    credit_person: row.credit_person || null,
    montant: Number(row.montant),
    date_paiement: row.date_paiement,
    created_by: row.created_by == null ? null : Number(row.created_by),
    cashier_session_id: row.cashier_session_id == null ? null : Number(row.cashier_session_id),
    payment_group_id: row.payment_group_id == null ? null : Number(row.payment_group_id),
    reversal_of_payment_id: row.reversal_of_payment_id == null ? null : Number(row.reversal_of_payment_id),
    correction_of_payment_id: row.correction_of_payment_id == null ? null : Number(row.correction_of_payment_id),
    correction_reason: row.correction_reason || null,
    is_reversed: Boolean(Number(row.is_reversed)),
  };
}

async function listBarOrderPayments(orderIds) {
  const ids = [...new Set((orderIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return new Map();
  await ensureBarOrderPaymentSchema();
  const [rows] = await pool.query(
    `SELECT payment.*,
            EXISTS (
              SELECT 1 FROM bar_order_payments reversal
               WHERE reversal.reversal_of_payment_id = payment.id
            ) AS is_reversed
       FROM bar_order_payments payment
      WHERE payment.order_id IN (?)
      ORDER BY payment.date_paiement ASC, payment.id ASC`,
    [ids]
  );
  const result = new Map();
  for (const row of rows) {
    const orderId = Number(row.order_id);
    const payments = result.get(orderId) || [];
    payments.push(mapPayment(row));
    result.set(orderId, payments);
  }
  return result;
}

async function getBarOrderPaymentHistory(orderId) {
  const byOrder = await listBarOrderPayments([orderId]);
  return byOrder.get(Number(orderId)) || [];
}

function isCashPayment(method) {
  return ['ESPECES', 'TPE', 'MVOLA', 'ORANGE_MONEY'].includes(String(method || '').toUpperCase());
}

async function insertFinancialMovement(conn, { orderId, paymentId, method, amount, reversal = false }) {
  if (!isCashPayment(method)) return;
  const positiveAmount = Math.abs(Number(amount));
  const type = reversal ? 'SORTIE' : 'ENTREE';
  const reference = reversal
    ? `BAR-ORDER-${orderId}-PAYMENT-${paymentId}-REVERSAL`
    : `BAR-ORDER-${orderId}-PAYMENT-${paymentId}`;
  await conn.query(
    `INSERT INTO financial_transactions
       (module, type_flux, montant, moyen_paiement, reference_id, ref_flux_global, description, statut_sync, created_at)
     VALUES ('BAR', ?, ?, ?, ?, ?, ?, 'SYNCED', NOW())`,
    [
      type,
      positiveAmount,
      method,
      orderId,
      reference,
      `${reversal ? 'Contrepassation' : 'Encaissement'} Bar #${orderId} — ${method}`,
    ]
  );
}

async function getOpenCashierSession(conn, userId) {
  if (!userId) return null;
  const [[session]] = await conn.query(
    `SELECT id, user_id, fermeture_at
       FROM bar_sessions
      WHERE user_id = ? AND fermeture_at IS NULL
      ORDER BY ouverture_at DESC
      LIMIT 1 FOR UPDATE`,
    [userId]
  );
  return session || null;
}

async function recordBarOrderPayments({ orderId, payments, user, remiseGlobalePourcentage }) {
  await ensureBarOrderPaymentSchema();
  const actorId = Number(user?.id_admin ?? user?.id) || null;
  return withTransaction(async (conn) => {
    const [[order]] = await conn.query(
      'SELECT id, montant_total, remise_globale_pourcentage, statut, table_id, observation, hotel_reservation_id, room_id FROM bar_orders WHERE id = ? FOR UPDATE',
      [orderId]
    );
    if (!order) throw ApiError.notFound('Commande Bar introuvable.');
    if (String(order.observation || '').trim().toUpperCase() === 'CHAMBRE'
        || Number(order.hotel_reservation_id) > 0
        || Number(order.room_id) > 0) {
      throw ApiError.conflict('Les commandes Chambre sont ajoutées au compte Hôtel et ne peuvent pas être encaissées au Bar.');
    }
    const role = String(user?.role || '').toLowerCase();
    const status = String(order.statut).toUpperCase();
    if (status !== 'SERVIE') {
      throw ApiError.conflict('La commande doit être servie par le barman avant son encaissement.');
    }

    const [[summary]] = await conn.query(
      'SELECT COALESCE(SUM(montant), 0) AS montant_paye, COUNT(*) AS payment_count FROM bar_order_payments WHERE order_id = ?',
      [orderId]
    );
    const paid = Number(summary.montant_paye || 0);
    if (remiseGlobalePourcentage !== undefined) {
      if (!canManageOrderDiscount(user?.role)) {
        throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent appliquer une remise.');
      }
      let discountPercent;
      try {
        discountPercent = normalizeOrderDiscountPercent(remiseGlobalePourcentage);
      } catch (error) {
        throw ApiError.badRequest(error.message);
      }
      if (Number(summary.payment_count) > 0
          && discountPercent !== Number(order.remise_globale_pourcentage || 0)) {
        throw ApiError.conflict('La remise ne peut plus être modifiée après un premier encaissement.');
      }
      const [[itemsSubtotal]] = await conn.query(
        'SELECT COALESCE(SUM(quantite * prix), 0) AS subtotal FROM bar_order_items WHERE order_id = ?',
        [orderId]
      );
      const total = calculateDiscountedOrderTotal(Number(itemsSubtotal.subtotal || 0), discountPercent);
      await conn.query(
        'UPDATE bar_orders SET montant_total = ?, remise_globale_pourcentage = ? WHERE id = ?',
        [total, discountPercent, orderId]
      );
      order.montant_total = total;
      order.remise_globale_pourcentage = discountPercent;
    }
    const balanceDue = Math.max(0, Number(order.montant_total || 0) - paid);
    if (balanceDue === 0 && Number(summary.payment_count) === 0) {
      await conn.query(
        'UPDATE bar_orders SET statut = ?, moyen_paiement = ?, paid_at = NOW(), paid_by = ? WHERE id = ?',
        ['ENCAISSEE', 'GRATUIT', actorId, orderId]
      );
      await conn.query("UPDATE bar_transactions SET statut = 'PAYEE' WHERE order_id = ?", [orderId]);
      if (order.table_id) {
        const [[active]] = await conn.query(
          `SELECT COUNT(*) AS total FROM bar_orders
            WHERE table_id = ? AND id <> ?
              AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')`,
          [order.table_id, orderId]
        );
        if (Number(active.total) === 0) {
          await conn.query('UPDATE bar_tables SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
        }
      }
      return {
        payment_ids: [],
        montant_encaisse: 0,
        montant_paye: 0,
        solde_restant: 0,
        payee: true,
      };
    }
    let normalized;
    try {
      normalized = normalizeBarOrderPayments(payments, balanceDue);
    } catch (error) {
      throw ApiError.badRequest(error.message);
    }

    const activeSession = await getOpenCashierSession(conn, actorId);
    let paymentGroupId = null;
    const paymentIds = [];
    for (const payment of normalized.payments) {
      const [result] = await conn.query(
        `INSERT INTO bar_order_payments
          (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id, payment_group_id)
         VALUES (?, ?, ?, ?, NOW(), ?, ?, ?)`,
        [orderId, payment.moyen_paiement, payment.credit_person, payment.montant, actorId, activeSession?.id || null, paymentGroupId]
      );
      paymentIds.push(Number(result.insertId));
      if (paymentGroupId === null) {
        paymentGroupId = Number(result.insertId);
        await conn.query('UPDATE bar_order_payments SET payment_group_id = ? WHERE id = ?', [paymentGroupId, result.insertId]);
      }
      await insertFinancialMovement(conn, {
        orderId,
        paymentId: result.insertId,
        method: payment.moyen_paiement,
        amount: payment.montant,
      });
    }

    const nextPaid = paid + normalized.total;
    const nextBalance = Math.max(0, Number(order.montant_total || 0) - nextPaid);
    const [[methods]] = await conn.query(
      `SELECT COUNT(DISTINCT moyen_paiement) AS total_methods,
              MIN(moyen_paiement) AS single_method
         FROM bar_order_payments
        WHERE order_id = ?`,
      [orderId]
    );
    const orderMethod = Number(methods.total_methods) > 1 ? 'MIXTE' : methods.single_method;
    if (nextBalance === 0) {
      await conn.query(
        'UPDATE bar_orders SET statut = ?, moyen_paiement = ?, paid_at = NOW(), paid_by = ? WHERE id = ?',
        ['ENCAISSEE', orderMethod, actorId, orderId]
      );
      await conn.query("UPDATE bar_transactions SET statut = 'PAYEE' WHERE order_id = ?", [orderId]);
      if (order.table_id) {
        const [[active]] = await conn.query(
          `SELECT COUNT(*) AS total FROM bar_orders
            WHERE table_id = ? AND id <> ?
              AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')`,
          [order.table_id, orderId]
        );
        if (Number(active.total) === 0) {
          await conn.query('UPDATE bar_tables SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
        }
      }
    } else {
      await conn.query('UPDATE bar_orders SET moyen_paiement = ?, paid_at = NOW(), paid_by = ? WHERE id = ?', [orderMethod, actorId, orderId]);
    }

    return {
      payment_ids: paymentIds,
      montant_encaisse: normalized.total,
      montant_paye: nextPaid,
      solde_restant: nextBalance,
      payee: nextBalance === 0,
    };
  });
}

async function correctBarOrderPayment({ orderId, paymentId, method, reason, creditPerson, user }) {
  await ensureBarOrderPaymentSchema();
  const actorId = Number(user?.id_admin ?? user?.id) || null;
  const role = String(user?.role || '').toLowerCase();
  return withTransaction(async (conn) => {
    const [[payment]] = await conn.query(
      `SELECT payment.id, payment.order_id, payment.moyen_paiement, payment.credit_person, payment.montant,
              payment.created_by, payment.cashier_session_id, payment.reversal_of_payment_id
         FROM bar_order_payments payment
         JOIN bar_orders order_row ON order_row.id = payment.order_id
        WHERE payment.id = ? AND payment.order_id = ?
        FOR UPDATE`,
      [paymentId, orderId]
    );
    if (!payment) throw ApiError.notFound('Paiement Bar introuvable.');
    if (Number(payment.montant) <= 0 || payment.reversal_of_payment_id) {
      throw ApiError.badRequest('Seul un paiement actif peut être corrigé.');
    }
    const [[existingReversal]] = await conn.query(
      'SELECT id FROM bar_order_payments WHERE reversal_of_payment_id = ? LIMIT 1 FOR UPDATE',
      [payment.id]
    );
    if (existingReversal) throw ApiError.conflict('Ce paiement a déjà été corrigé.');

    const activeSession = ['caisse', 'caissier'].includes(role)
      ? await getOpenCashierSession(conn, actorId)
      : null;
    let correction;
    try {
      correction = normalizeBarOrderPaymentCorrection({
        payment,
        method,
        reason,
        creditPerson,
        user,
        activeSession,
      });
    } catch (error) {
      if (error.message.startsWith('La correction est réservée')) throw ApiError.forbidden(error.message);
      throw ApiError.badRequest(error.message);
    }

    const [reversal] = await conn.query(
      `INSERT INTO bar_order_payments
        (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id,
         reversal_of_payment_id, correction_reason)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?)`,
      [orderId, payment.moyen_paiement, payment.credit_person, -Number(payment.montant), actorId, activeSession?.id || null, payment.id, correction.motif]
    );
    const [replacement] = await conn.query(
      `INSERT INTO bar_order_payments
        (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id,
         correction_of_payment_id, correction_reason, payment_group_id)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?)`,
      [orderId, correction.moyen_paiement, correction.credit_person, Number(payment.montant), actorId, activeSession?.id || null, payment.id, correction.motif, reversal.insertId]
    );
    await conn.query(
      'UPDATE bar_order_payments SET payment_group_id = ? WHERE id = ?',
      [reversal.insertId, reversal.insertId]
    );
    await insertFinancialMovement(conn, {
      orderId,
      paymentId: reversal.insertId,
      method: payment.moyen_paiement,
      amount: payment.montant,
      reversal: true,
    });
    await insertFinancialMovement(conn, {
      orderId,
      paymentId: replacement.insertId,
      method: correction.moyen_paiement,
      amount: payment.montant,
    });
    const [[activeMethods]] = await conn.query(
      `SELECT COUNT(DISTINCT payment.moyen_paiement) AS total_methods,
              MIN(payment.moyen_paiement) AS single_method
         FROM bar_order_payments payment
        WHERE payment.order_id = ? AND payment.montant > 0
          AND NOT EXISTS (
            SELECT 1 FROM bar_order_payments reversal
             WHERE reversal.reversal_of_payment_id = payment.id
          )`,
      [orderId]
    );
    const orderMethod = Number(activeMethods.total_methods) > 1
      ? 'MIXTE'
      : activeMethods.single_method || correction.moyen_paiement;
    await conn.query('UPDATE bar_orders SET moyen_paiement = ? WHERE id = ?', [orderMethod, orderId]);
    return { payment_id: Number(replacement.insertId), reversal_id: Number(reversal.insertId), motif: correction.motif };
  });
}

module.exports = {
  ensureBarOrderPaymentSchema,
  listBarOrderPayments,
  getBarOrderPaymentHistory,
  recordBarOrderPayments,
  correctBarOrderPayment,
};
