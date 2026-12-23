// models/barProductHistory.model.js
const { pool, withTransaction } = require('../config/db');
const ApiError = require('../utils/ApiError');

// Like Restaurant inventory, paid Bar orders are the source of truth. Finance
// ledger rows are not required: some valid cashier methods do not create one.
// Avoid counting order rows twice when an item snapshot exists.
const barSalesUnionSql = `
  SELECT bt.id AS sale_id, bt.order_id, bt.product_id,
         bt.quantite, bt.prix_unitaire,
         COALESCE(bo.paid_at, bo.cloture_at, bt.created_at) AS sale_at,
         CASE
           WHEN UPPER(COALESCE(bo.statut, '')) = 'CLOTUREE' OR bo.cloture_at IS NOT NULL THEN 1
           ELSE 0
         END AS is_closed,
         payment_modes.modes_paiement AS modes_paiement,
         credit_modes.credit_details AS credit_details,
         bp.nom COLLATE utf8mb4_unicode_ci AS snapshot_nom,
         bp.categorie COLLATE utf8mb4_unicode_ci AS snapshot_categorie
    FROM bar_transactions bt
    LEFT JOIN bar_orders bo ON bo.id = bt.order_id
    LEFT JOIN (
      SELECT payment.order_id,
             GROUP_CONCAT(DISTINCT payment.moyen_paiement ORDER BY payment.moyen_paiement SEPARATOR ', ') AS modes_paiement
        FROM bar_order_payments payment
       WHERE payment.montant > 0
         AND payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM bar_order_payments reversal
            WHERE reversal.reversal_of_payment_id = payment.id
         )
       GROUP BY payment.order_id
    ) payment_modes ON payment_modes.order_id = bt.order_id
    LEFT JOIN (
      SELECT payment.order_id,
             GROUP_CONCAT(DISTINCT CONCAT(payment.id, '~', COALESCE(payment.credit_person, ''), '~', payment.montant)
                          SEPARATOR '||') AS credit_details
        FROM bar_order_payments payment
       WHERE payment.moyen_paiement = 'CREDIT'
         AND payment.montant > 0
         AND payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM bar_order_payments reversal
            WHERE reversal.reversal_of_payment_id = payment.id
         )
       GROUP BY payment.order_id
    ) credit_modes ON credit_modes.order_id = bt.order_id
    LEFT JOIN bar_products bp ON bp.id = bt.product_id
   WHERE (
       (bt.order_id IS NULL AND bt.statut = 'PAYEE')
       OR (
         bt.order_id IS NOT NULL
         AND UPPER(COALESCE(bo.statut, '')) <> 'ANNULEE'
         AND (
           UPPER(COALESCE(bo.statut, '')) IN ('ENCAISSEE', 'CLOTUREE', 'PAYEE')
           OR bo.cloture_at IS NOT NULL
         )
       )
     )
     AND (bt.order_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM bar_order_items i
        WHERE i.order_id = bt.order_id
          AND COALESCE(i.source_module, 'BAR') = 'BAR'
          AND COALESCE(i.source_product_id, (
            SELECT MIN(bp_match.id) FROM bar_products bp_match
             WHERE CONVERT(TRIM(bp_match.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                 = CONVERT(TRIM(i.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
          )) = bt.product_id
     ))
  UNION ALL
  SELECT -i.id AS sale_id, bo.id AS order_id,
         COALESCE(i.source_product_id, (
           SELECT MIN(bp_match.id) FROM bar_products bp_match
            WHERE CONVERT(TRIM(bp_match.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                = CONVERT(TRIM(i.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
         ), -i.id) AS product_id,
         i.quantite, i.prix AS prix_unitaire,
         COALESCE(bo.paid_at, bo.cloture_at, bo.created_at) AS sale_at,
         CASE
           WHEN UPPER(COALESCE(bo.statut, '')) = 'CLOTUREE' OR bo.cloture_at IS NOT NULL THEN 1
           ELSE 0
         END AS is_closed,
         payment_modes.modes_paiement AS modes_paiement,
         credit_modes.credit_details AS credit_details,
         i.nom COLLATE utf8mb4_unicode_ci AS snapshot_nom,
         'Bar' COLLATE utf8mb4_unicode_ci AS snapshot_categorie
    FROM bar_order_items i
    JOIN bar_orders bo ON bo.id = i.order_id
    LEFT JOIN (
      SELECT payment.order_id,
             GROUP_CONCAT(DISTINCT payment.moyen_paiement ORDER BY payment.moyen_paiement SEPARATOR ', ') AS modes_paiement
        FROM bar_order_payments payment
       WHERE payment.montant > 0
         AND payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM bar_order_payments reversal
            WHERE reversal.reversal_of_payment_id = payment.id
         )
       GROUP BY payment.order_id
    ) payment_modes ON payment_modes.order_id = bo.id
    LEFT JOIN (
      SELECT payment.order_id,
             GROUP_CONCAT(DISTINCT CONCAT(payment.id, '~', COALESCE(payment.credit_person, ''), '~', payment.montant)
                          SEPARATOR '||') AS credit_details
        FROM bar_order_payments payment
       WHERE payment.moyen_paiement = 'CREDIT'
         AND payment.montant > 0
         AND payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM bar_order_payments reversal
            WHERE reversal.reversal_of_payment_id = payment.id
         )
       GROUP BY payment.order_id
    ) credit_modes ON credit_modes.order_id = bo.id
   WHERE COALESCE(i.source_module, 'BAR') = 'BAR'
     AND UPPER(COALESCE(bo.statut, '')) <> 'ANNULEE'
     AND (
       UPPER(COALESCE(bo.statut, '')) IN ('ENCAISSEE', 'CLOTUREE', 'PAYEE')
       OR bo.cloture_at IS NOT NULL
     )`;

async function ensureProductHistoryExclusions() {
  const { ensureBarOrderPaymentSchema } = require('./barOrderPayment.model');
  await ensureBarOrderPaymentSchema();
  await pool.query(`CREATE TABLE IF NOT EXISTS bar_product_history_exclusions (
    product_id BIGINT UNSIGNED NOT NULL,
    sale_date DATE NOT NULL,
    deleted_by BIGINT UNSIGNED NULL,
    deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (product_id, sale_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS bar_history_exclusions (
    entry_type VARCHAR(32) NOT NULL,
    entry_key VARCHAR(128) NOT NULL,
    deleted_by BIGINT UNSIGNED NULL,
    deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (entry_type, entry_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

/**
 * Récupère l'historique des produits des commandes encaissées ou clôturées.
 */
async function getProductHistory({ dateFrom, dateTo, productName, paymentMethod } = {}) {
  const { ensureBarOrderTables } = require('./barOrder.model');
  const { ensureBarTransactionsSchema } = require('./barTransaction.model');
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureProductHistoryExclusions();
  const params = [];
  const conditions = [`(
    s.is_closed = 1 OR NOT EXISTS (
      SELECT 1 FROM bar_history_exclusions deleted
       WHERE deleted.entry_type = 'PRODUCT_SALE'
         AND deleted.entry_key = CONCAT(DATE(s.sale_at), ':', s.product_id, ':', s.sale_id)
    )
  )`, `(
    s.order_id IS NULL OR s.is_closed = 1 OR NOT EXISTS (
      SELECT 1 FROM bar_history_exclusions hidden_order
       WHERE hidden_order.entry_type = 'cash_order'
         AND hidden_order.entry_key = CAST(s.order_id AS CHAR)
    )
  )`, `NOT EXISTS (
    SELECT 1 FROM bar_history_exclusions explicit_delete
     WHERE explicit_delete.entry_type = 'PRODUCT_SALE_EXPLICIT'
       AND explicit_delete.entry_key = CONCAT(DATE(s.sale_at), ':', s.product_id, ':', s.sale_id)
  )`];

  if (dateFrom) {
    conditions.push('DATE(s.sale_at) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('DATE(s.sale_at) <= ?');
    params.push(dateTo);
  }
  if (productName && String(productName).trim()) {
    conditions.push("COALESCE(bp.nom, s.snapshot_nom, CONCAT('Produit #', s.product_id)) LIKE ?");
    params.push(`%${String(productName).trim()}%`);
  }
  if (paymentMethod && String(paymentMethod).trim()) {
    conditions.push(`(
      s.order_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM bar_order_payments filter_payment
         WHERE filter_payment.order_id = s.order_id
           AND UPPER(filter_payment.moyen_paiement) = ?
           AND filter_payment.montant > 0
           AND filter_payment.reversal_of_payment_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM bar_order_payments filter_reversal
              WHERE filter_reversal.reversal_of_payment_id = filter_payment.id
           )
      )
    )`);
    params.push(String(paymentMethod).trim().toUpperCase());
  }

  const sql = `
    SELECT
      DATE(s.sale_at) AS date_vente,
      s.product_id AS product_id,
      COALESCE(bp.nom, s.snapshot_nom, CONCAT('Produit #', s.product_id)) AS produit,
      COALESCE(bp.categorie, s.snapshot_categorie, 'Autre') AS categorie,
      GROUP_CONCAT(DISTINCT COALESCE(s.modes_paiement, 'INCONNU') SEPARATOR ', ') AS modes_paiement,
      GROUP_CONCAT(DISTINCT
        CASE WHEN s.credit_details IS NOT NULL
          THEN CONCAT(s.order_id, '~', s.credit_details)
          ELSE NULL END
        SEPARATOR '||') AS credit_details,
      SUM(s.quantite) AS quantite_totale,
      SUM(s.quantite * s.prix_unitaire) AS montant_total,
      COUNT(DISTINCT s.order_id) AS nb_commandes
    FROM (${barSalesUnionSql}) s
    LEFT JOIN bar_products bp ON bp.id = s.product_id
    WHERE ${conditions.join(' AND ')}
    GROUP BY DATE(s.sale_at), s.product_id,
             COALESCE(bp.nom, s.snapshot_nom, CONCAT('Produit #', s.product_id)),
             COALESCE(bp.categorie, s.snapshot_categorie, 'Autre')
    ORDER BY date_vente DESC, quantite_totale DESC
  `;

  const [rows] = await pool.query(sql, params);
  const [dailyCounts] = await pool.query(
    `SELECT DATE(s.sale_at) AS date_vente,
            COUNT(DISTINCT s.order_id) AS nb_commandes_jour
       FROM (${barSalesUnionSql}) s
       LEFT JOIN bar_products bp ON bp.id = s.product_id
      WHERE ${conditions.join(' AND ')}
      GROUP BY DATE(s.sale_at)`,
    params
  );
  const orderCountByDate = new Map(dailyCounts.map((row) => [
    row.date_vente instanceof Date ? row.date_vente.toISOString().slice(0, 10) : String(row.date_vente).slice(0, 10),
    Number(row.nb_commandes_jour || 0),
  ]));

  return rows.map((row) => ({
    date_vente: row.date_vente instanceof Date
      ? row.date_vente.toISOString().slice(0, 10)
      : String(row.date_vente).slice(0, 10),
    product_id: Number(row.product_id),
    produit: row.produit,
    categorie: row.categorie || 'Autre',
    modes_paiement: row.modes_paiement || 'INCONNU',
    credit_details: row.credit_details || null,
    quantite_totale: Number(row.quantite_totale || 0),
    montant_total: Number(row.montant_total || 0),
    nb_commandes: Number(row.nb_commandes || 0),
    nb_commandes_jour: orderCountByDate.get(row.date_vente instanceof Date
      ? row.date_vente.toISOString().slice(0, 10)
      : String(row.date_vente).slice(0, 10)) || 0,
  }));
}

async function hideProductHistoryEntry({ productId, saleDate, userId } = {}) {
  const id = Number(productId);
  const date = String(saleDate || '');
  if (!Number.isInteger(id) || id === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw ApiError.badRequest('Produit ou date invalide.');
  }
  await ensureProductHistoryExclusions();
  const result = await withTransaction(async (conn) => {
    const [[matching]] = await conn.query(
      `SELECT COUNT(*) AS total FROM (${barSalesUnionSql}) sale
        WHERE sale.product_id = ? AND DATE(sale.sale_at) = ?`,
      [id, date]
    );
    if (!Number(matching.total)) return false;
    await conn.query(
      `INSERT IGNORE INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
       SELECT 'PRODUCT_SALE', CONCAT(DATE(sale.sale_at), ':', sale.product_id, ':', sale.sale_id), ?
         FROM (${barSalesUnionSql}) sale
        WHERE sale.product_id = ? AND DATE(sale.sale_at) = ?`,
      [userId || null, id, date]
    );
    await conn.query(
      `INSERT IGNORE INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
       SELECT 'PRODUCT_SALE_EXPLICIT', CONCAT(DATE(sale.sale_at), ':', sale.product_id, ':', sale.sale_id), ?
         FROM (${barSalesUnionSql}) sale
        WHERE sale.product_id = ? AND DATE(sale.sale_at) = ?`,
      [userId || null, id, date]
    );
    await conn.query(
      `INSERT IGNORE INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
       SELECT 'cash_order', CAST(sale.order_id AS CHAR), ?
         FROM (${barSalesUnionSql}) sale
        WHERE sale.product_id = ? AND DATE(sale.sale_at) = ? AND sale.order_id IS NOT NULL`,
      [userId || null, id, date]
    );
    return true;
  });
  if (!result) {
    throw ApiError.notFound('Aucune vente correspondante à masquer.');
  }
  return { product_id: id, date_vente: date, deleted: true };
}

async function getMonthlyProductSales(year) {
  const { ensureBarOrderTables } = require('./barOrder.model');
  const { ensureBarTransactionsSchema } = require('./barTransaction.model');
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureProductHistoryExclusions();
  const startDate = `${year}-01-01 00:00:00`;
  const endDate = `${year + 1}-01-01 00:00:00`;
  const [rows] = await pool.query(
    `SELECT
       s.product_id,
       bp.nom AS produit,
       COALESCE(bp.categorie, 'Autre') AS categorie,
       MONTH(s.sale_at) AS mois,
       SUM(s.quantite) AS quantite_totale
     FROM (${barSalesUnionSql}) s
     INNER JOIN bar_products bp ON bp.id = s.product_id
     WHERE s.sale_at >= ? AND s.sale_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM bar_history_exclusions deleted
          WHERE deleted.entry_type = 'PRODUCT_SALE'
            AND deleted.entry_key = CONCAT(DATE(s.sale_at), ':', s.product_id, ':', s.sale_id)
       )
       AND (
         s.order_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM bar_history_exclusions hidden_order
            WHERE hidden_order.entry_type = 'cash_order'
              AND hidden_order.entry_key = CAST(s.order_id AS CHAR)
         )
       )
     GROUP BY s.product_id, bp.nom, COALESCE(bp.categorie, 'Autre'), MONTH(s.sale_at)
     ORDER BY bp.nom, mois`,
    [startDate, endDate]
  );

  return rows.map((row) => ({
    source_module: 'BAR',
    product_id: Number(row.product_id),
    produit: row.produit,
    categorie: row.categorie || 'Autre',
    mois: Number(row.mois),
    quantite_totale: Number(row.quantite_totale || 0),
  }));
}

async function getDeletedBarSalesRevenueByPeriod({ period = 'daily', startDate, endDate, year } = {}) {
  const { ensureBarOrderTables } = require('./barOrder.model');
  const { ensureBarTransactionsSchema } = require('./barTransaction.model');
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureProductHistoryExclusions();

  let periodStart;
  let periodEnd;
  if (period === 'monthly') {
    periodStart = 'DATE_FORMAT(s.sale_at, \'%Y-%m-01\')';
    periodEnd = 'LAST_DAY(s.sale_at)';
  } else if (period === 'weekly') {
    periodStart = 'DATE_SUB(DATE(s.sale_at), INTERVAL WEEKDAY(s.sale_at) DAY)';
    periodEnd = 'DATE_ADD(DATE_SUB(DATE(s.sale_at), INTERVAL WEEKDAY(s.sale_at) DAY), INTERVAL 6 DAY)';
  } else {
    periodStart = 'DATE(s.sale_at)';
    periodEnd = 'DATE(s.sale_at)';
  }

  const conditions = [
    `EXISTS (
      SELECT 1 FROM bar_history_exclusions deleted
       WHERE deleted.entry_type = 'PRODUCT_SALE'
         AND deleted.entry_key = CONCAT(DATE(s.sale_at), ':', s.product_id, ':', s.sale_id)
    ) OR (
      s.order_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM bar_history_exclusions hidden_order
         WHERE hidden_order.entry_type = 'cash_order'
           AND hidden_order.entry_key = CAST(s.order_id AS CHAR)
      )
    )`,
  ];
  const params = [];
  if (startDate) {
    conditions.push('DATE(s.sale_at) >= ?');
    params.push(startDate);
  }
  if (endDate) {
    conditions.push('DATE(s.sale_at) <= ?');
    params.push(endDate);
  }
  if (Number.isInteger(year)) {
    conditions.push('YEAR(s.sale_at) = ?');
    params.push(year);
  }

  const [rows] = await pool.query(
    `SELECT ${periodStart} AS period_start, ${periodEnd} AS period_end,
            COALESCE(SUM(s.quantite * s.prix_unitaire), 0) AS montant_supprime
       FROM (${barSalesUnionSql}) s
      WHERE ${conditions.join(' AND ')}
      GROUP BY ${periodStart}, ${periodEnd}`,
    params
  );
  return rows.map((row) => ({
    period_start: row.period_start instanceof Date ? row.period_start.toISOString().slice(0, 10) : String(row.period_start).slice(0, 10),
    period_end: row.period_end instanceof Date ? row.period_end.toISOString().slice(0, 10) : String(row.period_end).slice(0, 10),
    montant_supprime: Number(row.montant_supprime || 0),
  }));
}

module.exports = {
  ensureProductHistoryExclusions,
  getProductHistory,
  getMonthlyProductSales,
  getDeletedBarSalesRevenueByPeriod,
  hideProductHistoryEntry,
};
