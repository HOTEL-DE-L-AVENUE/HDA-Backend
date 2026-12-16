// models/barProductHistory.model.js
const { pool, withTransaction } = require('../config/db');
const ApiError = require('../utils/ApiError');

// Orders are the Restaurant-style source of truth after payment. Keep direct
// legacy Bar sales too, but do not count their order-linked transaction rows
// twice when an item snapshot exists.
const barSalesUnionSql = `
  SELECT bt.id AS sale_id, bt.order_id, bt.product_id,
         bt.quantite, bt.prix_unitaire,
         COALESCE(bo.paid_at, bt.created_at) AS sale_at
    FROM bar_transactions bt
    LEFT JOIN bar_orders bo ON bo.id = bt.order_id
   WHERE bt.statut = 'PAYEE'
     AND (bt.order_id IS NULL OR UPPER(bo.statut) IN ('ENCAISSEE', 'CLOTUREE', 'PAYEE'))
     AND (bt.order_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM bar_order_items i WHERE i.order_id = bt.order_id
     ))
  UNION ALL
  SELECT -i.id AS sale_id, bo.id AS order_id,
         COALESCE(i.source_product_id, (
           SELECT MIN(bp_match.id) FROM bar_products bp_match
            WHERE CONVERT(TRIM(bp_match.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                = CONVERT(TRIM(i.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
         )) AS product_id,
         i.quantite, i.prix AS prix_unitaire,
         COALESCE(bo.paid_at, bo.created_at) AS sale_at
    FROM bar_order_items i
    JOIN bar_orders bo ON bo.id = i.order_id
   WHERE COALESCE(i.source_module, 'BAR') = 'BAR'
     AND COALESCE(i.source_product_id, (
           SELECT MIN(bp_match.id) FROM bar_products bp_match
            WHERE CONVERT(TRIM(bp_match.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                = CONVERT(TRIM(i.nom) USING utf8mb4) COLLATE utf8mb4_unicode_ci
         )) IS NOT NULL
     AND UPPER(bo.statut) IN ('ENCAISSEE', 'CLOTUREE', 'PAYEE')`;

async function ensureProductHistoryExclusions() {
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
 * Récupère l'historique des produits vendus (encaissés) entre deux dates.
 * Se base sur bar_transactions (statut = 'PAYEE') pour ne compter que le vendu réel.
 */
async function getProductHistory({ dateFrom, dateTo, productName } = {}) {
  const { ensureBarOrderTables } = require('./barOrder.model');
  const { ensureBarTransactionsSchema } = require('./barTransaction.model');
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureProductHistoryExclusions();
  const params = [];
  const conditions = ['1 = 1'];

  if (dateFrom) {
    conditions.push('DATE(s.sale_at) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('DATE(s.sale_at) <= ?');
    params.push(dateTo);
  }
  if (productName && String(productName).trim()) {
    conditions.push("COALESCE(bp.nom, CONCAT('Produit #', s.product_id)) LIKE ?");
    params.push(`%${String(productName).trim()}%`);
  }

  const sql = `
    SELECT
      DATE(s.sale_at) AS date_vente,
      s.product_id AS product_id,
      COALESCE(bp.nom, CONCAT('Produit #', s.product_id)) AS produit,
      COALESCE(bp.categorie, 'Autre') AS categorie,
      SUM(s.quantite) AS quantite_totale,
      SUM(s.quantite * s.prix_unitaire) AS montant_total,
      COUNT(DISTINCT COALESCE(s.order_id, s.sale_id)) AS nb_commandes
    FROM (${barSalesUnionSql}) s
    LEFT JOIN bar_products bp ON bp.id = s.product_id
    LEFT JOIN bar_product_history_exclusions hidden
      ON hidden.product_id = s.product_id AND hidden.sale_date = DATE(s.sale_at)
    WHERE ${conditions.join(' AND ')} AND hidden.product_id IS NULL
    GROUP BY DATE(s.sale_at), s.product_id, COALESCE(bp.nom, CONCAT('Produit #', s.product_id)), COALESCE(bp.categorie, 'Autre')
    ORDER BY date_vente DESC, quantite_totale DESC
  `;

  const [rows] = await pool.query(sql, params);

  return rows.map((row) => ({
    date_vente: row.date_vente instanceof Date
      ? row.date_vente.toISOString().slice(0, 10)
      : String(row.date_vente).slice(0, 10),
    product_id: Number(row.product_id),
    produit: row.produit,
    categorie: row.categorie || 'Autre',
    quantite_totale: Number(row.quantite_totale || 0),
    montant_total: Number(row.montant_total || 0),
    nb_commandes: Number(row.nb_commandes || 0),
  }));
}

async function hideProductHistoryEntry({ productId, saleDate, userId } = {}) {
  const id = Number(productId);
  const date = String(saleDate || '');
  if (!Number.isInteger(id) || id <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw ApiError.badRequest('Produit ou date invalide.');
  }
  await ensureProductHistoryExclusions();
  const result = await withTransaction(async (conn) => {
    const [hidden] = await conn.query(
      `INSERT INTO bar_product_history_exclusions (product_id, sale_date, deleted_by)
       SELECT ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM (${barSalesUnionSql}) sale
          WHERE sale.product_id = ? AND DATE(sale.sale_at) = ?
       )
       ON DUPLICATE KEY UPDATE deleted_by = VALUES(deleted_by), deleted_at = CURRENT_TIMESTAMP`,
      [id, date, userId || null, id, date]
    );
    if (!hidden.affectedRows) return false;
    return true;
  });
  if (!result) {
    throw ApiError.notFound('Aucune vente correspondante à masquer.');
  }
  return { product_id: id, date_vente: date, hidden: true };
}

async function getMonthlyProductSales(year) {
  const { ensureBarOrderTables } = require('./barOrder.model');
  const { ensureBarTransactionsSchema } = require('./barTransaction.model');
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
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

module.exports = { ensureProductHistoryExclusions, getProductHistory, getMonthlyProductSales, hideProductHistoryEntry };
