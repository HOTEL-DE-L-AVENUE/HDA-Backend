// models/financeModel.js
const { pool, withTransaction } = require('../config/db');
const { createCrudModel } = require('./crudFactory');
const { ensureRestaurantSaleHides } = require('./restaurantProductHistory.model');
const { ensureHotelHiddenSales } = require('./hotelSalesHistory.model');

const Invoices = createCrudModel({
  table: 'invoices', pk: 'id',
  fields: ['client_id', 'montant_total', 'statut'],
  sortable: ['id', 'montant_total', 'statut'],
});

const InvoiceItems = createCrudModel({
  table: 'invoice_items', pk: 'id',
  fields: ['invoice_id', 'description', 'montant'],
  sortable: ['id'],
});

const Payments = createCrudModel({
  table: 'payments', pk: 'id',
  fields: ['client_id', 'invoice_id', 'montant', 'moyen_paiement'],
  sortable: ['id', 'montant'],
});

const FinancialTransactions = createCrudModel({
  table: 'financial_transactions', pk: 'id',
  fields: ['client_id', 'module', 'type_flux', 'montant', 'moyen_paiement', 'reference_id', 'description', 'created_at'],
  sortable: ['id', 'created_at', 'module', 'montant'],
});

async function findFinancialTransactionsWithDetails(options = {}) {
  const { whereSql = '', whereValues = [], orderBy = '`id` DESC', limit, offset } = options;
  let sql = `SELECT ft.*, r.pdj_inclus, r.moyen_paiement AS reservation_moyen_paiement,
                    c.nom AS reservation_client_nom, c.prenom AS reservation_client_prenom,
                    room.numero AS reservation_room_numero
               FROM financial_transactions ft
               LEFT JOIN reservations r
                 ON UPPER(ft.module) IN ('HOTEL', 'HEBERGEMENT')
                AND r.id = ft.reference_id
                AND ft.ref_flux_global LIKE '%RESERVATION-%'
               LEFT JOIN clients c ON c.id = r.client_id
               LEFT JOIN rooms room ON room.id = r.room_id`;
  if (whereSql) sql += ` ${whereSql}`;
  sql += ` ORDER BY ${orderBy}`;
  const values = [...whereValues];
  if (limit !== undefined) {
    sql += ' LIMIT ? OFFSET ?';
    values.push(limit, offset || 0);
  }
  const [rows] = await pool.query(sql, values);
  return rows;
}

// --- Départements / modules suivis par le reporting financier -------------

const DEPARTMENTS = ['hebergement', 'hotel', 'restaurant', 'bar', 'casino'];

function normaliseModule(value) {
  const key = String(value || '').trim().toLowerCase();
  if (key.includes('restaurant')) return 'restaurant';
  if (key.includes('bar')) return 'bar';
  if (key.includes('casino')) return 'casino';
  if (key.includes('hotel') || key.includes('hôtel')) return 'hotel';
  if (key.includes('hebergement') || key.includes('hébergement')) return 'hebergement';
  return null;
}

// --- Logique métier -------------------------------------------------------

// Crée une facture + ses lignes ; le montant_total est recalculé à partir des lignes.
async function createInvoiceWithItems({ clientId, items }) {
  return withTransaction(async (conn) => {
    const montantTotal = items.reduce((sum, it) => sum + Number(it.montant), 0);
    const [inv] = await conn.query(
      `INSERT INTO invoices (client_id, montant_total, statut) VALUES (?, ?, 'EN_ATTENTE')`,
      [clientId, montantTotal]
    );
    const invoiceId = inv.insertId;
    for (const it of items) {
      await conn.query('INSERT INTO invoice_items (invoice_id, description, montant) VALUES (?, ?, ?)', [invoiceId, it.description, it.montant]);
    }
    const [row] = await conn.query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
    return row[0];
  });
}

// Enregistre un paiement sur une facture, et bascule le statut de la facture
// à "PAYEE" si le cumul des paiements couvre le montant total.
async function recordPayment({ clientId, invoiceId, montant, moyenPaiement }) {
  return withTransaction(async (conn) => {
    const [invRows] = await conn.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
    const invoice = invRows[0];
    if (!invoice) throw new Error(`Facture #${invoiceId} introuvable`);

    const [pay] = await conn.query(
      'INSERT INTO payments (client_id, invoice_id, montant, moyen_paiement) VALUES (?, ?, ?, ?)',
      [clientId, invoiceId, montant, moyenPaiement]
    );

    const [[sumRow]] = await conn.query(
      'SELECT COALESCE(SUM(montant), 0) AS total_paye FROM payments WHERE invoice_id = ?',
      [invoiceId]
    );
    const nouveauStatut = Number(sumRow.total_paye) >= Number(invoice.montant_total) ? 'PAYEE' : 'PARTIELLE';
    await conn.query('UPDATE invoices SET statut = ? WHERE id = ?', [nouveauStatut, invoiceId]);

    await conn.query(
      `INSERT INTO financial_transactions (client_id, module, type_flux, montant, reference_id, description, created_at)
       VALUES (?, 'FACTURATION', 'ENTREE', ?, ?, ?, NOW())`,
      [clientId, montant, invoiceId, `Paiement facture #${invoiceId}`]
    );

    const [row] = await conn.query('SELECT * FROM payments WHERE id = ?', [pay.insertId]);
    return { payment: row[0], invoiceStatus: nouveauStatut };
  });
}

async function invoiceWithItemsAndPayments(invoiceId) {
  const [invRows] = await pool.query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
  if (!invRows[0]) return null;
  const [items] = await pool.query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);
  const [payments] = await pool.query('SELECT * FROM payments WHERE invoice_id = ?', [invoiceId]);
  return { ...invRows[0], items, payments };
}

// Relevé consolidé multi-module pour un client (vision 360°, tous modules confondus)
async function clientFinancialStatement(clientId) {
  const [rows] = await pool.query(
    `SELECT module, type_flux, montant, reference_id, description, created_at
     FROM financial_transactions WHERE client_id = ? ORDER BY created_at DESC`,
    [clientId]
  );
  return rows;
}

// Les entrées correspondent aux encaissements de ventes et aux autres recettes
// du grand livre. Pour l'Hôtel, les sorties représentent la valeur d'achat du
// stock actuellement disponible ; les autres modules conservent leurs dépenses.
async function financialSummary() {
  await ensureRestaurantSaleHides();
  await ensureHotelHiddenSales();
  const modules = new Map([
    ['hebergement', { module: 'hebergement', entrees: 0, sorties: 0 }],
    ['hotel', { module: 'hotel', entrees: 0, sorties: 0 }],
    ['restaurant', { module: 'restaurant', entrees: 0, sorties: 0 }],
    ['bar', { module: 'bar', entrees: 0, sorties: 0 }],
    ['casino', { module: 'casino', entrees: 0, sorties: 0 }],
  ]);
  const add = (module, field, amount) => {
    const key = normaliseModule(module);
    if (!key) return;
    const summary = modules.get(key);
    summary[field] += Number(amount) || 0;
  };

  // Restaurant : seules les lignes de caisse réellement enregistrées comptent.
  // Le statut PAYEE d'une ancienne commande ne constitue pas un encaissement.
  const [restaurantPayments] = await pool.query(
    `SELECT COALESCE(SUM(p.montant), 0) AS montant
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       LEFT JOIN restaurant_sale_hidden_orders hidden ON hidden.order_id = o.id
      WHERE UPPER(COALESCE(o.source_module, '')) = 'RESTAURANT'
        AND hidden.order_id IS NULL`
  );
  add('restaurant', 'entrees', restaurantPayments[0]?.montant);
  // Les flux Hébergement et Hôtel sont enregistrés directement dans le
  // grand livre financier (réservations et consommations minibar).
  const [hotelTransactions] = await pool.query(
    `SELECT UPPER(module) AS module, type_flux, ref_flux_global, COALESCE(SUM(montant), 0) AS montant
     FROM financial_transactions
     WHERE UPPER(module) IN ('HEBERGEMENT', 'HOTEL')
       AND (UPPER(module) NOT IN ('HEBERGEMENT', 'HOTEL') OR UPPER(COALESCE(moyen_paiement, '')) NOT IN ('CREDIT', 'GRATUIT'))
       AND (
         COALESCE(ref_flux_global, '') LIKE 'HOTEL-RESERVATION-%'
         OR COALESCE(ref_flux_global, '') LIKE 'HEBERGEMENT-RESERVATION-%'
         OR COALESCE(ref_flux_global, '') LIKE 'HOTEL-STOCK-ENTREE-%'
         OR COALESCE(ref_flux_global, '') LIKE 'HOTEL-MINIBAR-%'
       )
       AND NOT EXISTS (
         SELECT 1 FROM hotel_hidden_sales hidden
          WHERE (hidden.entity_type = 'RESERVATION'
                 AND hidden.entity_id = financial_transactions.reference_id
                 AND COALESCE(financial_transactions.ref_flux_global, '') LIKE 'HOTEL-RESERVATION-%')
             OR (hidden.entity_type = 'MINIBAR'
                 AND hidden.entity_id = financial_transactions.reference_id
                 AND COALESCE(financial_transactions.ref_flux_global, '') LIKE 'HOTEL-MINIBAR-%')
       )
     GROUP BY UPPER(module), type_flux, ref_flux_global`
  );
  hotelTransactions.forEach((row) => {
    const module = String(row.module).toLowerCase();
    if (String(row.type_flux || '').toUpperCase().startsWith('ENTREE')) {
      add(module, 'entrees', row.montant);
    }
  });

  // Les opérations Casino sont synchronisées directement dans le grand livre
  // financier avec des types ENTREE_CAISSE_CASINO ou SORTIE_CAISSE_CASINO.
  const [casinoTransactions] = await pool.query(
    `SELECT type_flux, COALESCE(SUM(montant), 0) AS montant
     FROM financial_transactions
     WHERE UPPER(module) = 'CASINO'
     GROUP BY type_flux`
  );
  casinoTransactions.forEach((row) => {
    if (String(row.type_flux || '').toUpperCase().startsWith('ENTREE')) {
      add('casino', 'entrees', row.montant);
    } else if (String(row.type_flux || '').toUpperCase().startsWith('SORTIE')) {
      add('casino', 'sorties', row.montant);
    }
  });

  // Bar : un encaissement n'est retenu que s'il correspond à une vente dans
  // l'historique d'inventaire. Une ancienne commande PAYEE seule ne suffit pas.
  const [[barHistoryTable]] = await pool.query("SHOW TABLES LIKE 'bar_history_exclusions'");
  const [[barOrderPaymentsTable]] = await pool.query("SHOW TABLES LIKE 'bar_order_payments'");
  const barHistoryNotHidden = barHistoryTable
    ? `AND NOT EXISTS (
         SELECT 1 FROM bar_history_exclusions deleted_sale
          WHERE deleted_sale.entry_type = 'PRODUCT_SALE'
            AND deleted_sale.entry_key = CONCAT(DATE(COALESCE(
              (SELECT bo.created_at FROM bar_orders bo WHERE bo.id = bt.order_id LIMIT 1),
              bt.created_at
            )), ':', bt.product_id)
       )`
    : '';
  const barReversedPaymentsExcluded = barOrderPaymentsTable
    ? `AND NOT EXISTS (
         SELECT 1
           FROM bar_order_payments original_payment
           JOIN bar_order_payments reversal_payment
             ON reversal_payment.reversal_of_payment_id = original_payment.id
          WHERE original_payment.order_id = ft.reference_id
            AND ft.ref_flux_global = CONCAT(
              'BAR-ORDER-', original_payment.order_id,
              '-PAYMENT-', original_payment.id
            )
       )`
    : '';
  const [barTransactions] = await pool.query(
    `SELECT COALESCE(SUM(ft.montant), 0) AS montant
       FROM financial_transactions ft
      WHERE UPPER(ft.module) = 'BAR'
        AND UPPER(ft.type_flux) LIKE 'ENTREE%'
        AND NOT EXISTS (
          SELECT 1 FROM financial_transactions reversal
           WHERE UPPER(reversal.module) = 'BAR'
             AND reversal.reference_id = ft.reference_id
             AND reversal.ref_flux_global = CONCAT(ft.ref_flux_global, '-REVERSAL')
        )
        ${barReversedPaymentsExcluded}
        AND (
          (ft.ref_flux_global LIKE 'BAR-ORDER-%-PAYMENT-%' AND EXISTS (
            SELECT 1 FROM bar_transactions bt
             WHERE bt.order_id = ft.reference_id AND UPPER(COALESCE(bt.statut, '')) = 'PAYEE'
               ${barHistoryNotHidden}
          ))
          OR (ft.ref_flux_global REGEXP '^BAR-ORDER-[0-9]+$' AND EXISTS (
            SELECT 1 FROM bar_transactions bt
             WHERE bt.order_id = ft.reference_id AND UPPER(COALESCE(bt.statut, '')) = 'PAYEE'
               ${barHistoryNotHidden}
          ))
          OR (ft.ref_flux_global LIKE 'BAR-TRANSACTION-%' AND EXISTS (
            SELECT 1 FROM bar_transactions bt
             WHERE bt.id = ft.reference_id AND UPPER(COALESCE(bt.statut, '')) = 'PAYEE'
               ${barHistoryNotHidden}
          ))
        )`
  );
  const { getDeletedBarSalesRevenueByPeriod } = require('./barProductHistory.model');
  const deletedBarSales = await getDeletedBarSalesRevenueByPeriod({ period: 'monthly' });
  const deletedBarRevenue = deletedBarSales.reduce((sum, row) => sum + row.montant_supprime, 0);
  add('bar', 'entrees', Math.max(0, Number(barTransactions[0]?.montant || 0) - deletedBarRevenue));

  // Les sorties sont les montants d'achats fournisseur enregistrés, pas la
  // valeur du stock disponible ni les transferts internes entre services.
  const [supplierPurchases] = await pool.query(
    `SELECT CASE
              WHEN sl.id = 5 THEN 'HOTEL'
              WHEN UPPER(COALESCE(prod.source_module, '')) IN ('BAR', 'RESTAURANT', 'HOTEL', 'HEBERGEMENT')
                THEN UPPER(prod.source_module)
              WHEN sl.id IN (3, 6) THEN 'BAR'
              WHEN sl.id IN (2, 7) THEN 'RESTAURANT'
              ELSE sl.nom
            END AS module,
            COALESCE(SUM(pi.quantite * pi.prix_unitaire), 0) AS montant
       FROM purchases pur
       JOIN purchase_items pi ON pi.purchase_id = pur.id
       JOIN products prod ON prod.id = pi.product_id
       LEFT JOIN (
         SELECT reference_id, product_id, MAX(location_id) AS location_id
           FROM stock_movements
          WHERE source_module = 'ACHAT'
          GROUP BY reference_id, product_id
       ) sm ON sm.reference_id = pur.id AND sm.product_id = pi.product_id
       LEFT JOIN stock_locations sl ON sl.id = sm.location_id
      WHERE UPPER(COALESCE(pur.statut, '')) = 'RECU'
        AND pur.supplier_id IS NOT NULL
      GROUP BY module`
  );
  supplierPurchases.forEach((row) => {
    if (normaliseModule(row.module) !== 'hotel') add(row.module, 'sorties', row.montant);
  });

  // Réceptions du dépôt central : valoriser avec le prix d'achat des articles,
  // seulement lorsque le fournisseur est indiqué sur le mouvement inventaire.
  const [[centralReceiptsTable]] = await pool.query("SHOW TABLES LIKE 'stock_central_receipts'");
  const [centralReceipts] = centralReceiptsTable ? await pool.query(
    `SELECT CASE r.item_type
              WHEN 'BAR_PRODUCT' THEN 'BAR'
              WHEN 'INGREDIENT' THEN 'RESTAURANT'
              WHEN 'PRODUCT' THEN COALESCE(NULLIF(UPPER(prod.source_module), ''),
                CASE WHEN r.depot_location_id = 5 THEN 'HOTEL' WHEN r.depot_location_id = 6 THEN 'BAR' ELSE 'RESTAURANT' END)
            END AS module,
            COALESCE(SUM(r.quantite * CASE r.item_type
              WHEN 'BAR_PRODUCT' THEN COALESCE(bp.prix_achat, 0)
              WHEN 'INGREDIENT' THEN COALESCE(ri.prix_achat, 0)
              WHEN 'PRODUCT' THEN COALESCE(prod.prix_achat, 0)
            END), 0) AS montant
       FROM stock_central_receipts r
       LEFT JOIN bar_products bp ON r.item_type = 'BAR_PRODUCT' AND bp.id = r.item_id
       LEFT JOIN restaurant_ingredients ri ON r.item_type = 'INGREDIENT' AND ri.id = r.item_id
       LEFT JOIN products prod ON r.item_type = 'PRODUCT' AND prod.id = r.item_id
      WHERE r.supplier_id IS NOT NULL
      GROUP BY module`
  ) : [[]];
  centralReceipts.forEach((row) => {
    if (normaliseModule(row.module) !== 'hotel') add(row.module, 'sorties', row.montant);
  });

  // La sortie Hôtel reprend la valeur affichée dans l'inventaire (quantité × prix unitaire).
  // Si le prix de vente n'est pas renseigné, on retombe sur le prix d'achat de la fiche équipement.
  const [[hotelStockValue]] = await pool.query(
    `SELECT COALESCE(SUM(
              GREATEST(COALESCE(s.quantite, 0), 0)
              * COALESCE(NULLIF(p.prix_vente, 0), NULLIF(p.prix_achat, 0), equipment_prices.prix_achat, 0)
            ), 0) AS montant
       FROM stocks s
       JOIN products p ON p.id = s.product_id
       LEFT JOIN (
         SELECT product_id, MAX(prix_achat) AS prix_achat
           FROM equipments
          WHERE product_id IS NOT NULL
          GROUP BY product_id
       ) equipment_prices ON equipment_prices.product_id = p.id
      WHERE s.location_id = 5`
  );
  add('hotel', 'sorties', hotelStockValue?.montant);

  const moduleRows = [...modules.values()].map((row) => ({
    ...row,
    solde: row.entrees - row.sorties,
  }));
  const totalEntrees = moduleRows.reduce((sum, row) => sum + row.entrees, 0);
  const totalSorties = moduleRows.reduce((sum, row) => sum + row.sorties, 0);
  const beneficeNet = totalEntrees - totalSorties;
  return {
    totalEntrees,
    totalSorties,
    beneficeNet,
    totalRevenu: totalEntrees,
    totalDepenses: totalSorties,
    soldeGlobal: beneficeNet,
    modules: moduleRows,
  };
}

// Clôture de caisse d'un module : les transactions clôturées disparaissent de la caisse
// du jour (GET /transactions les exclut par défaut) mais restent en base pour l'historique.
async function closeFinancialTransactions({ module, ids = [] }) {
  const cleanIds = [...new Set(ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (cleanIds.length === 0) return { closed_transactions: 0 };
  const [res] = await pool.query(
    `UPDATE financial_transactions SET cloturee = 1, cloture_at = NOW()
      WHERE id IN (?) AND UPPER(COALESCE(module, '')) = ? AND (cloturee = 0 OR cloturee IS NULL)`,
    [cleanIds, module]
  );
  return { closed_transactions: res.affectedRows };
}

module.exports = {
  Invoices, InvoiceItems, Payments, FinancialTransactions,
  findFinancialTransactionsWithDetails, closeFinancialTransactions,
  createInvoiceWithItems, recordPayment, invoiceWithItemsAndPayments, clientFinancialStatement, financialSummary,
  DEPARTMENTS, normaliseModule,
};
