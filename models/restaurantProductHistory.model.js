// models/restaurantProductHistory.model.js
const { pool } = require('../config/db');
const ApiError = require('../utils/ApiError');

const restaurantInventoryOrderCondition = `UPPER(COALESCE(o.statut, '')) <> 'ANNULEE'
  AND (
    UPPER(COALESCE(o.statut, '')) IN ('PAYEE', 'PAYE', 'CLOTUREE')
    OR COALESCE(o.cloturee, 0) = 1
    OR o.cloture_at IS NOT NULL
  )`;

async function ensureRestaurantSaleHides() {
  await pool.query(`CREATE TABLE IF NOT EXISTS restaurant_sale_hidden_orders (
    order_id BIGINT UNSIGNED NOT NULL,
    deleted_by BIGINT UNSIGNED NULL,
    deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (order_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS restaurant_sale_hidden_order_items (
    order_id BIGINT UNSIGNED NOT NULL,
    product_id BIGINT UNSIGNED NOT NULL,
    deleted_by BIGINT UNSIGNED NULL,
    deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (order_id, product_id),
    KEY idx_restaurant_hidden_order_items_product (product_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

/**
 * Récupère les articles des commandes payées ou clôturées entre deux dates.
 */
async function getProductHistory({ dateFrom, dateTo, productName, paymentMethod } = {}) {
  await ensureRestaurantSaleHides();
  const params = [];
  const conditions = [
    "(o.source_module = 'RESTAURANT' OR o.source_module IS NULL)",
    restaurantInventoryOrderCondition,
  ];

  if (dateFrom) {
    conditions.push('DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)) <= ?');
    params.push(dateTo);
  }
  if (productName && String(productName).trim()) {
    conditions.push('COALESCE(oi.product_nom, p.nom, bp.nom) LIKE ?');
    params.push(`%${String(productName).trim()}%`);
  }
  if (paymentMethod && String(paymentMethod).trim()) {
    conditions.push(`EXISTS (
      SELECT 1 FROM payments filter_payment
       WHERE filter_payment.order_id = o.id
         AND UPPER(filter_payment.moyen_paiement) = ?
         AND filter_payment.montant > 0
         AND filter_payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM payments filter_reversal
            WHERE filter_reversal.reversal_of_payment_id = filter_payment.id
         )
    )`);
    params.push(String(paymentMethod).trim().toUpperCase());
  }

  const sql = `
    SELECT
      DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)) AS date_vente,
      COALESCE(oi.source_product_id, oi.product_id) AS product_id,
      COALESCE(oi.product_nom, p.nom, bp.nom, CONCAT('Produit #', oi.product_id)) AS produit,
      COALESCE(c.nom, bp.categorie, 'Autre') AS categorie,
      GROUP_CONCAT(DISTINCT COALESCE(payment_modes.modes_paiement, o.moyen_paiement_prevu, 'INCONNU')
                   ORDER BY COALESCE(payment_modes.modes_paiement, o.moyen_paiement_prevu, 'INCONNU')
                   SEPARATOR ', ') AS modes_paiement,
      GROUP_CONCAT(DISTINCT credit_summary.credit_details SEPARATOR '||') AS credit_details,
      SUM(oi.quantite) AS quantite_totale,
      SUM(oi.quantite * oi.prix_unitaire) AS montant_total,
      COUNT(DISTINCT o.id) AS nb_commandes
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id
    LEFT JOIN restaurant_sale_hidden_orders hidden ON hidden.order_id = o.id
    LEFT JOIN (
      SELECT payment.order_id,
             GROUP_CONCAT(DISTINCT payment.moyen_paiement ORDER BY payment.moyen_paiement SEPARATOR ', ') AS modes_paiement
        FROM payments payment
       WHERE payment.montant > 0
         AND payment.reversal_of_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM payments reversal
            WHERE reversal.reversal_of_payment_id = payment.id
         )
       GROUP BY payment.order_id
    ) payment_modes ON payment_modes.order_id = o.id
    LEFT JOIN (
       SELECT payment.order_id,
              GROUP_CONCAT(DISTINCT CONCAT(payment.id, '~', COALESCE(payment.credit_person, ''), '~', payment.montant)
                           SEPARATOR '||') AS credit_details
         FROM payments payment
        WHERE payment.moyen_paiement = 'CREDIT'
          AND payment.montant > 0
          AND payment.reversal_of_payment_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM payments reversal
             WHERE reversal.reversal_of_payment_id = payment.id
          )
        GROUP BY payment.order_id
    ) credit_summary ON credit_summary.order_id = o.id
    LEFT JOIN products p ON p.id = oi.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
    WHERE ${conditions.join(' AND ')}
      AND (
        hidden.order_id IS NULL
        OR UPPER(COALESCE(o.statut, '')) = 'CLOTUREE'
        OR COALESCE(o.cloturee, 0) = 1
        OR o.cloture_at IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM restaurant_sale_hidden_order_items hidden_item
         WHERE hidden_item.order_id = o.id
           AND hidden_item.product_id = COALESCE(oi.source_product_id, oi.product_id)
      )
    GROUP BY
      DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)),
      COALESCE(oi.source_product_id, oi.product_id),
      COALESCE(oi.product_nom, p.nom, bp.nom, CONCAT('Produit #', oi.product_id)),
      COALESCE(c.nom, bp.categorie, 'Autre')
    ORDER BY date_vente DESC, quantite_totale DESC
  `;

  const [rows] = await pool.query(sql, params);

  return rows.map((row) => ({
    date_vente: row.date_vente instanceof Date
      ? row.date_vente.toISOString().slice(0, 10)
      : String(row.date_vente).slice(0, 10),
    product_id: Number(row.product_id),
    produit: row.produit,
    categorie: row.categorie,
    modes_paiement: row.modes_paiement || 'INCONNU',
    credit_details: row.credit_details || null,
    quantite_totale: Number(row.quantite_totale || 0),
    montant_total: Number(row.montant_total || 0),
    nb_commandes: Number(row.nb_commandes || 0),
  }));
}

async function hideRestaurantOrder({ orderId, userId } = {}) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('Commande invalide.');
  await ensureRestaurantSaleHides();
  await pool.query(
    `INSERT IGNORE INTO restaurant_sale_hidden_orders (order_id, deleted_by)
     SELECT o.id, ? FROM orders o
      WHERE o.id = ? AND o.source_module = 'RESTAURANT'
        AND ${restaurantInventoryOrderCondition}`,
    [userId || null, id]
  );
  const [[hidden]] = await pool.query('SELECT order_id FROM restaurant_sale_hidden_orders WHERE order_id = ?', [id]);
  if (!hidden) throw ApiError.notFound("Commande Restaurant introuvable dans l'inventaire.");
  return { order_id: id, hidden: true };
}

async function hideProductHistoryEntry({ productId, saleDate, userId } = {}) {
  const id = Number(productId);
  const date = String(saleDate || '');
  if (!Number.isInteger(id) || id <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw ApiError.badRequest('Produit ou date invalide.');
  }
  await require('./restaurantModel').ensureRestaurantSchema();
  await ensureRestaurantSaleHides();
  const [[matching]] = await pool.query(
    `SELECT o.id FROM orders o JOIN order_items oi ON oi.order_id = o.id
      WHERE (o.source_module = 'RESTAURANT' OR o.source_module IS NULL)
        AND ${restaurantInventoryOrderCondition}
        AND DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)) = ?
        AND COALESCE(oi.source_product_id, oi.product_id) = ? LIMIT 1`,
    [date, id]
  );
  if (!matching) throw ApiError.notFound('Aucune vente correspondante.');
  await pool.query(
    `INSERT IGNORE INTO restaurant_sale_hidden_order_items (order_id, product_id, deleted_by)
     SELECT DISTINCT o.id, COALESCE(oi.source_product_id, oi.product_id), ?
       FROM orders o JOIN order_items oi ON oi.order_id = o.id
      WHERE (o.source_module = 'RESTAURANT' OR o.source_module IS NULL)
        AND ${restaurantInventoryOrderCondition}
        AND DATE(COALESCE(o.paid_at, o.cloture_at, o.created_at)) = ?
        AND COALESCE(oi.source_product_id, oi.product_id) = ?`,
    [userId || null, date, id]
  );
  return { product_id: id, date_vente: date, hidden: true };
}

async function getHiddenRestaurantOrderIds() {
  await ensureRestaurantSaleHides();
  const [rows] = await pool.query('SELECT order_id FROM restaurant_sale_hidden_orders');
  return rows.map((row) => Number(row.order_id));
}

async function getMonthlyProductSales(year) {
  await ensureRestaurantSaleHides();
  const startDate = `${year}-01-01 00:00:00`;
  const endDate = `${year + 1}-01-01 00:00:00`;
  const [rows] = await pool.query(
    `SELECT
       COALESCE(oi.source_module, 'RESTAURANT') AS source_module,
       COALESCE(oi.source_product_id, oi.product_id) AS product_id,
       COALESCE(oi.product_nom, p.nom, bp.nom, CONCAT('Produit #', oi.product_id)) AS produit,
       COALESCE(c.nom, bp.categorie, 'Autre') AS categorie,
       MONTH(o.created_at) AS mois,
       SUM(oi.quantite) AS quantite_totale
     FROM order_items oi
     INNER JOIN orders o ON o.id = oi.order_id
     LEFT JOIN restaurant_sale_hidden_orders hidden ON hidden.order_id = o.id
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
     WHERE o.source_module = 'RESTAURANT'
       AND o.statut IN ('PAYEE', 'PAYE')
       AND hidden.order_id IS NULL
       AND o.created_at >= ? AND o.created_at < ?
     GROUP BY
       COALESCE(oi.source_module, 'RESTAURANT'),
       COALESCE(oi.source_product_id, oi.product_id),
       COALESCE(oi.product_nom, p.nom, bp.nom, CONCAT('Produit #', oi.product_id)),
       COALESCE(c.nom, bp.categorie, 'Autre'),
       MONTH(o.created_at)
     ORDER BY produit, mois`,
    [startDate, endDate]
  );

  return rows.map((row) => ({
    source_module: row.source_module || 'RESTAURANT',
    product_id: Number(row.product_id),
    produit: row.produit,
    categorie: row.categorie,
    mois: Number(row.mois),
    quantite_totale: Number(row.quantite_totale || 0),
  }));
}

module.exports = { ensureRestaurantSaleHides, getProductHistory, getMonthlyProductSales, hideRestaurantOrder, hideProductHistoryEntry, getHiddenRestaurantOrderIds };
