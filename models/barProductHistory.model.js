// models/barProductHistory.model.js
const { pool, withTransaction } = require('../config/db');
const ApiError = require('../utils/ApiError');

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
  // Rattrape les suppressions d'inventaire effectuées avant la liaison avec
  // la caisse : chaque exclusion article/jour masque aussi ses commandes.
  await pool.query(
    `INSERT IGNORE INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
     SELECT DISTINCT 'cash_order', CAST(bt.order_id AS CHAR), hidden.deleted_by
       FROM bar_product_history_exclusions hidden
       JOIN bar_transactions bt
         ON bt.product_id = hidden.product_id AND DATE(bt.created_at) = hidden.sale_date
      WHERE bt.statut = 'PAYEE' AND bt.order_id IS NOT NULL`
  );
}

/**
 * Récupère l'historique des produits vendus (encaissés) entre deux dates.
 * Se base sur bar_transactions (statut = 'PAYEE') pour ne compter que le vendu réel.
 */
async function getProductHistory({ dateFrom, dateTo, productName } = {}) {
  await ensureProductHistoryExclusions();
  const params = [];
  const conditions = ["bt.statut = 'PAYEE'"];

  if (dateFrom) {
    conditions.push('DATE(bt.created_at) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('DATE(bt.created_at) <= ?');
    params.push(dateTo);
  }
  if (productName && String(productName).trim()) {
    conditions.push('bp.nom LIKE ?');
    params.push(`%${String(productName).trim()}%`);
  }

  const sql = `
    SELECT
      DATE(bt.created_at) AS date_vente,
      bt.product_id AS product_id,
      bp.nom AS produit,
      bp.categorie AS categorie,
      SUM(bt.quantite) AS quantite_totale,
      SUM(bt.quantite * bt.prix_unitaire) AS montant_total,
      COUNT(DISTINCT bt.order_id) AS nb_commandes
    FROM bar_transactions bt
    JOIN bar_products bp ON bp.id = bt.product_id
    LEFT JOIN bar_product_history_exclusions hidden
      ON hidden.product_id = bt.product_id AND hidden.sale_date = DATE(bt.created_at)
    LEFT JOIN bar_history_exclusions hidden_order
      ON hidden_order.entry_type = 'cash_order'
     AND hidden_order.entry_key = CAST(bt.order_id AS CHAR)
    WHERE ${conditions.join(' AND ')} AND hidden.product_id IS NULL
      AND hidden_order.entry_key IS NULL
    GROUP BY DATE(bt.created_at), bt.product_id, bp.nom, bp.categorie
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
         SELECT 1 FROM bar_transactions WHERE product_id = ? AND DATE(created_at) = ? AND statut = 'PAYEE'
       )
       ON DUPLICATE KEY UPDATE deleted_by = VALUES(deleted_by), deleted_at = CURRENT_TIMESTAMP`,
      [id, date, userId || null, id, date]
    );
    if (!hidden.affectedRows) return false;
    // Une ligne d'inventaire regroupe les ventes d'un article sur une journée.
    // Masquer aussi les écritures de caisse des commandes liées, pour éviter
    // qu'une même vente reste visible dans un seul des deux historiques.
    await conn.query(
      `INSERT IGNORE INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
       SELECT DISTINCT 'cash_order', CAST(bt.order_id AS CHAR), ?
         FROM bar_transactions bt
        WHERE bt.product_id = ? AND DATE(bt.created_at) = ?
          AND bt.statut = 'PAYEE' AND bt.order_id IS NOT NULL`,
      [userId || null, id, date]
    );
    return true;
  });
  if (!result) {
    throw ApiError.notFound('Aucune vente correspondante à masquer.');
  }
  return { product_id: id, date_vente: date, hidden: true };
}

async function getMonthlyProductSales(year) {
  const startDate = `${year}-01-01 00:00:00`;
  const endDate = `${year + 1}-01-01 00:00:00`;
  const [rows] = await pool.query(
    `SELECT
       bt.product_id,
       bp.nom AS produit,
       COALESCE(bp.categorie, 'Autre') AS categorie,
       MONTH(bt.created_at) AS mois,
       SUM(bt.quantite) AS quantite_totale
     FROM bar_transactions bt
     INNER JOIN bar_products bp ON bp.id = bt.product_id
     WHERE bt.statut = 'PAYEE'
       AND bt.created_at >= ? AND bt.created_at < ?
     GROUP BY bt.product_id, bp.nom, COALESCE(bp.categorie, 'Autre'), MONTH(bt.created_at)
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
