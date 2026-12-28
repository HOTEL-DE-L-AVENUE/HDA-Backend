// models/stockModel.js
const { pool, withTransaction } = require('../config/db');
const { createCrudModel } = require('./crudFactory');
const ApiError = require('../utils/ApiError');
const { convertQuantity } = require('../utils/unitConversion');
const { getBusinessModule, runWithBusinessModule } = require('../utils/businessModuleContext');
const {
  monthBounds,
  aggregateMovements,
  openingStock,
  computeStockStatus,
  signedQuantity,
} = require('../utils/stockMath');

const Categories = createCrudModel({
  table: 'categories', pk: 'id', fields: ['nom'], sortable: ['id', 'nom'],
});

const Subcategories = createCrudModel({
  table: 'subcategories', pk: 'id',
  fields: ['category_id', 'nom'],
  sortable: ['id', 'nom', 'category_id'],
  filterable: ['category_id'],
});

const ProductTypes = createCrudModel({
  table: 'product_types', pk: 'id',
  fields: ['nom', 'description', 'actif'],
  sortable: ['id', 'nom', 'actif'],
});

const Units = createCrudModel({
  table: 'units', pk: 'id', fields: ['code', 'nom'], sortable: ['id', 'nom'],
});

const Products = createCrudModel({
  table: 'products', pk: 'id',
  fields: ['category_id', 'subcategory_id', 'code', 'nom', 'unite', 'prix_achat', 'prix_vente', 'actif', 'type_produit', 'portion_size', 'portion_unite', 'source_module', 'afficher_dans_bar', 'envoyer_en_cuisine', 'supplier_id'],
  sortable: ['id', 'nom', 'code', 'prix_vente'],
  filterable: ['category_id', 'subcategory_id', 'actif', 'type_produit'],
});

const StockLocations = createCrudModel({
  table: 'stock_locations', pk: 'id', fields: ['nom'], sortable: ['id', 'nom'],
});

const Stocks = createCrudModel({
  table: 'stocks', pk: 'id',
  fields: ['product_id', 'location_id', 'quantite', 'seuil_minimum', 'etat'],
  sortable: ['id', 'quantite'],
});

// Custom method to get stocks with product information
async function getProductsWithStock(locationId = null) {
  let sql = `
        SELECT s.*, p.nom as product_nom, p.unite as product_unite, p.code as product_code,
          p.prix_achat, p.prix_vente, p.prix_achat as prix, p.category_id, c.nom AS category_name,
          p.subcategory_id, p.type_produit
    FROM stocks s
    JOIN products p ON p.id = s.product_id
        LEFT JOIN categories c ON c.id = p.category_id
  `;
  const params = [];
  
  if (locationId) {
    sql += ' WHERE s.location_id = ?';
    params.push(locationId);
  }
  
  sql += ' ORDER BY s.quantite ASC';
  
  const [rows] = await pool.query(sql, params);
  return rows;
}

const StockMovements = createCrudModel({
  table: 'stock_movements', pk: 'id',
  fields: ['product_id', 'location_id', 'type_mouvement', 'quantite', 'source_module', 'reference_id', 'created_at'],
  sortable: ['id', 'created_at', 'type_mouvement'],
});

const Suppliers = createCrudModel({
  table: 'suppliers', pk: 'id', fields: ['nom', 'telephone', 'email'], sortable: ['id', 'nom'],
});

async function deleteSupplier(id) {
  const supplierId = Number(id);
  if (!Number.isInteger(supplierId) || supplierId <= 0) throw ApiError.badRequest('Fournisseur invalide');
  if (!(await Suppliers.findById(supplierId))) throw ApiError.notFound('Fournisseur introuvable');

  const referenceTables = [
    'products',
    'bar_products',
    'restaurant_ingredients',
    'purchases',
    'stock_central_receipts',
    'stock_movements',
    'restaurant_ingredient_stock_movements',
  ];
  for (const table of referenceTables) {
    const [tables] = await pool.query(`SHOW TABLES LIKE '${table}'`);
    if (tables.length === 0) continue;
    const [columns] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE 'supplier_id'`);
    if (columns.length === 0) continue;
    const [[reference]] = await pool.query(
      `SELECT 1 AS used FROM \`${table}\` WHERE supplier_id = ? LIMIT 1`,
      [supplierId]
    );
    if (reference) {
      throw ApiError.conflict('Ce fournisseur est utilis\u00e9 par des articles ou des mouvements. Retirez d\'abord ces r\u00e9f\u00e9rences.');
    }
  }

  await Suppliers.remove(supplierId);
  return { id: supplierId };
}

const Purchases = createCrudModel({
  table: 'purchases', pk: 'id',
  fields: ['supplier_id', 'montant_total', 'statut'],
  sortable: ['id', 'montant_total', 'statut'],
});

const PurchaseItems = createCrudModel({
  table: 'purchase_items', pk: 'id',
  fields: ['purchase_id', 'product_id', 'quantite', 'prix_unitaire'],
  sortable: ['id'],
});

// --- Logique métier -------------------------------------------------------

// Enregistre un mouvement de stock et met à jour la table `stocks` en conséquence.
// type: 'ENTREE' | 'SORTIE' | 'AJUSTEMENT' (le signe de quantite peut aussi porter l'info)
// New optional params: conn (use caller's transaction), motif, userId, allowNegative
const HOTEL_LOCATION_ID = 5;

async function recordHotelStockExpense(connection, { movementId, productId, quantite }) {
  const [[product]] = await connection.query(
    'SELECT nom, COALESCE(NULLIF(prix_achat, 0), prix_vente, 0) AS prix_unitaire FROM products WHERE id = ?',
    [productId]
  );
  const montant = Math.abs(Number(quantite)) * Number(product?.prix_unitaire || 0);
  if (!(montant > 0)) return;
  await connection.query(
    `INSERT IGNORE INTO financial_transactions
       (module, type_flux, montant, reference_id, ref_flux_global, description, statut_sync, created_at)
     VALUES ('HOTEL', 'SORTIE', ?, ?, ?, ?, 'SYNCED', NOW())`,
    [montant, productId, `HOTEL-STOCK-ENTREE-${movementId}`,
      `Achats - Approvisionnement stock : ${product?.nom || `produit #${productId}`} (x${Math.abs(Number(quantite))})`]
  );
}

async function recordMovement({
  productId,
  locationId,
  type,
  quantite,
  sourceModule,
  referenceId,
  conn = null,
  motif = null,
  userId = null,
  allowNegative = true,
  dateOperation = null,
  referenceExterne = null,
  commentaire = null,
  supplierId = null,
}) {
  if (!['ENTREE', 'SORTIE', 'AJUSTEMENT'].includes(type)) {
    throw ApiError.badRequest('Type de mouvement invalide');
  }
  const numericQuantity = Number(quantite);
  if (!Number.isFinite(numericQuantity) || numericQuantity === 0 || (type !== 'AJUSTEMENT' && numericQuantity < 0)) {
    throw ApiError.badRequest('La quantité doit être un nombre strictement positif');
  }
  if (Number(locationId) === 5 && !Number.isInteger(numericQuantity)) {
    throw ApiError.badRequest('Les quantités du stock hôtel doivent être des nombres entiers');
  }
  const transactionFn = async (connection) => {
    const effectiveSignedQty = signedQuantity(type, numericQuantity);

    const [stockRows] = await connection.query(
      'SELECT * FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE',
      [productId, locationId]
    );
    
    let newQuantity;
    if (stockRows[0]) {
      newQuantity = Number(stockRows[0].quantite) + effectiveSignedQty;
      
      // Check for negative stock if not allowed
      if (!allowNegative && newQuantity < 0) {
        throw ApiError.badRequest(`Stock insuffisant : ${stockRows[0].quantite} disponible, ${Math.abs(effectiveSignedQty)} demandé`);
      }
      
      await connection.query('UPDATE stocks SET quantite = quantite + ? WHERE id = ?', [effectiveSignedQty, stockRows[0].id]);
    } else {
      newQuantity = effectiveSignedQty;
      
      // Check for negative stock if not allowed
      if (!allowNegative && newQuantity < 0) {
        throw ApiError.badRequest(`Stock insuffisant : 0 disponible, ${Math.abs(effectiveSignedQty)} demandé`);
      }
      
      await connection.query('INSERT INTO stocks (product_id, location_id, quantite) VALUES (?, ?, ?)', [productId, locationId, newQuantity]);
    }

    const [mv] = await connection.query(
      `INSERT INTO stock_movements
         (product_id, location_id, type_mouvement, quantite, source_module, reference_id,
          created_at, date_operation, stock_after, motif, user_id, reference_externe, commentaire, supplier_id)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), COALESCE(?, CURDATE()), ?, ?, ?, ?, ?, ?)`,
      [
        productId,
        locationId,
        type,
        numericQuantity,
        sourceModule || null,
        referenceId || null,
        dateOperation || null,
        newQuantity,
        motif,
        userId,
        referenceExterne || null,
        commentaire || null,
        supplierId || null,
      ]
    );
    // Approvisionnement manuel du stock Hôtel : la valeur ajoutée est une dépense
    // de la caisse Hôtel (SORTIE), valorisée au prix d'achat ou, à défaut, au prix du produit.
    if (Number(locationId) === HOTEL_LOCATION_ID && type === 'ENTREE' && sourceModule === 'STOCK_MANUEL') {
      await recordHotelStockExpense(connection, { movementId: mv.insertId, productId, quantite });
    }

    const [row] = await connection.query('SELECT * FROM stock_movements WHERE id = ?', [mv.insertId]);
    return row[0];
  };

  if (conn) {
    return await transactionFn(conn);
  } else {
    return await withTransaction(transactionFn);
  }
}

// Helper to get current stock quantity for a product at a location
async function getStockQuantity(productId, locationId) {
  const [rows] = await pool.query(
    'SELECT quantite FROM stocks WHERE product_id = ? AND location_id = ?',
    [productId, locationId]
  );
  return rows[0] ? Number(rows[0].quantite) : 0;
}

// Crée un achat fournisseur + ses lignes, et alimente le stock à réception.
async function createPurchaseWithItems({ supplierId, locationId, items, sourceModule = 'GENERAL' }) {
  return withTransaction(async (conn) => {
    const montantTotal = items.reduce((sum, it) => sum + Number(it.quantite) * Number(it.prix_unitaire), 0);
    const [purchase] = await conn.query(
      `INSERT INTO purchases (supplier_id, montant_total, statut, created_at) VALUES (?, ?, 'RECU', NOW())`,
      [supplierId, montantTotal]
    );
    const purchaseId = purchase.insertId;

    for (const it of items) {
      const [[product]] = await conn.query('SELECT source_module FROM products WHERE id = ? FOR UPDATE', [it.product_id]);
      if (!product) throw ApiError.notFound(`Produit #${it.product_id} introuvable`);
      const productModule = String(product.source_module || sourceModule || '').toUpperCase();
      const receivingLocationId = productModule === 'BAR' || Number(locationId) === 3 ? 6
        : productModule === 'RESTAURANT' || Number(locationId) === 2 ? 7 : Number(locationId);
      await conn.query(
        'INSERT INTO purchase_items (purchase_id, product_id, quantite, prix_unitaire) VALUES (?, ?, ?, ?)',
        [purchaseId, it.product_id, it.quantite, it.prix_unitaire]
      );
      const [stockRows] = await conn.query(
        'SELECT * FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE',
        [it.product_id, receivingLocationId]
      );
      if (stockRows[0]) {
        await conn.query('UPDATE stocks SET quantite = quantite + ? WHERE id = ?', [it.quantite, stockRows[0].id]);
      } else {
        await conn.query('INSERT INTO stocks (product_id, location_id, quantite) VALUES (?, ?, ?)', [it.product_id, receivingLocationId, it.quantite]);
      }
      await conn.query(
        `INSERT INTO stock_movements (product_id, location_id, type_mouvement, quantite, source_module, reference_id, created_at)
         VALUES (?, ?, 'ENTREE', ?, 'ACHAT', ?, NOW())`,
        [it.product_id, receivingLocationId, it.quantite, purchaseId]
      );
    }

    const [row] = await conn.query('SELECT * FROM purchases WHERE id = ?', [purchaseId]);
    return row[0];
  });
}

// Produits sous un seuil donné (alerte réappro)
async function lowStock(threshold = 10) {
  const [rows] = await pool.query(
    `SELECT p.id, p.nom, p.code, s.location_id, s.quantite
     FROM stocks s JOIN products p ON p.id = s.product_id
     WHERE s.quantite < ? ORDER BY s.quantite ASC`,
    [threshold]
  );
  return rows;
}

// Agrégats mensuels par article. Les ventes sont lues dans leur source de
// vérité : bar_transactions pour le Bar, les mouvements RESTAURANT pour les
// produits et ingrédients du restaurant.
async function monthlyMaps(month) {
  const { start, endExclusive } = monthBounds(month);

  const [barRows] = await pool.query(
    `SELECT product_id, type_mouvement, quantite, source_module
       FROM bar_stock_movements
      WHERE COALESCE(date_operation, DATE(created_at)) >= ?
        AND COALESCE(date_operation, DATE(created_at)) < ?`,
    [start, endExclusive]
  );
  const barGroups = new Map();
  for (const row of barRows) {
    const key = `bar:${row.product_id}`;
    if (!barGroups.has(key)) barGroups.set(key, []);
    barGroups.get(key).push(row);
  }
  const barTotals = new Map();
  for (const [key, rows] of barGroups) {
    // Comme pour le Restaurant, les ventes enregistrées dans le journal stock
    // restent visibles après rechargement de l'inventaire.
    barTotals.set(key, aggregateMovements(rows));
  }
  const [barSales] = await pool.query(
    `SELECT t.product_id, SUM(t.quantite) AS ventes
       FROM bar_transactions t
       LEFT JOIN bar_orders bo ON bo.id = t.order_id
      WHERE COALESCE(t.statut, '') <> 'ANNULEE'
        AND (bo.id IS NULL OR UPPER(bo.statut) <> 'ANNULEE')
        AND DATE(t.created_at) >= ? AND DATE(t.created_at) < ?
        AND NOT EXISTS (
          SELECT 1 FROM bar_stock_movements m
           WHERE m.source_module = 'VENTE_BAR'
             AND m.reference_id = COALESCE(t.order_id, t.id)
             AND m.product_id = t.product_id
        )
        AND (t.order_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM bar_order_items i
           WHERE i.order_id = t.order_id AND i.source_product_id = t.product_id
        ))
      GROUP BY t.product_id`,
    [start, endExclusive]
  );
  for (const row of barSales) {
    const key = `bar:${row.product_id}`;
    const totals = barTotals.get(key) || { entrees: 0, sorties: 0, ventes: 0 };
    totals.ventes += Number(row.ventes) || 0;
    barTotals.set(key, totals);
  }
  // Les commandes Bar sont agrégées depuis leur snapshot d'articles. Le statut
  // de la ligne bar_transactions ne doit pas pouvoir mettre leurs ventes à zéro.
  const [barOrderSales] = await pool.query(
    `SELECT i.source_product_id AS product_id, SUM(i.quantite) AS ventes
       FROM bar_order_items i
       JOIN bar_orders bo ON bo.id = i.order_id
      WHERE COALESCE(i.source_module, 'BAR') = 'BAR'
        AND bo.statut <> 'ANNULEE'
        AND DATE(bo.created_at) >= ? AND DATE(bo.created_at) < ?
        AND i.source_product_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM bar_stock_movements m
           WHERE m.source_module = 'VENTE_BAR'
             AND m.reference_id = bo.id
             AND m.product_id = i.source_product_id
        )
      GROUP BY i.source_product_id`,
    [start, endExclusive]
  );
  for (const row of barOrderSales) {
    const key = `bar:${row.product_id}`;
    const totals = barTotals.get(key) || { entrees: 0, sorties: 0, ventes: 0 };
    totals.ventes += Number(row.ventes) || 0;
    barTotals.set(key, totals);
  }
  for (const totals of barTotals.values()) {
    totals.ventes = Math.round(Number(totals.ventes || 0) * 1000) / 1000;
  }

  const [productRows] = await pool.query(
    `SELECT product_id, location_id, type_mouvement, quantite, source_module
       FROM stock_movements
      WHERE COALESCE(date_operation, DATE(created_at)) >= ?
        AND COALESCE(date_operation, DATE(created_at)) < ?`,
    [start, endExclusive]
  );
  const productGroups = new Map();
  for (const row of productRows) {
    const key = `${row.product_id}:${row.location_id}`;
    if (!productGroups.has(key)) productGroups.set(key, []);
    productGroups.get(key).push(row);
  }
  const productTotals = new Map();
  for (const [key, rows] of productGroups) {
    productTotals.set(key, aggregateMovements(rows));
  }

  const [ingredientRows] = await pool.query(
    `SELECT ingredient_id, location_id, type_mouvement, quantite, source_module
       FROM restaurant_ingredient_stock_movements
      WHERE COALESCE(date_operation, DATE(created_at)) >= ?
        AND COALESCE(date_operation, DATE(created_at)) < ?`,
    [start, endExclusive]
  );
  const ingredientGroups = new Map();
  for (const row of ingredientRows) {
    const key = `${row.ingredient_id}:${row.location_id}`;
    if (!ingredientGroups.has(key)) ingredientGroups.set(key, []);
    ingredientGroups.get(key).push(row);
  }
  const ingredientTotals = new Map();
  for (const [key, rows] of ingredientGroups) {
    ingredientTotals.set(key, aggregateMovements(rows));
  }

  // Dernier inventaire du mois pour chaque article : c'est le stock réel retenu.
  const [inventoryRows] = await pool.query(
    `SELECT item_type, product_id, ingredient_id, location_id, stock_reel, ecart
       FROM stock_inventories
      WHERE inventory_date >= ? AND inventory_date < ?
      ORDER BY inventory_date ASC, id ASC`,
    [start, endExclusive]
  );
  const inventories = new Map();
  for (const row of inventoryRows) {
    const key = row.item_type === 'BAR_PRODUCT'
      ? `BAR_PRODUCT:${row.product_id}:${Number(row.location_id) || 3}`
      : row.item_type === 'INGREDIENT'
        ? `INGREDIENT:${row.ingredient_id}:${row.location_id}`
        : `PRODUCT:${row.product_id}:${row.location_id}`;
    inventories.set(key, row);
  }

  return { barTotals, productTotals, ingredientTotals, inventories };
}

function applyMonthly(items, maps) {
  return items.map((item) => {
    let totals = { entrees: 0, sorties: 0, ventes: 0 };
    let inventory = null;

    if (item.module === 'BAR' || item.module === 'VIP') {
      totals = maps.barTotals.get(`bar:${item.product_id}`) || totals;
      inventory = maps.inventories.get(`BAR_PRODUCT:${item.product_id}:${item.module === 'VIP' ? 13 : 3}`) || null;
    } else if (item.item_type === 'INGREDIENT') {
      const key = `${item.ingredient_id}:${item.location_id}`;
      totals = maps.ingredientTotals.get(key) || totals;
      inventory = maps.inventories.get(`INGREDIENT:${key}`) || null;
    } else {
      const key = `${item.product_id}:${item.location_id}`;
      totals = maps.productTotals.get(key) || totals;
      inventory = maps.inventories.get(`PRODUCT:${key}`) || null;
    }

    const quantite = Number(item.quantite) || 0;
    const seuilMinimum = Number(item.seuil_minimum) || 0;
    const seuilMaximum = item.seuil_maximum === null || item.seuil_maximum === undefined
      ? null
      : Number(item.seuil_maximum);
    const stockReel = inventory ? Number(inventory.stock_reel) : null;
    const ecart = inventory ? Number(inventory.ecart) : null;

    return {
      ...item,
      quantite,
      seuil_minimum: seuilMinimum,
      seuil_maximum: seuilMaximum,
      stock_initial: item.stock_initial === null || item.stock_initial === undefined
        ? null
        : Number(item.stock_initial),
      stock_debut_mois: openingStock(quantite, totals),
      entree_mensuel: totals.entrees,
      sortie_mensuel: totals.sorties,
      vente_mensuel: totals.ventes,
      stock_reel: stockReel,
      ecart,
      statut: computeStockStatus({ quantite, seuilMinimum, seuilMaximum }),
    };
  });
}

// Vue consolidée de tous les articles en stock : le bar garde son propre stock
// (bar_products / bar_stock), les autres modules utilisent stocks par emplacement.
async function stockOverview(month = null) {
  if (getBusinessModule() === 'vip') {
    const [rows] = await pool.query(
      `SELECT CONCAT('VIP-', p.id) AS cle, 'VIP' AS module, sl.nom AS emplacement,
              p.id AS product_id, NULL AS ingredient_id, 'BAR_PRODUCT' AS item_type, 13 AS location_id,
              p.nom, NULL AS code, p.categorie, p.prix_achat,
              s.quantite, COALESCE(s.seuil_minimum, 0) AS seuil_minimum,
              s.seuil_maximum, s.stock_initial, COALESCE(s.unite, 'unités') AS unite,
              s.updated_at, p.prix AS prix_vente, p.description
         FROM bar_products p
         JOIN bar_stock s ON s.product_id = p.id
         JOIN stock_locations sl ON sl.id = 13
        WHERE p.archived_at IS NULL AND s.quantite > 0
        ORDER BY p.nom`
    );
    return applyMonthly(rows, await monthlyMaps(month));
  }

  const [rows] = await pool.query(
    `SELECT CONCAT('BAR-', p.id) AS cle, 'BAR' AS module, 'Bar & Lounge' AS emplacement,
            p.id AS product_id, NULL AS ingredient_id, 'PRODUCT' AS item_type, NULL AS location_id,
            p.nom, NULL AS code, p.categorie, p.prix_achat,
            COALESCE(s.quantite, 0) AS quantite, COALESCE(s.seuil_minimum, 0) AS seuil_minimum,
            s.seuil_maximum, s.stock_initial, COALESCE(s.unite, 'unités') AS unite, s.updated_at, p.prix AS prix_vente, p.description
       FROM bar_products p
       LEFT JOIN bar_stock s ON s.product_id = p.id
       WHERE p.archived_at IS NULL
         AND (
           COALESCE(s.quantite, 0) > 0
           OR EXISTS (
             SELECT 1 FROM bar_stock_movements bsm
              WHERE bsm.product_id = p.id AND bsm.location_id = 3
           )
         )
         AND LOWER(TRIM(COALESCE(p.categorie, ''))) NOT IN ('pizza', 'tapas', 'billard')
     UNION ALL
     SELECT CONCAT('STK-', s.id), CASE WHEN s.location_id = 6 THEN 'STOCK' WHEN s.location_id = 7 THEN 'RESTAURANT' WHEN s.location_id = 10 THEN 'FRIGO_BAR' WHEN s.location_id = 11 THEN 'FRIGO_ROOFTOP' ELSE UPPER(COALESCE(p.source_module, sl.nom)) END, sl.nom,
            p.id, NULL, 'PRODUCT', s.location_id, p.nom, p.code, c.nom, p.prix_achat,
            s.quantite, s.seuil_minimum, s.seuil_maximum, s.stock_initial, p.unite, NULL, p.prix_vente, p.description
       FROM stocks s
       JOIN products p ON p.id = s.product_id
       JOIN stock_locations sl ON sl.id = s.location_id
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE NOT (p.source_module = 'RESTAURANT' AND p.type_produit = 'PRODUIT_FINI' AND COALESCE(p.envoyer_en_cuisine, 0) = 1)
        AND LOWER(TRIM(COALESCE(c.nom, ''))) <> 'plat du jour'
        AND s.location_id NOT IN (6, 7)
        AND (s.location_id = 12 OR NOT EXISTS (
        SELECT 1 FROM restaurant_ingredients ri WHERE ri.legacy_product_id = p.id
      ))
     UNION ALL
     SELECT CONCAT('ING-', i.id, '-', s.location_id), 'RESTAURANT', sl.nom,
            NULL, i.id, 'INGREDIENT', s.location_id, i.nom, NULL, 'Ingrédients de cuisine', i.prix_achat,
            s.quantite, COALESCE(s.seuil_minimum, 0), s.seuil_maximum, s.stock_initial, i.unite, s.updated_at, NULL AS prix_vente, i.description
       FROM restaurant_ingredient_stocks s
       JOIN restaurant_ingredients i ON i.id = s.ingredient_id
       JOIN stock_locations sl ON sl.id = s.location_id
      WHERE i.actif = 1 AND s.location_id <> 7
     ORDER BY emplacement, nom`
  );
  const maps = await monthlyMaps(month);
  return applyMonthly(rows, maps);
}

// Supprime les lignes de stock des services après mise en place des transferts.
// Les catalogues (y compris les plats), recettes, dépôts centraux et historiques restent.
async function clearDepartmentStocks(userId = null) {
  return withTransaction(async (conn) => {
    await conn.query(
      `UPDATE stock_transfer_requests
          SET statut = 'REFUSE', reviewed_by = ?, reviewed_at = NOW(),
              review_comment = 'Demande annulée lors du vidage des stocks de service'
        WHERE statut = 'EN_ATTENTE' AND source_location_id NOT IN (6, 7, 12)`,
      [userId]
    );

    async function recordReturnTransfer(itemType, itemId, sourceId, destinationId, quantity, motif) {
      const [result] = await conn.query(
        `INSERT INTO stock_transfer_requests
          (item_type, item_id, source_location_id, destination_location_id, quantite, motif, requested_by, statut, reviewed_by, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'APPROUVE', ?, NOW())`,
        [itemType, itemId, sourceId, destinationId, quantity, motif, userId, userId]
      );
      return Number(result.insertId);
    }

    const [barRows] = await conn.query(
      'SELECT product_id, quantite FROM bar_stock FOR UPDATE'
    );
    for (const row of barRows) {
      const quantity = Number(row.quantite) || 0;
      await conn.query('INSERT IGNORE INTO bar_central_stock (product_id, quantite) VALUES (?, 0)', [row.product_id]);
      if (quantity <= 0) continue;
      const transferId = await recordReturnTransfer('BAR_PRODUCT', row.product_id, 3, 6, quantity, 'Retour au dépôt principal lors du vidage des stocks de service');
      await recordBarMovement({
        productId: row.product_id, locationId: 3, type: 'SORTIE', quantite: quantity,
        sourceModule: 'RETOUR_DEPOT_CENTRAL', motif: 'Retour au dépôt central avant redistribution',
        referenceId: transferId, userId, allowNegative: false, conn,
      });
      await conn.query('UPDATE bar_central_stock SET quantite = quantite + ? WHERE product_id = ?', [quantity, row.product_id]);
      const [[central]] = await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [row.product_id]);
      await conn.query(
        `INSERT INTO bar_stock_movements
         (product_id, location_id, type_mouvement, quantite, source_module, reference_id, created_at, date_operation, stock_after, motif, user_id)
         VALUES (?, 6, 'ENTREE', ?, 'RETOUR_DEPOT_CENTRAL', ?, NOW(), CURDATE(), ?, 'Retour au dépôt central avant redistribution', ?)`,
        [row.product_id, quantity, transferId, Number(central.quantite), userId]
      );
    }
    await conn.query('DELETE FROM bar_stock');
    const [stockRows] = await conn.query(
      `SELECT s.id, s.product_id, s.location_id, s.quantite, p.type_produit, p.source_module
         FROM stocks s JOIN products p ON p.id = s.product_id
        WHERE s.location_id NOT IN (6, 7, 12) FOR UPDATE`
    );
    let stocksProduitsSupprimes = 0;
    let stocksProduitsMenusConserves = 0;
    let stocksSansDepotPrincipal = 0;
    for (const row of stockRows) {
      const locationId = Number(row.location_id);
      const sourceModule = String(row.source_module || '').toUpperCase();
      const isFinished = String(row.type_produit || '').toUpperCase() === 'PRODUIT_FINI';
      const centralLocationId = isFinished ? 12
        : ([3, 10, 11].includes(locationId) || sourceModule === 'BAR') ? 6 : 7;
      await conn.query(
        'INSERT IGNORE INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, 0)',
        [row.product_id, centralLocationId]
      );
      if (Number(row.quantite) > 0) {
        const transferId = await recordReturnTransfer('PRODUCT', row.product_id, locationId, centralLocationId, Number(row.quantite), 'Retour lors du vidage des stocks de service');
        await recordMovement({
          productId: row.product_id, locationId: row.location_id, type: 'SORTIE', quantite: Number(row.quantite),
          sourceModule: 'RETOUR_DEPOT_CENTRAL', motif: 'Retour au dépôt principal avant redistribution',
          referenceId: transferId, userId, allowNegative: false, conn,
        });
        await recordMovement({
          productId: row.product_id, locationId: centralLocationId, type: 'ENTREE', quantite: Number(row.quantite),
          sourceModule: 'RETOUR_DEPOT_CENTRAL', motif: 'Retour du service avant redistribution',
          referenceId: transferId, userId, allowNegative: false, conn,
        });
      }
      if (row.type_produit === 'PRODUIT_FINI') stocksProduitsMenusConserves += 1;
      await conn.query('DELETE FROM stocks WHERE id = ?', [row.id]);
      stocksProduitsSupprimes += 1;
    }

    const [ingredientRows] = await conn.query(
      'SELECT ingredient_id, location_id, quantite FROM restaurant_ingredient_stocks WHERE location_id NOT IN (6, 7, 12) FOR UPDATE'
    );
    for (const row of ingredientRows) {
      if (Number(row.quantite) > 0) {
        const transferId = await recordReturnTransfer('INGREDIENT', row.ingredient_id, row.location_id, 7, Number(row.quantite), 'Retour lors du vidage des stocks de service');
        await recordIngredientMovement({
          ingredientId: row.ingredient_id, locationId: row.location_id, type: 'SORTIE', quantite: Number(row.quantite),
          sourceModule: 'RETOUR_DEPOT_CENTRAL', motif: 'Retour au dépôt principal avant redistribution',
          referenceId: transferId, userId, allowNegative: false, conn,
        });
        await recordIngredientMovement({
          ingredientId: row.ingredient_id, locationId: 7, type: 'ENTREE', quantite: Number(row.quantite),
          sourceModule: 'RETOUR_DEPOT_CENTRAL', motif: 'Retour du service avant redistribution',
          referenceId: transferId, userId, allowNegative: false, conn,
        });
      } else {
        await conn.query(
          'INSERT IGNORE INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite, seuil_minimum, stock_initial, stock_initial_date) VALUES (?, 7, 0, 0, 0, CURDATE())',
          [row.ingredient_id]
        );
      }
    }
    await conn.query('DELETE FROM restaurant_ingredient_stocks WHERE location_id NOT IN (6, 7, 12)');
    return {
      stocksBarSupprimes: barRows.length,
      stocksProduitsSupprimes,
      stocksProduitsMenusConserves,
      stocksIngredientsSupprimes: ingredientRows.length,
      stocksSansDepotPrincipal,
    };
  });
}

// Clés : 'BAR-<id>', 'STK-<id>' ou 'ING-<ingredient_id>-<location_id>'.
function parseOverviewKey(cle) {
  const ingredientMatch = /^ING-(\d+)-(\d+)$/.exec(String(cle || ''));
  if (ingredientMatch) {
    return {
      kind: 'ING',
      id: Number(ingredientMatch[1]),
      locationId: Number(ingredientMatch[2]),
    };
  }
  const match = /^(BAR|VIP|STK)-(\d+)$/.exec(String(cle || ''));
  if (!match) throw ApiError.badRequest('Article de stock invalide');
  return { kind: match[1], id: Number(match[2]) };
}

async function stockItemDetails(cle, month = null) {
  const { kind, id, locationId } = parseOverviewKey(cle);
  if (kind === 'ING') {
    const [[item]] = await pool.query(
      `SELECT CONCAT('ING-', i.id, '-', s.location_id) AS cle,
              'RESTAURANT' AS module, sl.nom AS emplacement,
              NULL AS product_id, i.id AS ingredient_id, 'INGREDIENT' AS item_type,
              s.location_id, i.nom, NULL AS code, 'Ingrédients de cuisine' AS categorie,
              NULL AS prix_vente, i.prix_achat, NULL AS type_produit,
              s.quantite, COALESCE(s.seuil_minimum, 0) AS seuil_minimum, s.seuil_maximum,
              s.stock_initial, i.unite, s.updated_at, NULL AS prix_vente, i.description
         FROM restaurant_ingredient_stocks s
         JOIN restaurant_ingredients i ON i.id = s.ingredient_id
         JOIN stock_locations sl ON sl.id = s.location_id
        WHERE i.id = ? AND s.location_id = ? AND i.actif = 1`,
      [id, locationId]
    );
    if (!item) throw ApiError.notFound('Ingrédient introuvable');
    const [history] = await pool.query(
      `SELECT m.id, 'INGREDIENT' AS source, m.created_at, m.date_operation, m.type_mouvement,
              m.quantite, m.stock_after, m.reference_externe, m.commentaire,
              COALESCE(m.motif, m.source_module) AS motif,
              TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) AS user_nom
         FROM restaurant_ingredient_stock_movements m
         LEFT JOIN users u ON u.id_admin = m.user_id
        WHERE m.ingredient_id = ? AND m.location_id = ?
        ORDER BY COALESCE(m.date_operation, DATE(m.created_at)) DESC, m.created_at DESC, m.id DESC LIMIT 50`,
      [id, item.location_id]
    );
    return { item: applyMonthly([item], await monthlyMaps(month))[0], history };
  }
  if (kind === 'BAR' || kind === 'VIP') {
    const isVip = kind === 'VIP';
    const [[item]] = await pool.query(
      `SELECT CONCAT('${kind}-', p.id) AS cle, '${kind}' AS module, ${isVip ? 'sl.nom' : "'Bar & Lounge'"} AS emplacement,
              p.id AS product_id, NULL AS ingredient_id, '${isVip ? 'BAR_PRODUCT' : 'PRODUCT'}' AS item_type, ${isVip ? 13 : 'NULL'} AS location_id,
              p.nom, NULL AS code, p.categorie, p.prix AS prix_vente, p.prix_achat,
              IF(p.alcool, 'Avec alcool', 'Sans alcool') AS type_produit,
              COALESCE(s.quantite, 0) AS quantite, COALESCE(s.seuil_minimum, 0) AS seuil_minimum,
              s.seuil_maximum, s.stock_initial, COALESCE(s.unite, 'unités') AS unite, s.updated_at, p.prix AS prix_vente, p.description
         FROM bar_products p LEFT JOIN bar_stock s ON s.product_id = p.id
         ${isVip ? 'JOIN stock_locations sl ON sl.id = 13' : ''}
        WHERE p.id = ?`,
      [id]
    );
    if (!item) throw ApiError.notFound('Article introuvable');
    // Journal du bar + anciennes ventes qui n'ont pas encore de ligne de journal.
    const [history] = await pool.query(
      `SELECT * FROM (
         SELECT m.id, 'BAR_STOCK' AS source, m.created_at, m.date_operation, m.type_mouvement,
                m.quantite, m.stock_after,
                CASE WHEN m.source_module IN ('VENTE_BAR', 'VENTE') THEN 1 ELSE 0 END AS est_vente,
                m.reference_externe, m.commentaire,
                COALESCE(m.motif, m.source_module) COLLATE utf8mb4_unicode_ci AS motif,
                TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) COLLATE utf8mb4_unicode_ci AS user_nom
           FROM bar_stock_movements m
           LEFT JOIN users u ON u.id_admin = m.user_id
          WHERE m.product_id = ?
         UNION ALL
         SELECT bt.id, 'BAR_SALE' AS source, bt.created_at, DATE(bt.created_at) AS date_operation,
                'SORTIE' AS type_mouvement, bt.quantite, NULL AS stock_after, 1 AS est_vente,
                NULL AS reference_externe, NULL AS commentaire,
                CONCAT('Vente – commande bar #', COALESCE(bt.order_id, bt.id), IF(bt.statut IS NULL, '', CONCAT(' (', bt.statut, ')'))) COLLATE utf8mb4_unicode_ci AS motif,
                NULL AS user_nom
           FROM bar_transactions bt
          WHERE bt.product_id = ?
            AND bt.statut <> 'ANNULEE'
            AND NOT EXISTS (
              SELECT 1 FROM bar_stock_movements m
               WHERE m.source_module = 'VENTE_BAR'
                 AND m.reference_id = bt.order_id
                 AND m.product_id = bt.product_id
            )
         UNION ALL
         SELECT -i.id, 'BAR_ORDER' AS source, COALESCE(bo.paid_at, bo.created_at),
                DATE(COALESCE(bo.paid_at, bo.created_at)), 'SORTIE', i.quantite, NULL, 1,
                NULL, NULL, CONCAT('Vente – commande bar #', bo.id),
                TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, '')))
           FROM bar_order_items i
           JOIN bar_orders bo ON bo.id = i.order_id
           LEFT JOIN users u ON u.id_admin = bo.paid_by
          WHERE i.source_product_id = ?
            AND COALESCE(i.source_module, 'BAR') = 'BAR'
            AND bo.statut IN ('ENCAISSEE', 'CLOTUREE')
            AND NOT EXISTS (
              SELECT 1 FROM bar_stock_movements m
               WHERE m.source_module = 'VENTE_BAR'
                 AND m.reference_id = bo.id
                 AND m.product_id = i.source_product_id
            )
       ) h
       ORDER BY COALESCE(h.date_operation, DATE(h.created_at)) DESC, h.created_at DESC, h.id DESC
       LIMIT 50`,
      [id, id, id]
    );
    return { item: applyMonthly([item], await monthlyMaps(month))[0], history };
  }

  const [[item]] = await pool.query(
    `SELECT CONCAT('STK-', s.id) AS cle,
            CASE WHEN s.location_id = 6 THEN 'STOCK' WHEN s.location_id = 7 THEN 'RESTAURANT' WHEN s.location_id = 10 THEN 'FRIGO_BAR' WHEN s.location_id = 11 THEN 'FRIGO_ROOFTOP' ELSE UPPER(COALESCE(p.source_module, sl.nom)) END AS module,
            sl.nom AS emplacement,
            p.id AS product_id, NULL AS ingredient_id, 'PRODUCT' AS item_type,
            p.nom, p.code, c.nom AS categorie, p.prix_vente, p.prix_achat, p.type_produit,
            s.quantite, s.seuil_minimum, s.seuil_maximum, s.stock_initial, p.unite, s.location_id,
            s.updated_at
       FROM stocks s
       JOIN products p ON p.id = s.product_id
       JOIN stock_locations sl ON sl.id = s.location_id
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE s.id = ?`,
    [id]
  );
  if (!item) throw ApiError.notFound('Article introuvable');
  const [history] = await pool.query(
    `SELECT m.id, 'STOCK' AS source, m.created_at, m.date_operation, m.type_mouvement,
            m.quantite, m.stock_after, m.reference_externe, m.commentaire,
            COALESCE(m.motif, m.source_module) AS motif,
            TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) AS user_nom
       FROM stock_movements m
       LEFT JOIN users u ON u.id_admin = m.user_id
      WHERE m.product_id = ? AND m.location_id = ?
      ORDER BY COALESCE(m.date_operation, DATE(m.created_at)) DESC, m.created_at DESC, m.id DESC LIMIT 50`,
    [item.product_id, item.location_id]
  );
  return { item: applyMonthly([item], await monthlyMaps(month))[0], history };
}

function optionalNumber(value, label, { integer = false, min = 0 } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) {
    throw ApiError.badRequest(`${label} doit être un nombre supérieur ou égal à ${min}`);
  }
  if (integer && !Number.isInteger(number)) {
    throw ApiError.badRequest(`${label} doit être un nombre entier`);
  }
  return number;
}

async function resolveCategory(conn, categoryName) {
  const name = String(categoryName || '').trim();
  if (!name) return null;
  const [rows] = await conn.query(
    'SELECT id FROM categories WHERE nom COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci ORDER BY id LIMIT 1',
    [name]
  );
  if (rows[0]) return rows[0].id;
  const [result] = await conn.query('INSERT INTO categories (nom) VALUES (?)', [name]);
  return result.insertId;
}

async function updateStockItem(cle, payload = {}, userId = null) {
  const { kind, id, locationId } = parseOverviewKey(cle);
  const {
    quantite, seuil_minimum, seuil_maximum, unite, prix_achat, prix_vente,
    nom, categorie, stock_initial, description,
  } = payload;

  return withTransaction(async (conn) => {
    if (kind === 'BAR' || kind === 'VIP') {
      const stockLocationId = kind === 'VIP' ? 13 : 3;
      const qty = optionalNumber(quantite, 'La quantité', { integer: true });
      const threshold = optionalNumber(seuil_minimum, 'Le seuil minimum', { integer: true });
      const maximum = optionalNumber(seuil_maximum, 'Le seuil maximum', { integer: true });
      const initial = optionalNumber(stock_initial, 'Le stock initial', { integer: true });
      const purchasePrice = optionalNumber(prix_achat, 'Le prix d’achat');
      const salePrice = optionalNumber(prix_vente, 'Le prix de vente');

      const [[product]] = await conn.query(
        'SELECT id, prix_achat FROM bar_products WHERE id = ? FOR UPDATE',
        [id]
      );
      if (!product) throw ApiError.notFound('Article introuvable');

      const productFields = [];
      const productParams = [];
      if (nom !== undefined) {
        if (!String(nom).trim()) throw ApiError.badRequest('Le nom de l’article est requis');
        productFields.push('nom = ?'); productParams.push(String(nom).trim());
      }
      if (categorie !== undefined) {
        productFields.push('categorie = ?'); productParams.push(String(categorie).trim() || 'Bar');
      }
      if (purchasePrice !== undefined && purchasePrice !== null) {
        productFields.push('prix_achat = ?'); productParams.push(purchasePrice);
      }
      if (salePrice !== undefined && salePrice !== null) {
        productFields.push('prix = ?'); productParams.push(salePrice);
      }
      if (description !== undefined) {
        productFields.push('description = ?'); productParams.push(String(description || '').trim() || null);
      }
      if (productFields.length) {
        await conn.query(`UPDATE bar_products SET ${productFields.join(', ')} WHERE id = ?`, [...productParams, id]);
      }

      const [[stock]] = await conn.query('SELECT * FROM bar_stock WHERE product_id = ? FOR UPDATE', [id]);
      const currentQuantity = Number(stock?.quantite || 0);
      if (qty !== null && qty !== undefined && qty !== currentQuantity) {
        const difference = qty - currentQuantity;
        await recordBarMovement({
          productId: id,
          locationId: stockLocationId,
          type: difference > 0 ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(difference),
          sourceModule: 'STOCK_MANUEL',
          motif: 'Modification depuis la page Stock',
          userId,
          allowNegative: false,
          conn,
        });
      }
      const fields = [];
      const params = [];
      if (threshold !== undefined && threshold !== null) { fields.push('seuil_minimum = ?'); params.push(threshold); }
      if (maximum !== undefined) { fields.push('seuil_maximum = ?'); params.push(maximum); }
      if (initial !== undefined) {
        fields.push('stock_initial = ?'); params.push(initial);
        fields.push('stock_initial_date = COALESCE(stock_initial_date, CURDATE())');
      }
      if (unite !== undefined) {
        fields.push('unite = ?'); params.push(String(unite || '').trim() || 'unités');
      }
      if (!stock) {
        await conn.query(
          'INSERT INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, ?, ?, ?)',
          [id, currentQuantity, threshold ?? 0, String(unite || 'unités').trim() || 'unités']
        );
      } else if (fields.length) {
        await conn.query(`UPDATE bar_stock SET ${fields.join(', ')} WHERE product_id = ?`, [...params, id]);
      }
      return { cle };
    }

    if (kind === 'ING') {
      const qty = optionalNumber(quantite, 'La quantité', { min: 0 });
      const threshold = optionalNumber(seuil_minimum, 'Le seuil minimum', { min: 0 });
      const maximum = optionalNumber(seuil_maximum, 'Le seuil maximum', { min: 0 });
      const initial = optionalNumber(stock_initial, 'Le stock initial', { min: 0 });
      const price = optionalNumber(prix_achat, 'Le prix d’achat', { min: 0 });

      const [[ingredient]] = await conn.query(
        'SELECT id, nom, unite FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE',
        [id]
      );
      if (!ingredient) throw ApiError.notFound('Ingrédient introuvable');

      const newUnit = unite === undefined ? ingredient.unite : String(unite || '').trim();
      if (!newUnit) throw ApiError.badRequest('L’unité est requise');
      if (newUnit !== ingredient.unite) {
        const [recipeUnits] = await conn.query(
          `SELECT ri.unite FROM recipe_items ri WHERE ri.ingredient_id = ?`,
          [id]
        );
        const incompatible = recipeUnits.find(
          (row) => convertQuantity(1, row.unite || ingredient.unite, newUnit) === null
        );
        if (incompatible) {
          throw ApiError.badRequest(
            `Impossible de modifier l’unité : elle est incompatible avec une unité utilisée dans les recettes (${incompatible.unite || ingredient.unite}).`
          );
        }
      }

      const [[stock]] = await conn.query(
        'SELECT * FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE',
        [id, locationId]
      );
      const currentQuantity = Number(stock?.quantite || 0);

      const ingredientFields = [];
      const ingredientParams = [];
      if (nom !== undefined) {
        if (!String(nom).trim()) throw ApiError.badRequest('Le nom de l’ingrédient est requis');
        ingredientFields.push('nom = ?'); ingredientParams.push(String(nom).trim());
      }
      ingredientFields.push('unite = ?'); ingredientParams.push(newUnit);
      if (price !== undefined && price !== null) {
        ingredientFields.push('prix_achat = ?'); ingredientParams.push(price);
      }
      if (description !== undefined) {
        ingredientFields.push('description = ?'); ingredientParams.push(String(description || '').trim() || null);
      }
      await conn.query(
        `UPDATE restaurant_ingredients SET ${ingredientFields.join(', ')} WHERE id = ?`,
        [...ingredientParams, id]
      );

      if (qty !== null && qty !== undefined && qty !== currentQuantity) {
        const difference = qty - currentQuantity;
        await recordIngredientMovement({
          ingredientId: id,
          locationId,
          type: difference > 0 ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(difference),
          sourceModule: 'STOCK_MANUEL',
          motif: newUnit !== ingredient.unite
            ? `Modification de l’unité (${ingredient.unite} → ${newUnit}) et du stock`
            : 'Modification depuis la page Stock',
          userId,
          allowNegative: false,
          conn,
        });
      }
      const fields = [];
      const params = [];
      if (threshold !== undefined && threshold !== null) { fields.push('seuil_minimum = ?'); params.push(threshold); }
      if (maximum !== undefined) { fields.push('seuil_maximum = ?'); params.push(maximum); }
      if (initial !== undefined) {
        fields.push('stock_initial = ?'); params.push(initial);
        fields.push('stock_initial_date = COALESCE(stock_initial_date, CURDATE())');
      }
      if (!stock) {
        await conn.query(
          'INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite, seuil_minimum) VALUES (?, ?, ?, ?)',
          [id, locationId, currentQuantity, threshold ?? 0]
        );
      } else if (fields.length) {
        await conn.query(
          `UPDATE restaurant_ingredient_stocks SET ${fields.join(', ')} WHERE id = ?`,
          [...params, stock.id]
        );
      }
      return { cle };
    }

    const qty = optionalNumber(quantite, 'La quantité', { min: 0 });
    const threshold = optionalNumber(seuil_minimum, 'Le seuil minimum', { min: 0 });
    const maximum = optionalNumber(seuil_maximum, 'Le seuil maximum', { min: 0 });
    const initial = optionalNumber(stock_initial, 'Le stock initial', { min: 0 });
    const purchasePrice = optionalNumber(prix_achat, 'Le prix d’achat', { min: 0 });
    const salePrice = optionalNumber(prix_vente, 'Le prix de vente', { min: 0 });

    const [[row]] = await conn.query('SELECT * FROM stocks WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw ApiError.notFound('Article introuvable');
    if (Number(row.location_id) === HOTEL_LOCATION_ID
      && [qty, threshold, maximum, initial].some((value) => value !== undefined && value !== null && !Number.isInteger(value))) {
      throw ApiError.badRequest('Les quantités du stock hôtel doivent être des nombres entiers');
    }

    const productFields = [];
    const productParams = [];
    if (nom !== undefined) {
      if (!String(nom).trim()) throw ApiError.badRequest('Le nom de l’article est requis');
      productFields.push('nom = ?'); productParams.push(String(nom).trim());
    }
    if (categorie !== undefined) {
      const categoryId = await resolveCategory(conn, categorie);
      if (categoryId) { productFields.push('category_id = ?'); productParams.push(categoryId); }
    }
    if (unite !== undefined) {
      productFields.push('unite = ?'); productParams.push(String(unite || '').trim() || 'unités');
    }
    if (purchasePrice !== undefined && purchasePrice !== null) {
      productFields.push('prix_achat = ?'); productParams.push(purchasePrice);
    }
    if (salePrice !== undefined && salePrice !== null) {
      productFields.push('prix_vente = ?'); productParams.push(salePrice);
    }
    if (description !== undefined) {
      productFields.push('description = ?'); productParams.push(String(description || '').trim() || null);
    }
    if (productFields.length) {
      await conn.query(`UPDATE products SET ${productFields.join(', ')} WHERE id = ?`, [...productParams, row.product_id]);
    }

    // La correction de quantité passe par un mouvement pour garder la trace de l'écart.
    if (qty !== null && qty !== undefined && qty !== Number(row.quantite || 0)) {
      const difference = qty - Number(row.quantite || 0);
      await recordMovement({
        productId: row.product_id,
        locationId: row.location_id,
        type: difference > 0 ? 'ENTREE' : 'SORTIE',
        quantite: Math.abs(difference),
        sourceModule: 'STOCK_MANUEL',
        motif: 'Modification depuis la page Stock',
        userId,
        allowNegative: false,
        conn,
      });
    }
    const fields = [];
    const params = [];
    if (threshold !== undefined && threshold !== null) { fields.push('seuil_minimum = ?'); params.push(threshold); }
    if (maximum !== undefined) { fields.push('seuil_maximum = ?'); params.push(maximum); }
    if (initial !== undefined) {
      fields.push('stock_initial = ?'); params.push(initial);
      fields.push('stock_initial_date = COALESCE(stock_initial_date, CURDATE())');
    }
    if (fields.length) {
      await conn.query(`UPDATE stocks SET ${fields.join(', ')} WHERE id = ?`, [...params, id]);
    }
    return { cle };
  });
}

async function deleteStockItem(cle, userId = null) {
  const { kind, id, locationId } = parseOverviewKey(cle);
  return withTransaction(async (conn) => {
    if (kind === 'VIP') {
      const [[product]] = await conn.query('SELECT id, nom FROM bar_products WHERE id = ? FOR UPDATE', [id]);
      if (!product) throw ApiError.notFound('Article introuvable');
      const [[stock]] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id]);
      const remaining = Number(stock?.quantite || 0);
      if (remaining > 0) {
        await recordBarMovement({
          productId: id, locationId: 13, type: 'SORTIE', quantite: remaining,
          sourceModule: 'STOCK_MANUEL', motif: 'Retrait du stock VIP',
          userId, allowNegative: false, conn,
        });
      }
      return { cle, removedFromLocation: true };
    }
    if (kind === 'BAR') {
      const [[product]] = await conn.query('SELECT id, nom FROM bar_products WHERE id = ? FOR UPDATE', [id]);
      if (!product) throw ApiError.notFound('Article introuvable');
      const [[sales]] = await conn.query('SELECT COUNT(*) AS total FROM bar_transactions WHERE product_id = ?', [id]);
      if (Number(sales.total) > 0) {
        const [[stock]] = await conn.query(
          'SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE',
          [id]
        );
        const remaining = Number(stock?.quantite || 0);
        if (remaining > 0) {
          await recordBarMovement({
            productId: id,
            locationId: 3,
            type: 'SORTIE',
            quantite: remaining,
            sourceModule: 'SUPPRESSION_ARTICLE_STOCK',
            motif: 'Suppression de l’article avec historique conservé',
            userId,
            allowNegative: false,
            conn,
          });
        }
        await conn.query('UPDATE bar_stock SET quantite = 0 WHERE product_id = ?', [id]);
        await conn.query(
          'UPDATE bar_products SET archived_at = COALESCE(archived_at, NOW()) WHERE id = ?',
          [id]
        );
        return { cle, archived: true };
      }
      await conn.query('DELETE FROM bar_stock_movements WHERE product_id = ?', [id]);
      await conn.query('DELETE FROM bar_stock WHERE product_id = ?', [id]);
      await conn.query('DELETE FROM bar_products WHERE id = ?', [id]);
      return { cle };
    }

    if (kind === 'ING') {
      const [[ingredient]] = await conn.query(
        'SELECT id, nom FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE',
        [id]
      );
      if (!ingredient) throw ApiError.notFound('Ingrédient introuvable');
      await conn.query('DELETE FROM recipe_items WHERE ingredient_id = ?', [id]);
      await conn.query(
        'DELETE r FROM recipes r LEFT JOIN recipe_items ri ON ri.recipe_id = r.id WHERE ri.id IS NULL'
      );
      const [[stock]] = await conn.query(
        'SELECT id, quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE',
        [id, locationId]
      );
      if (stock && Number(stock.quantite) > 0) {
        await recordIngredientMovement({
          ingredientId: id,
          locationId,
          type: 'SORTIE',
          quantite: Number(stock.quantite),
          sourceModule: 'STOCK_MANUEL',
          motif: 'Suppression depuis la page Stock',
          userId,
          allowNegative: false,
          conn,
        });
      }
      await conn.query(
        'DELETE FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ?',
        [id, locationId]
      );
      await conn.query('UPDATE restaurant_ingredients SET actif = 0 WHERE id = ?', [id]);
      return { cle };
    }

    const [[row]] = await conn.query('SELECT * FROM stocks WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw ApiError.notFound('Article introuvable');
    if (Number(row.quantite) > 0) {
      await recordMovement({
        productId: row.product_id,
        locationId: row.location_id,
        type: 'SORTIE',
        quantite: Number(row.quantite),
        sourceModule: 'STOCK_MANUEL',
        motif: 'Suppression depuis la page Stock',
        userId,
        conn,
      });
    }
    await conn.query('DELETE FROM stocks WHERE id = ?', [id]);
    return { cle };
  });
}

// --- Journal du Bar ---------------------------------------------------------
// bar_transactions reste la source de vérité des ventes. Le journal
// bar_stock_movements trace les entrées/sorties manuelles et reçoit une copie
// historisée des ventes (sans nouvelle décrémentation du stock).
async function recordBarMovement({
  productId,
  locationId = 3,
  type,
  quantite,
  sourceModule = 'STOCK_MANUEL',
  referenceId = null,
  motif = null,
  userId = null,
  allowNegative = false,
  dateOperation = null,
  referenceExterne = null,
  commentaire = null,
  supplierId = null,
  conn = null,
}) {
  if (!['ENTREE', 'SORTIE', 'AJUSTEMENT'].includes(type)) {
    throw ApiError.badRequest('Type de mouvement invalide');
  }
  const numericQuantity = Number(quantite);
  if (!Number.isFinite(numericQuantity) || numericQuantity === 0
    || (type !== 'AJUSTEMENT' && numericQuantity < 0)) {
    throw ApiError.badRequest('La quantité doit être un nombre strictement positif');
  }
  if (!Number.isInteger(Math.abs(numericQuantity))) {
    throw ApiError.badRequest('Les quantités du bar doivent être des nombres entiers');
  }

  const transactionFn = async (connection) => {
    const signed = signedQuantity(type, numericQuantity);
    const [[product]] = await connection.query(
      'SELECT id, nom FROM bar_products WHERE id = ? FOR UPDATE',
      [productId]
    );
    if (!product) throw ApiError.notFound('Article introuvable');
    const [[stock]] = await connection.query(
      'SELECT id, quantite FROM bar_stock WHERE product_id = ? FOR UPDATE',
      [productId]
    );
    const current = Number(stock?.quantite || 0);
    const next = current + signed;
    if (!allowNegative && next < 0) {
      throw ApiError.badRequest(
        `Stock insuffisant pour ${product.nom} : ${current} disponible(s), ${Math.abs(signed)} demandé(s).`
      );
    }
    if (stock) {
      await connection.query('UPDATE bar_stock SET quantite = ? WHERE id = ?', [next, stock.id]);
    } else {
      await connection.query(
        'INSERT INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, ?, 5, ?)',
        [productId, next, 'unités']
      );
    }
    const [result] = await connection.query(
      `INSERT INTO bar_stock_movements
         (product_id, location_id, type_mouvement, quantite, source_module, reference_id,
          reference_externe, date_operation, created_at, stock_after, motif, commentaire, user_id, supplier_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURDATE()), NOW(), ?, ?, ?, ?, ?)`,
      [
        productId, locationId, type, Math.abs(numericQuantity), sourceModule || null,
        referenceId || null, referenceExterne || null, dateOperation || null, next,
        motif || null, commentaire || null, userId || null, supplierId || null,
      ]
    );
    const [[row]] = await connection.query('SELECT * FROM bar_stock_movements WHERE id = ?', [result.insertId]);
    return row;
  };

  return conn ? transactionFn(conn) : withTransaction(transactionFn);
}

async function recordIngredientMovement({
  ingredientId,
  locationId = 2,
  type,
  quantite,
  sourceModule = 'STOCK_MANUEL',
  referenceId = null,
  motif = null,
  userId = null,
  allowNegative = false,
  dateOperation = null,
  referenceExterne = null,
  commentaire = null,
  supplierId = null,
  conn = null,
}) {
  if (!['ENTREE', 'SORTIE', 'AJUSTEMENT'].includes(type)) {
    throw ApiError.badRequest('Type de mouvement invalide');
  }
  const numericQuantity = Number(quantite);
  if (!Number.isFinite(numericQuantity) || numericQuantity === 0
    || (type !== 'AJUSTEMENT' && numericQuantity < 0)) {
    throw ApiError.badRequest('La quantité doit être un nombre strictement positif');
  }

  const transactionFn = async (connection) => {
    const signed = signedQuantity(type, numericQuantity);
    const [[ingredient]] = await connection.query(
      'SELECT id, nom FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE',
      [ingredientId]
    );
    if (!ingredient) throw ApiError.notFound('Ingrédient introuvable');
    const [[stock]] = await connection.query(
      'SELECT id, quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE',
      [ingredientId, locationId]
    );
    const current = Number(stock?.quantite || 0);
    const next = current + signed;
    if (!allowNegative && next < 0) {
      throw ApiError.badRequest(
        `Stock insuffisant pour ${ingredient.nom} : ${current} disponible(s), ${Math.abs(signed)} demandé(s).`
      );
    }
    if (stock) {
      await connection.query('UPDATE restaurant_ingredient_stocks SET quantite = ? WHERE id = ?', [next, stock.id]);
    } else {
      await connection.query(
        'INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite) VALUES (?, ?, ?)',
        [ingredientId, locationId, next]
      );
    }
    const [result] = await connection.query(
      `INSERT INTO restaurant_ingredient_stock_movements
         (ingredient_id, location_id, type_mouvement, quantite, source_module, reference_id,
          reference_externe, date_operation, created_at, stock_after, motif, commentaire, user_id, supplier_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURDATE()), NOW(), ?, ?, ?, ?, ?)`,
      [
        ingredientId, locationId, type, Math.abs(numericQuantity), sourceModule || null,
        referenceId || null, referenceExterne || null, dateOperation || null, next,
        motif || null, commentaire || null, userId || null, supplierId || null,
      ]
    );
    const [[row]] = await connection.query(
      'SELECT * FROM restaurant_ingredient_stock_movements WHERE id = ?',
      [result.insertId]
    );
    return row;
  };

  return conn ? transactionFn(conn) : withTransaction(transactionFn);
}

async function recordItemMovement(cle, payload = {}, userId = null) {
  const { kind, id, locationId } = parseOverviewKey(cle);
  const type = String(payload.type || payload.type_mouvement || '').toUpperCase();
  if (!['ENTREE', 'SORTIE'].includes(type)) {
    throw ApiError.badRequest('Le type de mouvement doit être ENTREE ou SORTIE');
  }
  const quantite = Number(payload.quantite);
  if (!Number.isFinite(quantite) || quantite <= 0) {
    throw ApiError.badRequest('La quantité doit être strictement positive');
  }
  const options = {
    type,
    quantite,
    sourceModule: 'STOCK_MANUEL',
    motif: payload.motif ? String(payload.motif).trim() : null,
    userId,
    allowNegative: false,
    dateOperation: payload.date_operation || null,
    referenceExterne: payload.reference_externe ? String(payload.reference_externe).trim() : null,
    commentaire: payload.commentaire ? String(payload.commentaire).trim() : null,
  };

  if (kind === 'BAR' || kind === 'VIP') {
    if (!Number.isInteger(quantite)) {
      throw ApiError.badRequest('Les quantités du bar doivent être des nombres entiers');
    }
    return { cle, movement: await recordBarMovement({ ...options, productId: id, locationId: kind === 'VIP' ? 13 : 3 }) };
  }
  if (kind === 'ING') {
    return { cle, movement: await recordIngredientMovement({ ...options, ingredientId: id, locationId }) };
  }
  const [[stock]] = await pool.query('SELECT product_id, location_id FROM stocks WHERE id = ?', [id]);
  if (!stock) throw ApiError.notFound('Article introuvable');
  return {
    cle,
    movement: await recordMovement({
      ...options,
      productId: stock.product_id,
      locationId: stock.location_id,
    }),
  };
}

// Copie historisée d'une vente Bar : le stock a déjà été décrémenté par la
// commande, on écrit uniquement la ligne de journal avec le solde résultant.
async function appendBarSaleMovements(conn, orderId, items) {
  const totals = new Map();
  for (const item of items || []) {
    const productId = Number(item.product_id ?? item.id);
    const quantity = Number(item.quantite || 1);
    if (!productId || quantity <= 0) continue;
    totals.set(productId, (totals.get(productId) || 0) + quantity);
  }
  for (const [productId, quantity] of totals) {
    const [[stock]] = await conn.query(
      'SELECT quantite FROM bar_stock WHERE product_id = ?',
      [productId]
    );
    await conn.query(
      `INSERT INTO bar_stock_movements
         (product_id, location_id, type_mouvement, quantite, source_module, reference_id,
          date_operation, created_at, stock_after, motif)
       VALUES (?, 3, 'SORTIE', ?, 'VENTE_BAR', ?, CURDATE(), NOW(), ?, ?)`,
      [productId, quantity, orderId, stock ? Number(stock.quantite) : null, `Vente – commande bar #${orderId}`]
    );
  }
}

// Resolve a sold Bar product to available service stock (Frigo Bar, Bar, then Alcool & Rooftop).
async function resolveBarFridgeSales(conn, items) {
  const totals = new Map();
  for (const item of items || []) {
    if (String(item.source_module || 'BAR').toUpperCase() !== 'BAR') continue;
    const barProductId = Number(item.product_id ?? item.id);
    const quantity = Number(item.quantite || 0);
    if (!Number.isInteger(barProductId) || barProductId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
      throw ApiError.badRequest('Article ou quantité invalide pour la vente.');
    }
    totals.set(barProductId, (totals.get(barProductId) || 0) + quantity);
  }

  const assignments = new Map();
  for (const [barProductId, quantity] of totals) {
    const [products] = await conn.query(
      `SELECT p.id AS stock_product_id, p.nom, s.location_id, s.quantite
         FROM bar_products bp
         LEFT JOIN bar_stock bs ON bs.product_id = bp.id
         JOIN products p ON LOWER(TRIM(p.nom)) = LOWER(TRIM(bp.nom))
           AND COALESCE(NULLIF(TRIM(p.unite), ''), 'unités') = COALESCE(NULLIF(TRIM(bs.unite), ''), 'unités') AND p.actif = 1
         JOIN stocks s ON s.product_id = p.id AND s.location_id IN (2, 3, 10)
        WHERE bp.id = ? ORDER BY CASE s.location_id WHEN 10 THEN 1 WHEN 3 THEN 2 WHEN 2 THEN 3 ELSE 4 END, p.id FOR UPDATE`,
      [barProductId]
    );
    const candidate = products.find((product) => Number(product.quantite) >= quantity);
    if (!candidate) continue;
    assignments.set(barProductId, {
      locationId: Number(candidate.location_id),
      stockProductId: Number(candidate.stock_product_id),
      quantity,
      available: Number(candidate.quantite),
      name: candidate.nom,
    });
  }
  return assignments;
}

async function consumeBarFridgeSales(conn, orderId, assignments) {
  for (const assignment of assignments?.values?.() || []) {
    await recordMovement({
      productId: assignment.stockProductId,
      locationId: assignment.locationId,
      type: 'SORTIE', quantite: assignment.quantity,
      sourceModule: 'VENTE_BAR_FRIGO', referenceId: orderId,
      motif: `Vente Bar — commande #${orderId}`, conn, allowNegative: false,
    });
  }
  return assignments;
}

async function restoreBarFridgeSales(conn, orderId) {
  const [items] = await conn.query(
    `SELECT fridge_stock_product_id AS product_id, fridge_stock_location_id AS location_id,
            SUM(quantite) AS quantite
       FROM bar_order_items
      WHERE order_id = ? AND fridge_stock_product_id IS NOT NULL
      GROUP BY fridge_stock_product_id, fridge_stock_location_id`,
    [orderId]
  );
  for (const item of items) {
    await recordMovement({
      productId: Number(item.product_id), locationId: Number(item.location_id),
      type: 'ENTREE', quantite: Number(item.quantite), sourceModule: 'ANNULATION_VENTE_BAR_FRIGO',
      referenceId: orderId, motif: `Retour au frigo — commande Bar #${orderId}`, conn,
    });
  }
}

async function removeBarSaleMovements(conn, orderId) {
  await conn.query(
    "DELETE FROM bar_stock_movements WHERE source_module = 'VENTE_BAR' AND reference_id = ?",
    [orderId]
  );
}

// Keep older deployments usable when the stock journal migration has not yet
// been applied. Called before order transactions, never from inside one.
let barStockMovementsReady;
let stockMovementsReady;
async function ensureStockMovementsSchema() {
  if (!stockMovementsReady) {
    stockMovementsReady = (async () => {
      const [columns] = await pool.query('SHOW COLUMNS FROM stock_movements');
      const existing = new Set(columns.map((column) => column.Field));
      const additions = [
        ['date_operation', 'DATE NULL'],
        ['stock_after', 'DECIMAL(15,3) NULL'],
        ['motif', 'VARCHAR(255) NULL'],
        ['user_id', 'BIGINT UNSIGNED NULL'],
        ['reference_externe', 'VARCHAR(100) NULL'],
        ['commentaire', 'VARCHAR(500) NULL'],
        ['supplier_id', 'BIGINT UNSIGNED NULL'],
      ];
      for (const [name, definition] of additions) {
        if (!existing.has(name)) {
          await pool.query(`ALTER TABLE stock_movements ADD COLUMN \`${name}\` ${definition}`);
        }
      }
    })().catch((error) => {
      stockMovementsReady = undefined;
      throw error;
    });
  }
  await stockMovementsReady;
}

async function ensureBarStockMovementsSchema() {
  if (!barStockMovementsReady) {
    barStockMovementsReady = pool.query(`
      CREATE TABLE IF NOT EXISTS bar_stock_movements (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        product_id BIGINT UNSIGNED NOT NULL,
        location_id BIGINT UNSIGNED NOT NULL DEFAULT 3,
        type_mouvement VARCHAR(20) NOT NULL,
        quantite INT NOT NULL,
        source_module VARCHAR(50) NULL,
        reference_id BIGINT UNSIGNED NULL,
        reference_externe VARCHAR(100) NULL,
        date_operation DATE NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        stock_after INT NULL,
        motif VARCHAR(255) NULL,
        commentaire VARCHAR(500) NULL,
        user_id BIGINT UNSIGNED NULL,
        supplier_id BIGINT UNSIGNED NULL,
        PRIMARY KEY (id),
        KEY idx_bar_stock_movements_product_date (product_id, date_operation, created_at),
        KEY idx_bar_stock_movements_source (source_module, reference_id),
        CONSTRAINT fk_bar_stock_movements_product FOREIGN KEY (product_id) REFERENCES bar_products (id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `).catch((error) => {
      barStockMovementsReady = undefined;
      throw error;
    });
  }
  await barStockMovementsReady;
}

// --- Inventaires physiques --------------------------------------------------
async function createInventory(cle, payload = {}, userId = null) {
  const { kind, id, locationId } = parseOverviewKey(cle);
  const stockReel = Number(payload.stock_reel);
  if (!Number.isFinite(stockReel) || stockReel < 0) {
    throw ApiError.badRequest('Le stock réel doit être un nombre positif ou nul');
  }
  if ((kind === 'BAR' || kind === 'VIP' || (kind === 'STK' && [HOTEL_LOCATION_ID, 10, 11].includes(locationId)))
    && !Number.isInteger(stockReel)) {
    throw ApiError.badRequest('Le stock réel doit être un nombre entier pour cet emplacement');
  }
  const regularise = payload.regularise === true || payload.regularise === 1 || payload.regularise === '1';

  return withTransaction(async (conn) => {
    let itemType;
    let theoretical;
    let movement = null;
    let resolvedLocationId = locationId;
    let inventoryProductId = kind === 'ING' ? null : id;

    if (kind === 'BAR' || kind === 'VIP') {
      itemType = 'BAR_PRODUCT';
      resolvedLocationId = kind === 'VIP' ? 13 : 3;
      const [[product]] = await conn.query('SELECT id, nom FROM bar_products WHERE id = ? FOR UPDATE', [id]);
      if (!product) throw ApiError.notFound('Article introuvable');
      const [[stock]] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id]);
      theoretical = Number(stock?.quantite || 0);
      if (regularise && stockReel !== theoretical) {
        movement = await recordBarMovement({
          productId: id,
          locationId: resolvedLocationId,
          type: stockReel > theoretical ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(stockReel - theoretical),
          sourceModule: 'INVENTAIRE',
          referenceId: null,
          motif: payload.motif ? String(payload.motif).trim() : 'Régularisation d’inventaire',
          commentaire: payload.commentaire || null,
          userId,
          allowNegative: true,
          dateOperation: payload.inventory_date || null,
          conn,
        });
      }
    } else if (kind === 'ING') {
      itemType = 'INGREDIENT';
      resolvedLocationId = locationId;
      const [[ingredient]] = await conn.query(
        'SELECT id, nom FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE',
        [id]
      );
      if (!ingredient) throw ApiError.notFound('Ingrédient introuvable');
      const [[stock]] = await conn.query(
        'SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE',
        [id, locationId]
      );
      theoretical = Number(stock?.quantite || 0);
      if (regularise && stockReel !== theoretical) {
        movement = await recordIngredientMovement({
          ingredientId: id,
          locationId,
          type: stockReel > theoretical ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(stockReel - theoretical),
          sourceModule: 'INVENTAIRE',
          motif: payload.motif ? String(payload.motif).trim() : 'Régularisation d’inventaire',
          commentaire: payload.commentaire || null,
          userId,
          allowNegative: true,
          dateOperation: payload.inventory_date || null,
          conn,
        });
      }
    } else {
      itemType = 'PRODUCT';
      const [[row]] = await conn.query('SELECT * FROM stocks WHERE id = ? FOR UPDATE', [id]);
      if (!row) throw ApiError.notFound('Article introuvable');
      theoretical = Number(row.quantite);
      resolvedLocationId = row.location_id;
      inventoryProductId = row.product_id;
      if (regularise && stockReel !== theoretical) {
        movement = await recordMovement({
          productId: row.product_id,
          locationId: row.location_id,
          type: stockReel > theoretical ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(stockReel - theoretical),
          sourceModule: 'INVENTAIRE',
          motif: payload.motif ? String(payload.motif).trim() : 'Régularisation d’inventaire',
          commentaire: payload.commentaire || null,
          userId,
          allowNegative: true,
          dateOperation: payload.inventory_date || null,
          conn,
        });
      }
    }

    const [result] = await conn.query(
      `INSERT INTO stock_inventories
         (item_type, product_id, ingredient_id, location_id, inventory_date,
          stock_theorique, stock_reel, ecart, motif, commentaire, user_id, regularise, movement_id)
       VALUES (?, ?, ?, ?, COALESCE(?, CURDATE()), ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        itemType,
        inventoryProductId,
        kind === 'ING' ? id : null,
        resolvedLocationId,
        payload.inventory_date || null,
        theoretical,
        stockReel,
        stockReel - theoretical,
        payload.motif ? String(payload.motif).trim() : null,
        payload.commentaire ? String(payload.commentaire).trim() : null,
        userId,
        regularise ? 1 : 0,
        movement?.id || null,
      ]
    );
    const [[inventory]] = await conn.query('SELECT * FROM stock_inventories WHERE id = ?', [result.insertId]);
    return { inventory, theoretical, difference: stockReel - theoretical, regularise, movement };
  });
}

async function getDailyFridgeInventory() {
  const [rows] = await pool.query(
    `SELECT CONCAT('STK-', s.id) AS cle, s.product_id, s.location_id,
            p.nom, p.unite, s.quantite AS stock_actuel,
            COALESCE(inv.stock_reel, s.quantite) AS stock_theorique,
            COALESCE(SUM(CASE
              WHEN m.source_module = 'VENTE_BAR_FRIGO' AND m.type_mouvement = 'SORTIE' THEN m.quantite
              ELSE 0
            END), 0) AS ventes_depuis_comptage,
            COALESCE(SUM(CASE
              WHEN m.source_module IN ('TRANSFERT', 'TRANSFERT_APPROUVE') AND m.type_mouvement = 'ENTREE' THEN m.quantite
              ELSE 0
            END), 0) AS transferts_depuis_comptage,
            CASE WHEN inv.id IS NULL THEN s.quantite
                 ELSE inv.stock_reel + COALESCE(SUM(CASE
                   WHEN m.type_mouvement = 'ENTREE' THEN m.quantite
                   WHEN m.type_mouvement = 'SORTIE' THEN -m.quantite
                   WHEN m.type_mouvement = 'AJUSTEMENT' THEN m.quantite
                   ELSE 0
                 END), 0)
            END AS reste_prevu
       FROM stocks s
       JOIN products p ON p.id = s.product_id
       LEFT JOIN (
         SELECT inv.*
           FROM stock_inventories inv
           JOIN (
             SELECT product_id, location_id, MAX(id) AS id
               FROM stock_inventories
              WHERE item_type = 'PRODUCT'
              GROUP BY product_id, location_id
           ) latest ON latest.id = inv.id
       ) inv ON inv.product_id = s.product_id AND inv.location_id = s.location_id
       LEFT JOIN stock_movements m
         ON m.product_id = s.product_id
        AND m.location_id = s.location_id
        AND (inv.id IS NULL OR m.created_at > inv.created_at
             OR (m.created_at = inv.created_at AND m.id > COALESCE(inv.movement_id, 0)))
      WHERE s.location_id IN (10, 11) AND p.actif = 1
      GROUP BY s.id, s.product_id, s.location_id, p.nom, p.unite, s.quantite,
               inv.id, inv.stock_reel
      ORDER BY s.location_id, p.nom`,
    []
  );
  return rows.map((row) => {
    return {
      cle: row.cle,
      product_id: Number(row.product_id),
      location_id: Number(row.location_id),
      nom: row.nom,
      unite: row.unite,
      stock_theorique: Number(row.stock_theorique || 0),
      ventes_depuis_comptage: Number(row.ventes_depuis_comptage || 0),
      transferts_depuis_comptage: Number(row.transferts_depuis_comptage || 0),
      reste_prevu: Number(row.reste_prevu || 0),
    };
  });
}

async function listInventories({ month = null, cle = null, limit = 100, offset = 0 } = {}) {
  const { start, endExclusive } = monthBounds(month);
  const params = [start, endExclusive];
  let filter = '';
  if (cle) {
    const { kind, id, locationId } = parseOverviewKey(cle);
    if (kind === 'BAR' || kind === 'VIP') {
      filter = " AND inv.item_type = 'BAR_PRODUCT' AND inv.product_id = ?";
      params.push(id);
      if (kind === 'VIP') {
        filter += ' AND inv.location_id = ?';
        params.push(13);
      }
    } else if (kind === 'ING') {
      filter = " AND inv.item_type = 'INGREDIENT' AND inv.ingredient_id = ? AND inv.location_id = ?";
      params.push(id, locationId);
    } else {
      const [[stock]] = await pool.query('SELECT product_id, location_id FROM stocks WHERE id = ?', [id]);
      if (!stock) return [];
      filter = " AND inv.item_type = 'PRODUCT' AND inv.product_id = ? AND inv.location_id = ?";
      params.push(stock.product_id, stock.location_id);
    }
  }
  const limitNum = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const offsetNum = Math.max(Number(offset) || 0, 0);
  const [rows] = await pool.query(
    `SELECT inv.*, COALESCE(bp.nom, p.nom, i.nom) AS article_nom,
            TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) AS user_nom
       FROM stock_inventories inv
       LEFT JOIN bar_products bp ON inv.item_type = 'BAR_PRODUCT' AND bp.id = inv.product_id
       LEFT JOIN products p ON inv.item_type = 'PRODUCT' AND p.id = inv.product_id
       LEFT JOIN restaurant_ingredients i ON inv.item_type = 'INGREDIENT' AND i.id = inv.ingredient_id
       LEFT JOIN users u ON u.id_admin = inv.user_id
      WHERE inv.inventory_date >= ? AND inv.inventory_date < ?${filter}
      ORDER BY inv.inventory_date DESC, inv.id DESC
      LIMIT ? OFFSET ?`,
    [...params, limitNum, offsetNum]
  );
  return rows.map((row) => ({
    ...row,
    stock_theorique: Number(row.stock_theorique),
    stock_reel: Number(row.stock_reel),
    ecart: Number(row.ecart),
    regularise: Boolean(row.regularise),
  }));
}

// --- Création d'un article dans n'importe quel module -----------------------
async function createArticle(payload = {}, userId = null) {
  const moduleName = String(payload.module || '').toUpperCase();
  const nom = String(payload.nom || '').trim();
  const categorie = String(payload.categorie || '').trim();
  const unite = String(payload.unite || 'unités').trim() || 'unités';
  const seuilMinimum = optionalNumber(payload.seuil_minimum, 'Le seuil minimum') ?? 0;
  const seuilMaximum = optionalNumber(payload.seuil_maximum, 'Le seuil maximum');
  const quantite = optionalNumber(payload.quantite, 'La quantité') ?? 0;
  const prixAchat = optionalNumber(payload.prix_achat, 'Le prix d’achat') ?? 0;
  const prixVente = optionalNumber(payload.prix_vente, 'Le prix de vente') ?? 0;
  const description = String(payload.description || '').trim() || null;
  const supplierId = payload.supplier_id === undefined || payload.supplier_id === null || payload.supplier_id === ''
    ? null : Number(payload.supplier_id);

  if (!nom) throw ApiError.badRequest('Le nom de l’article est requis');
  if (!['BAR', 'RESTAURANT', 'HOTEL', 'HEBERGEMENT', 'CASINO', 'STOCK'].includes(moduleName)) {
    throw ApiError.badRequest('Module de stock invalide');
  }
  if (supplierId !== null && (!Number.isInteger(supplierId) || supplierId <= 0)) {
    throw ApiError.badRequest('Fournisseur invalide');
  }

  return withTransaction(async (conn) => {
    if (supplierId !== null) {
      const [[supplier]] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
      if (!supplier) throw ApiError.badRequest('Fournisseur introuvable');
    }
    if (moduleName === 'BAR' && ![quantite, seuilMinimum, seuilMaximum ?? 0].every(Number.isInteger)) {
      throw ApiError.badRequest('Les quantités du Bar doivent être des nombres entiers');
    }
    const locationMap = { BAR: 6, RESTAURANT: 7, HEBERGEMENT: 1, HOTEL: 5, CASINO: 4, STOCK: Number(payload.location_id) || 6 };
    const locationId = Number(payload.location_id) || locationMap[moduleName] || 5;
    if (!Number.isInteger(locationId) || locationId <= 0) {
      throw ApiError.badRequest('Emplacement de stock invalide');
    }
    if (locationId === HOTEL_LOCATION_ID && ![quantite, seuilMinimum, seuilMaximum ?? 0].every(Number.isInteger)) {
      throw ApiError.badRequest('Les quantités du stock hôtel doivent être des nombres entiers');
    }
    const categoryId = await resolveCategory(conn, categorie || 'Divers');
    const sourceModule = ['BAR', 'RESTAURANT'].includes(moduleName) ? moduleName
      : locationId === 6 ? 'STOCK' : locationId === 7 ? 'RESTAURANT'
        : locationId === 5 ? 'HOTEL' : locationId === 1 ? 'HEBERGEMENT' : locationId === 4 ? 'CASINO' : 'GENERAL';
    const code = String(payload.code || '').trim()
      || `${sourceModule.slice(0, 3)}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const [productResult] = await conn.query(
      `INSERT INTO products (category_id, code, nom, unite, prix_achat, prix_vente, actif, type_produit, source_module, description, supplier_id)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'CONSOMMABLE', ?, ?, ?)`,
      [categoryId, code, nom, unite, prixAchat, prixVente, sourceModule, description, supplierId]
    );
    const productId = productResult.insertId;
    const [stockResult] = await conn.query(
      'INSERT INTO stocks (product_id, location_id, quantite, seuil_minimum, seuil_maximum, stock_initial, stock_initial_date) VALUES (?, ?, 0, ?, ?, ?, CURDATE())',
      [productId, locationId, seuilMinimum, seuilMaximum, quantite]
    );
    if (quantite > 0) {
      await recordMovement({
        productId,
        locationId,
        type: 'ENTREE',
        quantite,
        sourceModule: 'STOCK_MANUEL',
        motif: 'Stock initial',
        userId,
        allowNegative: false,
        conn,
      });
    }
    return { cle: `STK-${stockResult.insertId}` };
  });
}

// --- Historique consolidé ---------------------------------------------------
async function listStockHistory({ month = null, cle = null, module = null, type = null, limit = 100, offset = 0 } = {}) {
  const { start, endExclusive } = monthBounds(month);
  const barParams = [start, endExclusive];
  const barOrderParams = [start, endExclusive];
  const productParams = [start, endExclusive];
  const ingredientParams = [start, endExclusive];
  let barFilter = '';
  let barOrderFilter = '';
  let productFilter = '';
  let ingredientFilter = '';

  if (cle) {
    const parsed = parseOverviewKey(cle);
    if (parsed.kind === 'BAR' || parsed.kind === 'VIP') {
      barFilter = parsed.kind === 'VIP'
        ? ' AND m.product_id = ? AND m.location_id = 13'
        : ' AND m.product_id = ?';
      barParams.push(parsed.id);
      barOrderFilter = ' AND i.source_product_id = ?'; barOrderParams.push(parsed.id);
      productFilter = ' AND 1 = 0';
      ingredientFilter = ' AND 1 = 0';
    } else if (parsed.kind === 'ING') {
      ingredientFilter = ' AND m.ingredient_id = ? AND m.location_id = ?';
      ingredientParams.push(parsed.id, parsed.locationId);
      barFilter = ' AND 1 = 0';
      barOrderFilter = ' AND 1 = 0';
      productFilter = ' AND 1 = 0';
    } else {
      const [[stock]] = await pool.query('SELECT product_id, location_id FROM stocks WHERE id = ?', [parsed.id]);
      if (!stock) return [];
      productFilter = ' AND m.product_id = ? AND m.location_id = ?';
      productParams.push(stock.product_id, stock.location_id);
      barFilter = ' AND 1 = 0';
      barOrderFilter = ' AND 1 = 0';
      ingredientFilter = ' AND 1 = 0';
    }
  }

  const limitNum = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const offsetNum = Math.max(Number(offset) || 0, 0);
  const outer = [];
  const outerParams = [];
  if (module) { outer.push('h.module = ?'); outerParams.push(String(module).toUpperCase()); }
  if (type) { outer.push('h.type_mouvement = ?'); outerParams.push(String(type).toUpperCase()); }

  const [rows] = await pool.query(
    `SELECT * FROM (
       SELECT 'BAR' COLLATE utf8mb4_unicode_ci AS module, 'BAR_PRODUCT' COLLATE utf8mb4_unicode_ci AS item_type,
              m.product_id AS item_id, m.location_id,
              bp.nom COLLATE utf8mb4_unicode_ci AS article_nom, bs.unite COLLATE utf8mb4_unicode_ci AS unite,
              m.id, 'BAR_STOCK' COLLATE utf8mb4_unicode_ci AS source,
              m.date_operation, m.created_at, m.type_mouvement COLLATE utf8mb4_unicode_ci AS type_mouvement,
              m.quantite, m.stock_after,
              COALESCE(m.motif, m.source_module) COLLATE utf8mb4_unicode_ci AS motif,
              m.reference_externe COLLATE utf8mb4_unicode_ci AS reference_externe,
              m.commentaire COLLATE utf8mb4_unicode_ci AS commentaire,
              TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) COLLATE utf8mb4_unicode_ci AS user_nom,
              CASE WHEN m.source_module IN ('VENTE_BAR', 'VENTE') THEN 1 ELSE 0 END AS est_vente
         FROM bar_stock_movements m
         JOIN bar_products bp ON bp.id = m.product_id
         LEFT JOIN bar_stock bs ON bs.product_id = m.product_id
         LEFT JOIN users u ON u.id_admin = m.user_id
        WHERE COALESCE(m.date_operation, DATE(m.created_at)) >= ?
          AND COALESCE(m.date_operation, DATE(m.created_at)) < ?${barFilter}
       UNION ALL
       SELECT 'BAR' COLLATE utf8mb4_unicode_ci AS module, 'BAR_PRODUCT' COLLATE utf8mb4_unicode_ci AS item_type,
              i.source_product_id AS item_id, 3 AS location_id,
              bp.nom COLLATE utf8mb4_unicode_ci AS article_nom, bs.unite COLLATE utf8mb4_unicode_ci AS unite,
              -i.id AS id, 'BAR_ORDER' COLLATE utf8mb4_unicode_ci AS source,
              DATE(COALESCE(bo.paid_at, bo.created_at)) AS date_operation,
              COALESCE(bo.paid_at, bo.created_at) AS created_at,
              'SORTIE' COLLATE utf8mb4_unicode_ci AS type_mouvement, i.quantite, NULL AS stock_after,
              CONCAT('Vente – commande bar #', bo.id) COLLATE utf8mb4_unicode_ci AS motif,
              NULL AS reference_externe, NULL AS commentaire,
              TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) COLLATE utf8mb4_unicode_ci AS user_nom,
              1 AS est_vente
         FROM bar_order_items i
         JOIN bar_orders bo ON bo.id = i.order_id
         JOIN bar_products bp ON bp.id = i.source_product_id
         LEFT JOIN bar_stock bs ON bs.product_id = i.source_product_id
         LEFT JOIN users u ON u.id_admin = bo.paid_by
        WHERE COALESCE(i.source_module, 'BAR') = 'BAR'
          AND bo.statut IN ('ENCAISSEE', 'CLOTUREE')
          AND COALESCE(bo.paid_at, bo.created_at) >= ?
          AND COALESCE(bo.paid_at, bo.created_at) < ?${barOrderFilter}
          AND NOT EXISTS (
            SELECT 1 FROM bar_stock_movements m
             WHERE m.source_module = 'VENTE_BAR'
               AND m.reference_id = bo.id
               AND m.product_id = i.source_product_id
          )
       UNION ALL
       SELECT UPPER(COALESCE(p.source_module, sl.nom)) COLLATE utf8mb4_unicode_ci AS module,
              'PRODUCT' COLLATE utf8mb4_unicode_ci AS item_type,
              m.product_id AS item_id, m.location_id, p.nom COLLATE utf8mb4_unicode_ci AS article_nom,
              p.unite COLLATE utf8mb4_unicode_ci AS unite, m.id,
              'STOCK' COLLATE utf8mb4_unicode_ci AS source, m.date_operation, m.created_at,
              m.type_mouvement COLLATE utf8mb4_unicode_ci AS type_mouvement, m.quantite, m.stock_after,
              COALESCE(m.motif, m.source_module) COLLATE utf8mb4_unicode_ci AS motif,
              m.reference_externe COLLATE utf8mb4_unicode_ci AS reference_externe,
              m.commentaire COLLATE utf8mb4_unicode_ci AS commentaire,
              TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) COLLATE utf8mb4_unicode_ci AS user_nom,
              CASE WHEN m.source_module IN ('RESTAURANT', 'VENTE') THEN 1 ELSE 0 END AS est_vente
         FROM stock_movements m
         JOIN products p ON p.id = m.product_id
         LEFT JOIN stock_locations sl ON sl.id = m.location_id
         LEFT JOIN users u ON u.id_admin = m.user_id
        WHERE COALESCE(m.date_operation, DATE(m.created_at)) >= ?
          AND COALESCE(m.date_operation, DATE(m.created_at)) < ?${productFilter}
       UNION ALL
       SELECT 'RESTAURANT' COLLATE utf8mb4_unicode_ci AS module,
              'INGREDIENT' COLLATE utf8mb4_unicode_ci AS item_type, m.ingredient_id AS item_id,
              m.location_id, i.nom COLLATE utf8mb4_unicode_ci AS article_nom,
              i.unite COLLATE utf8mb4_unicode_ci AS unite, m.id,
              'INGREDIENT' COLLATE utf8mb4_unicode_ci AS source,
              m.date_operation, m.created_at, m.type_mouvement COLLATE utf8mb4_unicode_ci AS type_mouvement,
              m.quantite, m.stock_after,
              COALESCE(m.motif, m.source_module) COLLATE utf8mb4_unicode_ci AS motif,
              m.reference_externe COLLATE utf8mb4_unicode_ci AS reference_externe,
              m.commentaire COLLATE utf8mb4_unicode_ci AS commentaire,
              TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) COLLATE utf8mb4_unicode_ci AS user_nom,
              CASE WHEN m.source_module IN ('RESTAURANT', 'VENTE') THEN 1 ELSE 0 END AS est_vente
         FROM restaurant_ingredient_stock_movements m
         JOIN restaurant_ingredients i ON i.id = m.ingredient_id
         LEFT JOIN users u ON u.id_admin = m.user_id
        WHERE COALESCE(m.date_operation, DATE(m.created_at)) >= ?
          AND COALESCE(m.date_operation, DATE(m.created_at)) < ?${ingredientFilter}
     ) h
     ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
     ORDER BY COALESCE(h.date_operation, DATE(h.created_at)) DESC, h.created_at DESC, h.id DESC
     LIMIT ? OFFSET ?`,
    [...barParams, ...barOrderParams, ...productParams, ...ingredientParams, ...outerParams, limitNum, offsetNum]
  );

  return rows.map((row) => ({
    ...row,
    quantite: Number(row.quantite),
    stock_after: row.stock_after === null ? null : Number(row.stock_after),
    est_vente: Boolean(row.est_vente),
  }));
}

async function stockByProduct(productId) {
  const [rows] = await pool.query(
    `SELECT s.*, sl.nom AS location_nom FROM stocks s
     JOIN stock_locations sl ON sl.id = s.location_id
     WHERE s.product_id = ?`,
    [productId]
  );
  return rows;
}

const CENTRAL_DEPOTS = { BAR: 6, CUISINE: 7, VIP: 13 };

async function listCentralDepotItems() {
  const [products] = await pool.query(
    `SELECT 'PRODUCT' AS item_type, p.id AS item_id, p.nom, p.unite,
            cat.nom AS categorie,
            s.location_id AS depot_location_id, sl.nom AS depot_nom, s.quantite,
            p.prix_achat, p.prix_vente, p.description, s.seuil_minimum, s.seuil_maximum,
            COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
              JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
             WHERE receipt.item_type = 'PRODUCT' AND receipt.item_id = p.id
               AND receipt.depot_location_id = s.location_id AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)) AS fournisseur_nom,
            COALESCE(p.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
             WHERE receipt.item_type = 'PRODUCT' AND receipt.item_id = p.id
               AND receipt.depot_location_id = s.location_id AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)) AS fournisseur_id
       FROM stocks s JOIN products p ON p.id = s.product_id
       JOIN stock_locations sl ON sl.id = s.location_id
       LEFT JOIN categories cat ON cat.id = p.category_id
       LEFT JOIN suppliers sup ON sup.id = p.supplier_id
      WHERE s.location_id IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12) AND p.actif = 1
        AND (s.location_id NOT IN (6, 7) OR COALESCE(p.type_produit, '') <> 'PRODUIT_FINI')
        AND NOT EXISTS (SELECT 1 FROM stock_central_item_exclusions x WHERE x.item_type = 'PRODUCT' AND x.item_id = p.id AND x.depot_location_id = s.location_id)
      UNION ALL
     SELECT 'BAR_PRODUCT', p.id, p.nom, COALESCE(s.unite, 'unit\u00e9s'), p.categorie, 6,
            (SELECT nom FROM stock_locations WHERE id = 6), COALESCE(c.quantite, 0),
            p.prix_achat, p.prix, p.description, COALESCE(s.seuil_minimum, 0), s.seuil_maximum,
            COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
              JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
             WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
               AND receipt.depot_location_id = 6 AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)),
            COALESCE(p.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
             WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
               AND receipt.depot_location_id = 6 AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1))
       FROM bar_products p LEFT JOIN bar_stock s ON s.product_id = p.id
       LEFT JOIN bar_central_stock c ON c.product_id = p.id
       LEFT JOIN suppliers sup ON sup.id = p.supplier_id
      WHERE LOWER(TRIM(COALESCE(p.categorie, ''))) NOT IN ('pizza', 'billard')
        AND NOT EXISTS (SELECT 1 FROM stock_central_item_exclusions x WHERE x.item_type = 'BAR_PRODUCT' AND x.item_id = p.id AND x.depot_location_id = 6)
      UNION ALL
     SELECT 'BAR_PRODUCT', p.id, p.nom, COALESCE(s.unite, 'unit\u00e9s'), p.categorie, 3,
            (SELECT nom FROM stock_locations WHERE id = 3), COALESCE(s.quantite, 0),
            p.prix_achat, p.prix, p.description, COALESCE(s.seuil_minimum, 0), s.seuil_maximum,
            COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
              JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
             WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
               AND receipt.depot_location_id = 6 AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)),
            COALESCE(p.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
              WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
                AND receipt.depot_location_id = 6 AND receipt.supplier_id IS NOT NULL
              ORDER BY receipt.id DESC LIMIT 1))
       FROM bar_products p JOIN bar_stock s ON s.product_id = p.id
       LEFT JOIN suppliers sup ON sup.id = p.supplier_id
      WHERE LOWER(TRIM(COALESCE(p.categorie, ''))) NOT IN ('pizza', 'billard')
      UNION ALL
     SELECT 'INGREDIENT', i.id, i.nom, i.unite, NULL, 7,
            (SELECT nom FROM stock_locations WHERE id = 7), COALESCE(s.quantite, 0),
            i.prix_achat, NULL, i.description, COALESCE(s.seuil_minimum, 0), s.seuil_maximum,
            COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
              JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
             WHERE receipt.item_type = 'INGREDIENT' AND receipt.item_id = i.id
               AND receipt.depot_location_id = 7 AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)),
            COALESCE(i.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
              WHERE receipt.item_type = 'INGREDIENT' AND receipt.item_id = i.id
                AND receipt.depot_location_id = 7 AND receipt.supplier_id IS NOT NULL
              ORDER BY receipt.id DESC LIMIT 1))
       FROM restaurant_ingredients i
       LEFT JOIN restaurant_ingredient_stocks s ON s.ingredient_id = i.id AND s.location_id = 7
       LEFT JOIN suppliers sup ON sup.id = i.supplier_id
      WHERE i.actif = 1
        AND NOT EXISTS (SELECT 1 FROM stock_central_item_exclusions x WHERE x.item_type = 'INGREDIENT' AND x.item_id = i.id AND x.depot_location_id = 7)
      UNION ALL
     SELECT 'INGREDIENT', i.id, i.nom, i.unite, NULL, s.location_id, sl.nom, COALESCE(s.quantite, 0),
            i.prix_achat, NULL, i.description, COALESCE(s.seuil_minimum, 0), s.seuil_maximum,
            COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
              JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
             WHERE receipt.item_type = 'INGREDIENT' AND receipt.item_id = i.id
               AND receipt.depot_location_id = s.location_id AND receipt.supplier_id IS NOT NULL
             ORDER BY receipt.id DESC LIMIT 1)),
            COALESCE(i.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
              WHERE receipt.item_type = 'INGREDIENT' AND receipt.item_id = i.id
                AND receipt.depot_location_id = s.location_id AND receipt.supplier_id IS NOT NULL
              ORDER BY receipt.id DESC LIMIT 1))
       FROM restaurant_ingredients i
       JOIN restaurant_ingredient_stocks s ON s.ingredient_id = i.id AND s.location_id IN (2, 8, 9, 11)
       JOIN stock_locations sl ON sl.id = s.location_id
       LEFT JOIN suppliers sup ON sup.id = i.supplier_id
      WHERE i.actif = 1
      ORDER BY depot_location_id, nom`
  );
  if (getBusinessModule() === 'vip') {
    const [vipItems] = await pool.query(
      `SELECT 'BAR_PRODUCT' AS item_type, p.id AS item_id, p.nom,
              COALESCE(s.unite, 'unités') AS unite, p.categorie,
              13 AS depot_location_id, sl.nom AS depot_nom, COALESCE(s.quantite, 0) AS quantite,
              p.prix_achat, p.prix AS prix_vente, p.description,
              COALESCE(s.seuil_minimum, 0) AS seuil_minimum, s.seuil_maximum,
              COALESCE(sup.nom, (SELECT receipt_supplier.nom FROM stock_central_receipts receipt
                JOIN suppliers receipt_supplier ON receipt_supplier.id = receipt.supplier_id
               WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
                 AND receipt.depot_location_id = 13 AND receipt.supplier_id IS NOT NULL
               ORDER BY receipt.id DESC LIMIT 1)) AS fournisseur_nom,
              COALESCE(p.supplier_id, (SELECT receipt.supplier_id FROM stock_central_receipts receipt
               WHERE receipt.item_type = 'BAR_PRODUCT' AND receipt.item_id = p.id
                 AND receipt.depot_location_id = 13 AND receipt.supplier_id IS NOT NULL
               ORDER BY receipt.id DESC LIMIT 1)) AS fournisseur_id
         FROM bar_products p
         LEFT JOIN bar_stock s ON s.product_id = p.id
         LEFT JOIN suppliers sup ON sup.id = p.supplier_id
         JOIN stock_locations sl ON sl.id = 13
        WHERE NOT EXISTS (
            SELECT 1 FROM stock_central_item_exclusions x
             WHERE x.item_type = 'BAR_PRODUCT' AND x.item_id = p.id AND x.depot_location_id = 13
          )
        ORDER BY p.nom`
    );
    products.push(...vipItems);
  }
  return products;
}
async function updateCentralDepotItem(itemType, itemId, depotLocationId, quantity, userId = null, movement = {}) {
  const type = String(itemType || '').toUpperCase();
  const id = Number(itemId);
  const locationId = Number(depotLocationId);
  const nextQuantity = Number(quantity);
  const movementDate = movement.date_operation || null;
  const movementMotif = movement.motif ? String(movement.motif).trim().slice(0, 200) : 'Modification du dépôt principal';
  const movementReference = movement.reference_externe ? String(movement.reference_externe).trim().slice(0, 120) : null;
  const movementComment = movement.commentaire ? String(movement.commentaire).trim().slice(0, 500) : null;
  const hasSupplierUpdate = Object.prototype.hasOwnProperty.call(movement, 'supplier_id');
  const supplierId = movement.supplier_id === undefined || movement.supplier_id === null || movement.supplier_id === ''
    ? null : Number(movement.supplier_id);
  const isVipDepot = locationId === CENTRAL_DEPOTS.VIP && getBusinessModule() === 'vip';
  const expectedLocation = type === 'BAR_PRODUCT' ? (isVipDepot ? CENTRAL_DEPOTS.VIP : CENTRAL_DEPOTS.BAR)
    : type === 'INGREDIENT' ? CENTRAL_DEPOTS.CUISINE : locationId;
  if (!['PRODUCT', 'BAR_PRODUCT', 'INGREDIENT'].includes(type) || !Number.isInteger(id) || id <= 0
    || (type === 'BAR_PRODUCT'
      ? ![CENTRAL_DEPOTS.BAR, ...(getBusinessModule() === 'vip' ? [CENTRAL_DEPOTS.VIP] : [])].includes(locationId)
      : type === 'INGREDIENT' ? locationId !== CENTRAL_DEPOTS.CUISINE : ![CENTRAL_DEPOTS.BAR, CENTRAL_DEPOTS.CUISINE].includes(locationId))
    || locationId !== expectedLocation) {
    throw ApiError.badRequest('Article ou dépôt central invalide');
  }
  if (!Number.isFinite(nextQuantity) || nextQuantity < 0) throw ApiError.badRequest('La quantité doit être positive ou nulle');
  if ((locationId === CENTRAL_DEPOTS.BAR || type === 'BAR_PRODUCT') && !Number.isInteger(nextQuantity)) {
    throw ApiError.badRequest(isVipDepot
      ? 'Les quantités du dépôt VIP doivent être des nombres entiers'
      : 'Les quantités du dépôt central Bar doivent être des nombres entiers');
  }

  if (hasSupplierUpdate && supplierId !== null && (!Number.isInteger(supplierId) || supplierId <= 0)) {
    throw ApiError.badRequest('Fournisseur invalide');
  }
  return withTransaction(async (conn) => {
    if (hasSupplierUpdate && supplierId !== null) {
      const [[supplier]] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
      if (!supplier) throw ApiError.badRequest('Fournisseur introuvable');
    }
    const [[pending]] = await conn.query(
      `SELECT COALESCE(SUM(quantite), 0) AS total FROM stock_transfer_requests
        WHERE item_type = ? AND item_id = ? AND statut = 'EN_ATTENTE'`, [type, id]
    );
    let current = 0;
    if (type === 'PRODUCT') {
      const [[stock]] = await conn.query('SELECT id, quantite FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE', [id, locationId]);
      if (!stock) throw ApiError.notFound('Article introuvable dans ce dépôt');
      current = Number(stock.quantite || 0);
      const [[product]] = await conn.query('SELECT id FROM products WHERE id = ? FOR UPDATE', [id]);
      if (!product) throw ApiError.notFound('Article introuvable');
      const productFields = [];
      const productParams = [];
      if (movement.nom !== undefined) {
        if (!String(movement.nom).trim()) throw ApiError.badRequest('Le nom de l’article est requis');
        productFields.push('nom = ?'); productParams.push(String(movement.nom).trim());
      }
      if (movement.categorie !== undefined) {
        const categoryId = await resolveCategory(conn, movement.categorie);
        if (categoryId) { productFields.push('category_id = ?'); productParams.push(categoryId); }
      }
      if (movement.unite !== undefined) { productFields.push('unite = ?'); productParams.push(String(movement.unite || '').trim() || 'unités'); }
      if (movement.prix_achat !== undefined) { productFields.push('prix_achat = ?'); productParams.push(optionalNumber(movement.prix_achat, 'Le prix d’achat')); }
      if (movement.prix_vente !== undefined) { productFields.push('prix_vente = ?'); productParams.push(optionalNumber(movement.prix_vente, 'Le prix de vente')); }
      if (movement.description !== undefined) { productFields.push('description = ?'); productParams.push(String(movement.description || '').trim() || null); }
      if (hasSupplierUpdate) { productFields.push('supplier_id = ?'); productParams.push(supplierId); }
      if (productFields.length) await conn.query(`UPDATE products SET ${productFields.join(', ')} WHERE id = ?`, [...productParams, id]);
      const stockFields = [];
      const stockParams = [];
      if (movement.seuil_minimum !== undefined) { stockFields.push('seuil_minimum = ?'); stockParams.push(optionalNumber(movement.seuil_minimum, 'Le seuil minimum', { integer: locationId === 6 })); }
      if (movement.seuil_maximum !== undefined) { stockFields.push('seuil_maximum = ?'); stockParams.push(optionalNumber(movement.seuil_maximum, 'Le seuil maximum', { integer: locationId === 6 })); }
      if (stockFields.length) await conn.query(`UPDATE stocks SET ${stockFields.join(', ')} WHERE id = ?`, [...stockParams, stock.id]);
      if (nextQuantity < Number(pending.total || 0)) throw ApiError.conflict('La quantité ne peut pas être inférieure aux demandes de transfert en attente');
      if (nextQuantity !== current) await recordMovement({
        productId: id, locationId, type: nextQuantity > current ? 'ENTREE' : 'SORTIE',
        quantite: Math.abs(nextQuantity - current), sourceModule: 'STOCK_MANUEL',
        motif: movementMotif, userId, allowNegative: false, dateOperation: movementDate,
        referenceExterne: movementReference, commentaire: movementComment, conn,
      });
    } else if (type === 'BAR_PRODUCT') {
      const [[product]] = await conn.query('SELECT id, categorie FROM bar_products WHERE id = ? FOR UPDATE', [id]);
      if (!product) throw ApiError.notFound('Article introuvable dans le dépôt');
      const productFields = [];
      const productParams = [];
      if (movement.nom !== undefined) {
        if (!String(movement.nom).trim()) throw ApiError.badRequest('Le nom de l’article est requis');
        productFields.push('nom = ?'); productParams.push(String(movement.nom).trim().slice(0, 150));
      }
      if (movement.categorie !== undefined) { productFields.push('categorie = ?'); productParams.push(String(movement.categorie).trim().slice(0, 50) || 'Bar'); }
      if (movement.prix_achat !== undefined) { productFields.push('prix_achat = ?'); productParams.push(optionalNumber(movement.prix_achat, 'Le prix d’achat')); }
      if (movement.prix_vente !== undefined) { productFields.push('prix = ?'); productParams.push(optionalNumber(movement.prix_vente, 'Le prix de vente')); }
      if (movement.description !== undefined) { productFields.push('description = ?'); productParams.push(String(movement.description || '').trim() || null); }
      if (hasSupplierUpdate) { productFields.push('supplier_id = ?'); productParams.push(supplierId); }
      if (productFields.length) await conn.query(`UPDATE bar_products SET ${productFields.join(', ')} WHERE id = ?`, [...productParams, id]);
      const stockFields = [];
      const stockParams = [];
      if (movement.unite !== undefined) { stockFields.push('unite = ?'); stockParams.push(String(movement.unite || '').trim() || 'unitÃ©s'); }
      if (movement.seuil_minimum !== undefined) { stockFields.push('seuil_minimum = ?'); stockParams.push(optionalNumber(movement.seuil_minimum, 'Le seuil minimum', { integer: true })); }
      if (movement.seuil_maximum !== undefined) { stockFields.push('seuil_maximum = ?'); stockParams.push(optionalNumber(movement.seuil_maximum, 'Le seuil maximum', { integer: true })); }
      await conn.query('INSERT IGNORE INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, 0, 0, ?)', [id, String(movement.unite || 'unitÃ©s').trim() || 'unitÃ©s']);
      if (stockFields.length) await conn.query(`UPDATE bar_stock SET ${stockFields.join(', ')} WHERE product_id = ?`, [...stockParams, id]);
      const [[balance]] = isVipDepot
        ? await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id])
        : await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [id]);
      if (!isVipDepot) {
        await conn.query('INSERT IGNORE INTO bar_central_stock (product_id, quantite) VALUES (?, 0)', [id]);
      }
      const currentBalance = balance || { quantite: 0 };
      current = Number(currentBalance.quantite || 0);
      if (nextQuantity < Number(pending.total || 0)) throw ApiError.conflict('La quantité ne peut pas être inférieure aux demandes de transfert en attente');
      if (nextQuantity !== current) {
        if (isVipDepot) {
          await recordBarMovement({
            productId: id, locationId: CENTRAL_DEPOTS.VIP,
            type: nextQuantity > current ? 'ENTREE' : 'SORTIE',
            quantite: Math.abs(nextQuantity - current), sourceModule: 'STOCK_MANUEL',
            motif: movementMotif, userId, dateOperation: movementDate,
            referenceExterne: movementReference, commentaire: movementComment, conn,
          });
        } else {
          await conn.query('UPDATE bar_central_stock SET quantite = ? WHERE product_id = ?', [nextQuantity, id]);
          await conn.query(`INSERT INTO bar_stock_movements
            (product_id, location_id, type_mouvement, quantite, source_module, created_at, date_operation, stock_after, motif, user_id, reference_externe, commentaire)
            VALUES (?, 6, ?, ?, 'STOCK_MANUEL', NOW(), COALESCE(?, CURDATE()), ?, ?, ?, ?, ?)`,
          [id, nextQuantity > current ? 'ENTREE' : 'SORTIE', Math.abs(nextQuantity - current), movementDate, nextQuantity, movementMotif, userId, movementReference, movementComment]);
        }
      }
    } else {
      const [[ingredient]] = await conn.query('SELECT id, unite FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE', [id]);
      if (!ingredient) throw ApiError.notFound('Article introuvable dans le dépôt');
      const newUnit = movement.unite === undefined ? ingredient.unite : String(movement.unite || '').trim();
      if (!newUnit) throw ApiError.badRequest('L’unité est requise');
      if (newUnit !== ingredient.unite) {
        const [recipeUnits] = await conn.query('SELECT unite FROM recipe_items WHERE ingredient_id = ?', [id]);
        const incompatible = recipeUnits.find(row => convertQuantity(1, row.unite || ingredient.unite, newUnit) === null);
        if (incompatible) {
          throw ApiError.badRequest(`Impossible de modifier l’unité : elle est incompatible avec une unité utilisée dans les recettes (${incompatible.unite || ingredient.unite}).`);
        }
      }
      const ingredientFields = [];
      const ingredientParams = [];
      if (movement.nom !== undefined) {
        if (!String(movement.nom).trim()) throw ApiError.badRequest('Le nom de l’ingrédient est requis');
        ingredientFields.push('nom = ?'); ingredientParams.push(String(movement.nom).trim());
      }
      if (movement.unite !== undefined) { ingredientFields.push('unite = ?'); ingredientParams.push(newUnit); }
      if (movement.prix_achat !== undefined) { ingredientFields.push('prix_achat = ?'); ingredientParams.push(optionalNumber(movement.prix_achat, 'Le prix d’achat')); }
      if (movement.description !== undefined) { ingredientFields.push('description = ?'); ingredientParams.push(String(movement.description || '').trim() || null); }
      if (hasSupplierUpdate) { ingredientFields.push('supplier_id = ?'); ingredientParams.push(supplierId); }
      if (ingredientFields.length) {
        await conn.query(`UPDATE restaurant_ingredients SET ${ingredientFields.join(', ')} WHERE id = ?`, [...ingredientParams, id]);
      }
      await conn.query(
        'INSERT IGNORE INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite, seuil_minimum) VALUES (?, 7, 0, 0)',
        [id]
      );
      const [[balance]] = await conn.query('SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = 7 FOR UPDATE', [id]);
      current = Number(balance?.quantite || 0);
      const stockFields = [];
      const stockParams = [];
      if (movement.seuil_minimum !== undefined) { stockFields.push('seuil_minimum = ?'); stockParams.push(optionalNumber(movement.seuil_minimum, 'Le seuil minimum')); }
      if (movement.seuil_maximum !== undefined) { stockFields.push('seuil_maximum = ?'); stockParams.push(optionalNumber(movement.seuil_maximum, 'Le seuil maximum')); }
      if (stockFields.length) await conn.query(`UPDATE restaurant_ingredient_stocks SET ${stockFields.join(', ')} WHERE ingredient_id = ? AND location_id = 7`, [...stockParams, id]);
      if (nextQuantity < Number(pending.total || 0)) throw ApiError.conflict('La quantité ne peut pas être inférieure aux demandes de transfert en attente');
      if (nextQuantity !== current) await recordIngredientMovement({
        ingredientId: id, locationId: 7, type: nextQuantity > current ? 'ENTREE' : 'SORTIE',
        quantite: Math.abs(nextQuantity - current), sourceModule: 'STOCK_MANUEL',
        motif: movementMotif, userId, allowNegative: false, dateOperation: movementDate,
        referenceExterne: movementReference, commentaire: movementComment, conn,
      });
    }
    return { item_type: type, item_id: id, depot_location_id: locationId, quantite: nextQuantity };
  });
}

async function deleteCentralDepotItem(itemType, itemId, depotLocationId, userId = null) {
  const type = String(itemType || '').toUpperCase();
  const id = Number(itemId);
  const locationId = Number(depotLocationId);
  const isVipDepot = locationId === CENTRAL_DEPOTS.VIP && getBusinessModule() === 'vip';
  const expectedLocation = type === 'BAR_PRODUCT' ? (isVipDepot ? CENTRAL_DEPOTS.VIP : CENTRAL_DEPOTS.BAR)
    : type === 'INGREDIENT' ? CENTRAL_DEPOTS.CUISINE : locationId;
  if (!['PRODUCT', 'BAR_PRODUCT', 'INGREDIENT'].includes(type) || !Number.isInteger(id) || id <= 0
    || (type === 'BAR_PRODUCT'
      ? ![CENTRAL_DEPOTS.BAR, ...(getBusinessModule() === 'vip' ? [CENTRAL_DEPOTS.VIP] : [])].includes(locationId)
      : type === 'INGREDIENT' ? locationId !== CENTRAL_DEPOTS.CUISINE : ![CENTRAL_DEPOTS.BAR, CENTRAL_DEPOTS.CUISINE].includes(locationId))
    || locationId !== expectedLocation) {
    throw ApiError.badRequest('Article ou dépôt central invalide');
  }
  return withTransaction(async (conn) => {
    const [[pending]] = await conn.query(
      `SELECT id FROM stock_transfer_requests WHERE item_type = ? AND item_id = ? AND statut = 'EN_ATTENTE' LIMIT 1`, [type, id]
    );
    if (pending) throw ApiError.conflict('Impossible de supprimer un article ayant une demande de transfert en attente');
    if (type === 'PRODUCT') {
      const [[stock]] = await conn.query('SELECT id, quantite FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE', [id, locationId]);
      if (!stock) throw ApiError.notFound('Article introuvable dans ce dépôt');
      if (Number(stock.quantite || 0) > 0) await recordMovement({
        productId: id, locationId, type: 'SORTIE', quantite: Number(stock.quantite),
        sourceModule: 'STOCK_MANUEL', motif: 'Suppression du dépôt principal', userId, allowNegative: false, conn,
      });
      await conn.query('DELETE FROM stocks WHERE id = ?', [stock.id]);
    } else if (type === 'BAR_PRODUCT') {
      const [[balance]] = isVipDepot
        ? await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id])
        : await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [id]);
      const quantity = Number(balance?.quantite || 0);
      if (quantity > 0) {
        if (isVipDepot) {
          await recordBarMovement({
            productId: id, locationId: CENTRAL_DEPOTS.VIP, type: 'SORTIE',
            quantite: quantity, sourceModule: 'STOCK_MANUEL',
            motif: 'Suppression du dépôt VIP', userId, allowNegative: false, conn,
          });
        } else {
          await conn.query(`INSERT INTO bar_stock_movements
            (product_id, location_id, type_mouvement, quantite, source_module, created_at, stock_after, motif, user_id)
            VALUES (?, 6, 'SORTIE', ?, 'STOCK_MANUEL', NOW(), 0, 'Suppression du dépôt principal', ?)`, [id, quantity, userId]);
        }
      }
      if (!isVipDepot) await conn.query('DELETE FROM bar_central_stock WHERE product_id = ?', [id]);
    } else {
      const [[balance]] = await conn.query('SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = 7 FOR UPDATE', [id]);
      if (balance && Number(balance.quantite || 0) > 0) await recordIngredientMovement({
        ingredientId: id, locationId: 7, type: 'SORTIE', quantite: Number(balance.quantite),
        sourceModule: 'STOCK_MANUEL', motif: 'Suppression du dépôt principal', userId, allowNegative: false, conn,
      });
      if (balance) await conn.query('DELETE FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = 7', [id]);
    }
    await conn.query(
      'INSERT INTO stock_central_item_exclusions (item_type, item_id, depot_location_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE created_at = CURRENT_TIMESTAMP',
      [type, id, locationId]
    );
    return { item_type: type, item_id: id, depot_location_id: locationId };
  });
}

async function receiveCentralStock(payload = {}, userId = null) {
  const itemType = String(payload.item_type || '').toUpperCase();
  const itemId = Number(payload.item_id);
  const quantity = Number(payload.quantite);
  const supplierId = payload.supplier_id ? Number(payload.supplier_id) : null;
  if (!['PRODUCT', 'BAR_PRODUCT', 'INGREDIENT'].includes(itemType) || !Number.isInteger(itemId) || itemId <= 0) {
    throw ApiError.badRequest('Article de réception invalide');
  }
  if (!Number.isFinite(quantity) || quantity <= 0) throw ApiError.badRequest('La quantité doit être strictement positive');
  if (supplierId !== null && (!Number.isInteger(supplierId) || supplierId <= 0)) throw ApiError.badRequest('Fournisseur invalide');
  const requestedDepot = Number(payload.depot_location_id);
  const isVipDepot = requestedDepot === CENTRAL_DEPOTS.VIP && getBusinessModule() === 'vip';
  if (requestedDepot === CENTRAL_DEPOTS.VIP && (!isVipDepot || itemType !== 'BAR_PRODUCT')) {
    throw ApiError.badRequest('Le dépôt VIP accepte les articles Bar du module VIP.');
  }
  const depotId = itemType === 'BAR_PRODUCT' ? (isVipDepot ? CENTRAL_DEPOTS.VIP : CENTRAL_DEPOTS.BAR)
    : itemType === 'INGREDIENT' ? CENTRAL_DEPOTS.CUISINE
      : ([CENTRAL_DEPOTS.BAR, CENTRAL_DEPOTS.CUISINE].includes(requestedDepot) ? requestedDepot : CENTRAL_DEPOTS.CUISINE);
  if ((itemType === 'BAR_PRODUCT' || (itemType === 'PRODUCT' && depotId === CENTRAL_DEPOTS.BAR))
    && !Number.isInteger(quantity)) {
    throw ApiError.badRequest(depotId === CENTRAL_DEPOTS.VIP
      ? 'Les quantités du dépôt VIP doivent être des nombres entiers'
      : 'Les quantités du dépôt central Bar doivent être des nombres entiers');
  }
  const reference = payload.reference_externe ? String(payload.reference_externe).trim().slice(0, 120) : null;
  const comment = payload.commentaire ? String(payload.commentaire).trim().slice(0, 500) : null;

  return withTransaction(async (conn) => {
    if (depotId === CENTRAL_DEPOTS.VIP) {
      const [[product]] = await conn.query('SELECT id FROM bar_products WHERE id = ? FOR UPDATE', [itemId]);
      if (!product) throw ApiError.notFound('Article introuvable dans le dépôt VIP');
    }
    await conn.query('DELETE FROM stock_central_item_exclusions WHERE item_type = ? AND item_id = ? AND depot_location_id = ?', [itemType, itemId, depotId]);
    const [result] = await conn.query(
      `INSERT INTO stock_central_receipts
        (item_type, item_id, depot_location_id, quantite, supplier_id, reference_externe, commentaire, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemType, itemId, depotId, quantity, supplierId, reference, comment, userId]
    );
    const receiptId = result.insertId;
    if (itemType === 'BAR_PRODUCT') {
      if (depotId === CENTRAL_DEPOTS.VIP) {
        await recordBarMovement({
          productId: itemId, locationId: CENTRAL_DEPOTS.VIP, type: 'ENTREE',
          quantite: quantity, sourceModule: 'RECEPTION_FOURNISSEUR',
          referenceId: receiptId, referenceExterne: reference,
          motif: 'Réception fournisseur dépôt VIP', commentaire: comment,
          supplierId, userId, conn,
        });
      } else {
        await conn.query('INSERT IGNORE INTO bar_central_stock (product_id, quantite) VALUES (?, 0)', [itemId]);
        const [[balance]] = await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [itemId]);
        const next = Number(balance.quantite) + quantity;
        await conn.query('UPDATE bar_central_stock SET quantite = ? WHERE product_id = ?', [next, itemId]);
        await conn.query(
          `INSERT INTO bar_stock_movements (product_id, location_id, type_mouvement, quantite, source_module, reference_id,
            reference_externe, created_at, stock_after, motif, commentaire, user_id, supplier_id)
           VALUES (?, 6, 'ENTREE', ?, 'RECEPTION_FOURNISSEUR', ?, ?, NOW(), ?, 'Réception fournisseur dépôt central', ?, ?, ?)`,
          [itemId, quantity, receiptId, reference, next, comment, userId, supplierId]
        );
      }
    } else if (itemType === 'INGREDIENT') {
      await recordIngredientMovement({ ingredientId: itemId, locationId: 7, type: 'ENTREE', quantite: quantity,
        sourceModule: 'RECEPTION_FOURNISSEUR', referenceId: receiptId, referenceExterne: reference,
        motif: 'Réception fournisseur dépôt central Cuisine', commentaire: comment, supplierId, userId, conn });
    } else {
      await recordMovement({ productId: itemId, locationId: depotId, type: 'ENTREE', quantite: quantity,
        sourceModule: 'RECEPTION_FOURNISSEUR', referenceId: receiptId, referenceExterne: reference,
        motif: 'Réception fournisseur dépôt central Cuisine', commentaire: comment, supplierId, userId,
        allowNegative: false, conn });
    }
    return { id: receiptId, item_type: itemType, item_id: itemId, depot_location_id: depotId, quantite: quantity };
  });
}

async function listStockTransferRequests({ limit } = {}) {
  const hasLimit = limit !== undefined && limit !== null && limit !== '';
  const parsedLimit = Number.parseInt(limit, 10);
  const safeLimit = hasLimit ? Math.min(500, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 100)) : null;
  const [rows] = await pool.query(
    `SELECT CAST(r.id AS SIGNED) AS id, r.item_type, r.item_id, r.source_location_id, r.destination_location_id,
            r.quantite, r.motif, r.commentaire, r.statut, r.requested_by, r.reviewed_by,
            r.reviewed_at, r.review_comment, r.created_at,
            CASE r.item_type WHEN 'BAR_PRODUCT' THEN bp.nom WHEN 'INGREDIENT' THEN ri.nom ELSE p.nom END AS article_nom,
            CASE r.item_type WHEN 'BAR_PRODUCT' THEN COALESCE(bs.unite, 'unités') WHEN 'INGREDIENT' THEN ri.unite ELSE p.unite END AS unite,
            src.nom AS source_nom, dst.nom AS destination_nom,
            TRIM(CONCAT(COALESCE(ru.prenom,''), ' ', COALESCE(ru.nom,''))) AS demandeur_nom,
            TRIM(CONCAT(COALESCE(vu.prenom,''), ' ', COALESCE(vu.nom,''))) AS responsable_nom,
            NULL AS user_nom
       FROM stock_transfer_requests r
       LEFT JOIN products p ON r.item_type = 'PRODUCT' AND p.id = r.item_id
       LEFT JOIN bar_products bp ON r.item_type = 'BAR_PRODUCT' AND bp.id = r.item_id
       LEFT JOIN bar_stock bs ON bs.product_id = bp.id
       LEFT JOIN restaurant_ingredients ri ON r.item_type = 'INGREDIENT' AND ri.id = r.item_id
       JOIN stock_locations src ON src.id = r.source_location_id
       JOIN stock_locations dst ON dst.id = r.destination_location_id
       LEFT JOIN users ru ON ru.id_admin = r.requested_by
       LEFT JOIN users vu ON vu.id_admin = r.reviewed_by
      UNION ALL
     SELECT -CAST(t.id AS SIGNED) AS id, 'PRODUCT' AS item_type, t.product_id AS item_id,
            t.source_location_id, t.destination_location_id, t.quantite, t.motif,
            t.commentaire, 'APPROUVE' AS statut, NULL AS requested_by, NULL AS reviewed_by,
            NULL AS reviewed_at, NULL AS review_comment, t.created_at,
            p.nom AS article_nom, p.unite, src.nom AS source_nom, dst.nom AS destination_nom,
            NULL AS demandeur_nom, NULL AS responsable_nom,
            TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) AS user_nom
       FROM stock_transfers t
       JOIN products p ON p.id = t.product_id
       JOIN stock_locations src ON src.id = t.source_location_id
       JOIN stock_locations dst ON dst.id = t.destination_location_id
       LEFT JOIN users u ON u.id_admin = t.user_id
      ORDER BY created_at DESC${safeLimit === null ? '' : ' LIMIT ?'}`,
    safeLimit === null ? [] : [safeLimit]
  );
  return rows;
}

function withBarStockContext(locationId, callback) {
  return runWithBusinessModule(locationId === CENTRAL_DEPOTS.VIP ? 'vip' : 'bar', callback);
}

async function validateVipStockTransfer(conn, itemType, itemId, sourceId, destinationId) {
  const touchesVipDepot = sourceId === CENTRAL_DEPOTS.VIP || destinationId === CENTRAL_DEPOTS.VIP;
  if (!touchesVipDepot) return;
  if (getBusinessModule() !== 'vip' || itemType !== 'BAR_PRODUCT'
    || (sourceId === CENTRAL_DEPOTS.VIP && ![3, CENTRAL_DEPOTS.BAR].includes(destinationId))
    || (destinationId === CENTRAL_DEPOTS.VIP && ![3, CENTRAL_DEPOTS.BAR].includes(sourceId))) {
    throw ApiError.badRequest('Le dépôt VIP ne peut transférer que des articles Bar vers ou depuis le Bar.');
  }
  const [[product]] = await conn.query('SELECT id FROM bar_products WHERE id = ? FOR UPDATE', [itemId]);
  if (!product) throw ApiError.notFound('Article Bar introuvable');
}

async function createStockTransferRequest(payload = {}, userId = null) {
  const itemType = String(payload.item_type || '').toUpperCase();
  const itemId = Number(payload.item_id);
  const quantity = Number(payload.quantite);
  if (!['PRODUCT', 'BAR_PRODUCT', 'INGREDIENT'].includes(itemType) || !Number.isInteger(itemId) || itemId <= 0) throw ApiError.badRequest('Article invalide');
  if (!Number.isFinite(quantity) || quantity <= 0) throw ApiError.badRequest('La quantité doit être strictement positive');
  const requestedSource = Number(payload.depot_location_id);
  const validSources = itemType === 'BAR_PRODUCT' ? [3, 6, CENTRAL_DEPOTS.VIP]
    : itemType === 'INGREDIENT' ? [2, 7, 8, 9, 11] : [...STOCK_TRANSFER_LOCATION_IDS];
  if (!validSources.includes(requestedSource)) throw ApiError.badRequest('Cet article ne peut pas être transféré depuis ce dépôt');
  const sourceId = requestedSource;
  const defaultDestination = ({ 2: 7, 3: 6, 6: 3, 7: 2, 8: 7, 9: 7, 10: 6, 11: 3, 12: 7, 13: 3 })[sourceId];
  const destinationId = Number(payload.destination_location_id || defaultDestination);
  const allowsVipDepot = itemType === 'BAR_PRODUCT' && getBusinessModule() === 'vip';
  const validTransferLocation = (locationId) => STOCK_TRANSFER_LOCATION_IDS.has(locationId)
    || (allowsVipDepot && locationId === CENTRAL_DEPOTS.VIP);
  if (!validTransferLocation(sourceId) || !validTransferLocation(destinationId) || sourceId === destinationId) {
    throw ApiError.badRequest('Choisissez deux emplacements différents parmi les services et dépôts disponibles');
  }
  const usesBarUnits = itemType === 'BAR_PRODUCT' || [3, 5, 6, 10, 11, CENTRAL_DEPOTS.VIP].includes(sourceId)
    || [3, 5, 6, 10, 11, CENTRAL_DEPOTS.VIP].includes(destinationId);
  if ((usesBarUnits || sourceId === HOTEL_LOCATION_ID || destinationId === HOTEL_LOCATION_ID) && !Number.isInteger(quantity)) {
    throw ApiError.badRequest('Les quantités du dépôt central Bar doivent être des nombres entiers');
  }
  return withTransaction(async (conn) => {
    await validateVipStockTransfer(conn, itemType, itemId, sourceId, destinationId);
    let available = 0;
    if (itemType === 'BAR_PRODUCT') {
      const [[row]] = await withBarStockContext(sourceId, () =>
        sourceId === CENTRAL_DEPOTS.BAR
          ? conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [itemId])
          : conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [itemId])
      );
      available = Number(row?.quantite || 0);
    } else if (itemType === 'INGREDIENT') {
      const [[row]] = await conn.query('SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE', [itemId, sourceId]);
      available = Number(row?.quantite || 0);
    } else {
      const [[row]] = await conn.query(
        `SELECT s.quantite, s.location_id, p.type_produit
           FROM stocks s JOIN products p ON p.id = s.product_id
          WHERE s.product_id = ? AND s.location_id = ? FOR UPDATE`,
        [itemId, sourceId]
      );
      if (row?.type_produit === 'PRODUIT_FINI' && ([6, 7].includes(destinationId) || (sourceId !== 12 && destinationId !== 12))) {
        throw ApiError.badRequest('Un plat fini doit rester en Production ou être transféré directement vers un service.');
      }
      available = Number(row?.quantite || 0);
    }
    if (available < quantity) throw ApiError.badRequest(`Stock insuffisant au dépôt de départ : ${available} disponible(s).`);
    const [result] = await conn.query(
      `INSERT INTO stock_transfer_requests
        (item_type, item_id, source_location_id, destination_location_id, quantite, motif, commentaire, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemType, itemId, sourceId, destinationId, quantity,
        payload.motif ? String(payload.motif).trim().slice(0, 255) : null,
        payload.commentaire ? String(payload.commentaire).trim().slice(0, 500) : null, userId]
    );
    return { id: result.insertId, statut: 'EN_ATTENTE', item_type: itemType, item_id: itemId, quantite: quantity,
      source_location_id: sourceId, destination_location_id: destinationId };
  });
}

async function findOrCreateTransferIngredient(conn, item) {
  const [[row]] = await conn.query(
    `SELECT id FROM restaurant_ingredients WHERE LOWER(TRIM(nom)) = LOWER(TRIM(?)) AND unite = ? AND actif = 1 ORDER BY id LIMIT 1 FOR UPDATE`,
    [item.nom, item.unite || 'unités']
  );
  if (row) return Number(row.id);
  const [created] = await conn.query(
    `INSERT INTO restaurant_ingredients (nom, unite, prix_achat, actif, description) VALUES (?, ?, ?, 1, ?)`,
    [item.nom, item.unite || 'unités', item.prix_achat || 0, item.description || null]
  );
  return Number(created.insertId);
}

async function findOrCreateTransferBarProduct(conn, item) {
  const [[row]] = await conn.query(
    `SELECT bp.id FROM bar_products bp LEFT JOIN bar_stock bs ON bs.product_id = bp.id
      WHERE LOWER(TRIM(bp.nom)) = LOWER(TRIM(?)) AND COALESCE(bs.unite, 'unités') = ? ORDER BY bp.id LIMIT 1 FOR UPDATE`,
    [item.nom, item.unite || 'unités']
  );
  if (row) {
    await conn.query('UPDATE bar_products SET archived_at = NULL WHERE id = ?', [row.id]);
    return Number(row.id);
  }
  const [created] = await conn.query(
    `INSERT INTO bar_products (nom, ingredients, prix, prix_achat, categorie, alcool, type_produit, source_module, description)
     VALUES (?, '', ?, ?, ?, 0, 'PRODUIT_FINI', 'BAR', ?)`,
    [item.nom, item.prix_vente || 0, item.prix_achat || 0, item.categorie || 'Stock transféré', item.description || null]
  );
  return Number(created.insertId);
}

async function findOrCreateTransferProduct(conn, item) {
  const [[row]] = await conn.query(
    `SELECT id FROM products WHERE LOWER(TRIM(nom)) = LOWER(TRIM(?)) AND COALESCE(unite, '') = COALESCE(?, '') AND actif = 1 ORDER BY id LIMIT 1 FOR UPDATE`,
    [item.nom, item.unite || null]
  );
  if (row) return Number(row.id);
  const code = `TRF-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const [created] = await conn.query(
    `INSERT INTO products (category_id, code, nom, unite, prix_achat, prix_vente, actif, type_produit, source_module, description)
     VALUES (NULL, ?, ?, ?, ?, ?, 1, 'CONSOMMABLE', 'STOCK', ?)`,
    [code, item.nom, item.unite || 'unités', item.prix_achat || 0, item.prix_vente || 0, item.description || null]
  );
  return Number(created.insertId);
}

async function findOrCreateTransferRestaurantProduct(conn, item) {
  const [[existing]] = await conn.query(
    `SELECT id FROM products
      WHERE LOWER(TRIM(nom)) = LOWER(TRIM(?))
        AND COALESCE(unite, '') = COALESCE(?, '')
        AND source_module = 'RESTAURANT'
        AND type_produit = 'PRODUIT_FINI'
        AND actif = 1
      ORDER BY id LIMIT 1 FOR UPDATE`,
    [item.nom, item.unite || null]
  );
  if (existing) return Number(existing.id);

  const [[category]] = item.categorie
    ? await conn.query(
      'SELECT id FROM categories WHERE LOWER(TRIM(nom)) = LOWER(TRIM(?)) ORDER BY id LIMIT 1',
      [item.categorie]
    )
    : [[null]];
  const code = `TRF-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const [created] = await conn.query(
    `INSERT INTO products
      (category_id, code, nom, unite, prix_achat, prix_vente, actif, type_produit, source_module, description)
     VALUES (?, ?, ?, ?, ?, ?, 1, 'PRODUIT_FINI', 'RESTAURANT', ?)`,
    [category?.id || null, code, item.nom, item.unite || 'unités', item.prix_achat || 0, item.prix_vente || 0, item.description || null]
  );
  return Number(created.insertId);
}

async function updateStockTransferRequest(requestId, payload = {}) {
  const id = Number(requestId);
  const quantity = Number(payload.quantite);
  const destinationId = Number(payload.destination_location_id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('Demande de transfert invalide');
  if (!Number.isFinite(quantity) || quantity <= 0) throw ApiError.badRequest('La quantité doit être strictement positive');
  if (!STOCK_TRANSFER_LOCATION_IDS.has(destinationId)
    && !(destinationId === CENTRAL_DEPOTS.VIP && getBusinessModule() === 'vip')) {
    throw ApiError.badRequest('Destination de transfert invalide');
  }
  return withTransaction(async (conn) => {
    const [[request]] = await conn.query('SELECT * FROM stock_transfer_requests WHERE id = ? FOR UPDATE', [id]);
    if (!request) throw ApiError.notFound('Demande de transfert introuvable');
    if (request.statut !== 'EN_ATTENTE') throw ApiError.conflict('Seules les demandes en attente peuvent être modifiées');
    const itemType = String(payload.item_type || request.item_type).toUpperCase();
    const itemId = Number(payload.item_id || request.item_id);
    const sourceId = Number(payload.source_location_id || request.source_location_id);
    if (!['PRODUCT', 'BAR_PRODUCT', 'INGREDIENT'].includes(itemType) || !Number.isInteger(itemId) || itemId <= 0) {
      throw ApiError.badRequest('Article de transfert invalide');
    }
    if (!STOCK_TRANSFER_LOCATION_IDS.has(sourceId)
      && !(sourceId === CENTRAL_DEPOTS.VIP && itemType === 'BAR_PRODUCT' && getBusinessModule() === 'vip')) {
      throw ApiError.badRequest('Cet article ne peut pas être transféré depuis ce dépôt');
    }
    const validSource = itemType === 'BAR_PRODUCT' ? [3, 6, CENTRAL_DEPOTS.VIP].includes(sourceId)
      : itemType === 'INGREDIENT' ? [2, 7, 8, 9, 11].includes(sourceId) : STOCK_TRANSFER_LOCATION_IDS.has(sourceId);
    if (!validSource) throw ApiError.badRequest('Cet article ne peut pas être transféré depuis ce dépôt');
    if ((!STOCK_TRANSFER_LOCATION_IDS.has(destinationId)
      && !(destinationId === CENTRAL_DEPOTS.VIP && itemType === 'BAR_PRODUCT' && getBusinessModule() === 'vip'))
      || sourceId === destinationId) {
      throw ApiError.badRequest('La destination doit être différente du dépôt de départ.');
    }
    if ((itemType === 'BAR_PRODUCT' || [3, 5, 6, 10, 11, CENTRAL_DEPOTS.VIP].includes(sourceId)
      || [3, 5, 6, 10, 11, CENTRAL_DEPOTS.VIP].includes(destinationId)) && !Number.isInteger(quantity)) {
      throw ApiError.badRequest('La quantité doit être un nombre entier pour le Bar et l’Hôtel');
    }
    await validateVipStockTransfer(conn, itemType, itemId, sourceId, destinationId);
    let available = 0;
    if (itemType === 'BAR_PRODUCT') {
      const [[stock]] = await withBarStockContext(sourceId, () =>
        sourceId === CENTRAL_DEPOTS.BAR
          ? conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [itemId])
          : conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [itemId])
      );
      available = Number(stock?.quantite || 0);
    } else if (itemType === 'INGREDIENT') {
      const [[stock]] = await conn.query('SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE', [itemId, sourceId]);
      available = Number(stock?.quantite || 0);
    } else {
      const [[stock]] = await conn.query(
        `SELECT s.quantite, p.type_produit
           FROM stocks s JOIN products p ON p.id = s.product_id
          WHERE s.product_id = ? AND s.location_id = ? FOR UPDATE`,
        [itemId, sourceId]
      );
      if (stock?.type_produit === 'PRODUIT_FINI' && ([6, 7].includes(destinationId) || (sourceId !== 12 && destinationId !== 12))) {
        throw ApiError.badRequest('Un plat fini doit rester en Production ou être transféré directement vers un service.');
      }
      available = Number(stock?.quantite || 0);
    }
    if (quantity > available) throw ApiError.badRequest(`Quantité supérieure au stock disponible (${available}).`);
    const motif = payload.motif == null ? request.motif : String(payload.motif).trim().slice(0, 255) || null;
    await conn.query('UPDATE stock_transfer_requests SET item_type = ?, item_id = ?, source_location_id = ?, quantite = ?, destination_location_id = ?, motif = ? WHERE id = ?', [itemType, itemId, sourceId, quantity, destinationId, motif, id]);
    return { id, item_type: itemType, item_id: itemId, source_location_id: sourceId, quantite: quantity, destination_location_id: destinationId, motif };
  });
}

async function reviewStockTransferRequest(requestId, approve, reviewerId, comment = null) {
  return withTransaction(async (conn) => {
    const [[request]] = await conn.query('SELECT * FROM stock_transfer_requests WHERE id = ? FOR UPDATE', [requestId]);
    if (!request) throw ApiError.notFound('Demande de transfert introuvable');
    if (request.statut !== 'EN_ATTENTE') throw ApiError.conflict('Cette demande a déjà été traitée');
    if (approve) {
      const qty = Number(request.quantite);
      const opts = { type: 'SORTIE', quantite: qty, sourceModule: 'TRANSFERT_APPROUVE', referenceId: request.id,
        motif: request.motif || 'Sortie du dépôt central après validation', commentaire: request.commentaire, userId: reviewerId, allowNegative: false, conn };
      const destinationOpts = { ...opts, type: 'ENTREE', sourceModule: 'TRANSFERT_APPROUVE', motif: 'Réception au dépôt de service' };
      const sourceId = Number(request.source_location_id);
      const destinationId = Number(request.destination_location_id);
      await validateVipStockTransfer(conn, request.item_type, Number(request.item_id), sourceId, destinationId);
      // Frigo Rooftop (11) is a sellable product depot, not a restaurant kitchen.
      const kitchenLocations = [2, 7, 8, 9];
      const destinationIsKitchen = kitchenLocations.includes(destinationId);
      const destinationIsBar = [3, 6].includes(destinationId);
      const destinationIsRestaurantMenu = destinationId === 2;
      let sourceItem;
      if (request.item_type === 'BAR_PRODUCT') {
        const [[row]] = await withBarStockContext(sourceId, () =>
          conn.query(`SELECT bp.id, bp.nom, bp.prix_achat, bp.prix AS prix_vente, bp.categorie, bp.description, COALESCE(bs.unite, 'unités') AS unite FROM bar_products bp LEFT JOIN bar_stock bs ON bs.product_id = bp.id WHERE bp.id = ? FOR UPDATE`, [request.item_id])
        );
        if (!row) throw ApiError.notFound('Article Bar introuvable');
        sourceItem = row;
        if (sourceId === 6) {
          await runWithBusinessModule('bar', async () => {
            const [[balance]] = await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [request.item_id]);
            const current = Number(balance?.quantite || 0);
            if (current < qty) throw ApiError.conflict(`Stock central insuffisant au moment de valider (${current} disponible).`);
            await conn.query('UPDATE bar_central_stock SET quantite = quantite - ? WHERE product_id = ?', [qty, request.item_id]);
            await conn.query(`INSERT INTO bar_stock_movements (product_id, location_id, type_mouvement, quantite, source_module, reference_id, created_at, stock_after, motif, user_id) VALUES (?, 6, 'SORTIE', ?, 'TRANSFERT_APPROUVE', ?, NOW(), ?, ?, ?)`, [request.item_id, qty, request.id, current - qty, opts.motif, reviewerId]);
          });
        } else {
          await withBarStockContext(sourceId, () =>
            recordBarMovement({ productId: request.item_id, locationId: sourceId, ...opts })
          );
        }
      } else if (request.item_type === 'INGREDIENT') {
        const [[row]] = await conn.query('SELECT id, nom, unite, prix_achat, description FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE', [request.item_id]);
        if (!row) throw ApiError.notFound('Ingrédient introuvable');
        sourceItem = row;
        await recordIngredientMovement({ ingredientId: request.item_id, locationId: sourceId, ...opts });
      } else {
        const [[row]] = await conn.query(`SELECT p.id, p.nom, p.unite, p.prix_achat, p.prix_vente, p.type_produit, p.source_module, p.description, c.nom AS categorie FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ? FOR UPDATE`, [request.item_id]);
        if (!row) throw ApiError.notFound('Article introuvable');
        sourceItem = row;
        await recordMovement({ productId: request.item_id, locationId: sourceId, ...opts });
      }
      if (request.item_type === 'BAR_PRODUCT' && destinationId === CENTRAL_DEPOTS.VIP) {
        await runWithBusinessModule('vip', async () => {
          await conn.query('UPDATE bar_products SET archived_at = NULL WHERE id = ?', [request.item_id]);
          await recordBarMovement({
            productId: Number(request.item_id), locationId: CENTRAL_DEPOTS.VIP,
            ...destinationOpts,
          });
        });
      } else if (destinationIsRestaurantMenu && request.item_type !== 'INGREDIENT') {
        const productId = request.item_type === 'PRODUCT'
          && sourceItem.type_produit === 'PRODUIT_FINI'
          && sourceItem.source_module === 'RESTAURANT'
          ? Number(request.item_id)
          : await findOrCreateTransferRestaurantProduct(conn, sourceItem);
        await conn.query('INSERT IGNORE INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, 0)', [productId, destinationId]);
        await recordMovement({ productId, locationId: destinationId, ...destinationOpts });
      } else if (request.item_type === 'PRODUCT' && !destinationIsBar
        && (!destinationIsKitchen || (sourceId !== 12 && sourceItem.type_produit === 'PRODUIT_FINI'))) {
        await conn.query('INSERT IGNORE INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, 0)', [request.item_id, destinationId]);
        await recordMovement({ productId: request.item_id, locationId: destinationId, ...destinationOpts });
      } else if (destinationIsBar) {
        await runWithBusinessModule('bar', async () => {
          const barProductId = request.item_type === 'BAR_PRODUCT' ? Number(request.item_id) : await findOrCreateTransferBarProduct(conn, sourceItem);
          await conn.query('UPDATE bar_products SET archived_at = NULL WHERE id = ?', [barProductId]);
          await conn.query('INSERT IGNORE INTO bar_stock (product_id, quantite, seuil_minimum, stock_initial, stock_initial_date, unite) VALUES (?, 0, 5, 0, CURDATE(), ?)', [barProductId, sourceItem.unite || 'unités']);
          if (destinationId === 3) await recordBarMovement({ productId: barProductId, locationId: 3, ...destinationOpts });
          else {
            await conn.query('INSERT IGNORE INTO bar_central_stock (product_id, quantite) VALUES (?, 0)', [barProductId]);
            const [[balance]] = await conn.query('SELECT quantite FROM bar_central_stock WHERE product_id = ? FOR UPDATE', [barProductId]);
            const next = Number(balance?.quantite || 0) + qty;
            await conn.query('UPDATE bar_central_stock SET quantite = ? WHERE product_id = ?', [next, barProductId]);
            await conn.query(`INSERT INTO bar_stock_movements (product_id, location_id, type_mouvement, quantite, source_module, reference_id, created_at, stock_after, motif, user_id) VALUES (?, 6, 'ENTREE', ?, 'TRANSFERT_APPROUVE', ?, NOW(), ?, ?, ?)`, [barProductId, qty, request.id, next, destinationOpts.motif, reviewerId]);
          }
        });
      } else if (destinationIsKitchen) {
        const ingredientId = request.item_type === 'INGREDIENT' ? Number(request.item_id) : await findOrCreateTransferIngredient(conn, sourceItem);
        await conn.query('INSERT IGNORE INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite, seuil_minimum, stock_initial, stock_initial_date) VALUES (?, ?, 0, 0, 0, CURDATE())', [ingredientId, destinationId]);
        await recordIngredientMovement({ ingredientId, locationId: destinationId, ...destinationOpts });
      } else {
        const productId = await findOrCreateTransferProduct(conn, sourceItem);
        await conn.query('INSERT IGNORE INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, 0)', [productId, destinationId]);
        await recordMovement({ productId, locationId: destinationId, ...destinationOpts });
      }
    }
    const status = approve ? 'APPROUVE' : 'REFUSE';
    await conn.query(`UPDATE stock_transfer_requests SET statut = ?, reviewed_by = ?, reviewed_at = NOW(), review_comment = ? WHERE id = ?`,
      [status, reviewerId, comment ? String(comment).trim().slice(0, 500) : null, requestId]);
    return { id: Number(requestId), statut: status };
  });
}

async function deleteStockTransferRequest(requestId) {
  const id = Number(requestId);
  if (!Number.isInteger(id) || id === 0) throw ApiError.badRequest('Demande de transfert invalide');
  return withTransaction(async (conn) => {
    if (id < 0) {
      const [result] = await conn.query('DELETE FROM stock_transfers WHERE id = ?', [Math.abs(id)]);
      if (!result.affectedRows) throw ApiError.notFound('Suivi de transfert introuvable');
      return { id, deleted: true };
    }
    const [[request]] = await conn.query('SELECT id, statut FROM stock_transfer_requests WHERE id = ? FOR UPDATE', [id]);
    if (!request) throw ApiError.notFound('Demande de transfert introuvable');
    await conn.query('DELETE FROM stock_transfer_requests WHERE id = ?', [id]);
    return { id, deleted: true };
  });
}

const STOCK_TRANSFER_LOCATION_IDS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

async function listStockTransfers({ limit = 100, offset = 0 } = {}) {
  const safeLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 100));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
      const [rows] = await pool.query(
    `SELECT t.id, t.product_id, p.nom AS article_nom, p.unite,
            t.source_location_id, src.nom AS source_nom,
            t.destination_location_id, dst.nom AS destination_nom,
            t.quantite, t.motif, t.commentaire, t.user_id, t.created_at,
            TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))) AS user_nom
       FROM stock_transfers t
       JOIN products p ON p.id = t.product_id
       JOIN stock_locations src ON src.id = t.source_location_id
       JOIN stock_locations dst ON dst.id = t.destination_location_id
       LEFT JOIN users u ON u.id_admin = t.user_id
      ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    [safeLimit, safeOffset]
  );
  return rows;
}

async function createStockTransfer(payload = {}, userId = null) {
  const productId = Number(payload.product_id);
  const sourceLocationId = Number(payload.source_location_id);
  const destinationLocationId = Number(payload.destination_location_id);
  const quantity = Number(payload.quantite);
  if (!Number.isInteger(productId) || productId <= 0) throw ApiError.badRequest('Article invalide');
  if (!STOCK_TRANSFER_LOCATION_IDS.has(sourceLocationId) || !STOCK_TRANSFER_LOCATION_IDS.has(destinationLocationId)) {
    throw ApiError.badRequest('Emplacement de transfert invalide');
  }
  if (sourceLocationId === destinationLocationId) throw ApiError.badRequest('Les emplacements source et destination doivent être différents');
  if (!Number.isFinite(quantity) || quantity <= 0) throw ApiError.badRequest('La quantité doit être strictement positive');
  if (destinationLocationId === HOTEL_LOCATION_ID && !Number.isInteger(quantity)) {
    throw ApiError.badRequest('Les quantités du stock hôtel doivent être des nombres entiers');
  }
  const motif = payload.motif ? String(payload.motif).trim().slice(0, 255) : null;
  const commentaire = payload.commentaire ? String(payload.commentaire).trim().slice(0, 500) : null;

  return withTransaction(async (conn) => {
    const [[product]] = await conn.query('SELECT id, nom FROM products WHERE id = ? AND actif = 1 FOR UPDATE', [productId]);
    if (!product) throw ApiError.notFound('Article introuvable ou inactif');

    const [balances] = await conn.query(
      'SELECT location_id, quantite FROM stocks WHERE product_id = ? AND location_id IN (?, ?) ORDER BY location_id FOR UPDATE',
      [productId, sourceLocationId, destinationLocationId]
    );
    const sourceBalance = Number(balances.find((row) => Number(row.location_id) === sourceLocationId)?.quantite || 0);
    if (sourceBalance < quantity) {
      throw ApiError.badRequest(`Stock insuffisant : ${sourceBalance} disponible, ${quantity} demandé`);
    }
    if (!balances.some((row) => Number(row.location_id) === destinationLocationId)) {
      await conn.query(
        'INSERT INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, 0)',
        [productId, destinationLocationId]
      );
    }
    const [[source]] = await conn.query('SELECT nom FROM stock_locations WHERE id = ?', [sourceLocationId]);
    const [[destination]] = await conn.query('SELECT nom FROM stock_locations WHERE id = ?', [destinationLocationId]);
    const [transferResult] = await conn.query(
      `INSERT INTO stock_transfers
         (product_id, source_location_id, destination_location_id, quantite, motif, commentaire, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [productId, sourceLocationId, destinationLocationId, quantity, motif, commentaire, userId]
    );
    const transferId = transferResult.insertId;
    const outgoing = await recordMovement({
      productId, locationId: sourceLocationId, type: 'SORTIE', quantite: quantity,
      sourceModule: 'TRANSFERT', referenceId: transferId, motif: motif || `Transfert vers ${destination.nom}`,
      commentaire, userId, allowNegative: false, conn,
    });
    const incoming = await recordMovement({
      productId, locationId: destinationLocationId, type: 'ENTREE', quantite: quantity,
      sourceModule: 'TRANSFERT', referenceId: transferId, motif: motif || `Transfert depuis ${source.nom}`,
      commentaire, userId, allowNegative: false, conn,
    });
    await conn.query(
      'UPDATE stock_transfers SET sortie_movement_id = ?, entree_movement_id = ? WHERE id = ?',
      [outgoing.id, incoming.id, transferId]
    );
    return {
      id: transferId, product_id: productId, article_nom: product.nom,
      source_location_id: sourceLocationId, source_nom: source.nom,
      destination_location_id: destinationLocationId, destination_nom: destination.nom,
      quantite: quantity, motif, commentaire, user_id: userId,
      sortie_movement_id: outgoing.id, entree_movement_id: incoming.id,
    };
  });
}

// Portion-based stock consumption: deduct a portion from total stock
async function consumePortion({ productId, locationId, portionSize, portionUnit, referenceId = null, sourceModule = 'RESTAURANT' }) {
  return withTransaction(async (conn) => {
    // Get current stock
    const [stockRows] = await conn.query(
      'SELECT * FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE',
      [productId, locationId]
    );

    if (!stockRows[0]) {
      throw new Error('Stock introuvable pour ce produit à cet emplacement');
    }

    const currentQuantity = Number(stockRows[0].quantite);
    const portionToConsume = Number(portionSize);

    if (portionToConsume > currentQuantity) {
      throw new Error(`Stock insuffisant: ${currentQuantity} disponible, ${portionToConsume} demandé`);
    }

    // Update stock quantity
    const newQuantity = currentQuantity - portionToConsume;
    await conn.query(
      'UPDATE stocks SET quantite = ? WHERE id = ?',
      [newQuantity, stockRows[0].id]
    );

    // Record the movement
    const [mv] = await conn.query(
      `INSERT INTO stock_movements (product_id, location_id, type_mouvement, quantite, source_module, reference_id, created_at)
       VALUES (?, ?, 'SORTIE', ?, ?, ?, NOW())`,
      [productId, locationId, portionToConsume, sourceModule, referenceId]
    );

    const [movement] = await conn.query('SELECT * FROM stock_movements WHERE id = ?', [mv.insertId]);
    return {
      ...movement[0],
      previous_quantity: currentQuantity,
      new_quantity: newQuantity,
      portion_consumed: portionToConsume,
      portion_unit: portionUnit
    };
  });
}

module.exports = {
  Categories, Subcategories, ProductTypes, Units, Products, StockLocations, Stocks, StockMovements,
  Suppliers, Purchases, PurchaseItems, deleteSupplier,
  recordMovement, createPurchaseWithItems, lowStock, stockByProduct, stockOverview, stockItemDetails,
  updateStockItem, deleteStockItem, clearDepartmentStocks, getProductsWithStock, consumePortion, getStockQuantity,
  recordBarMovement, recordIngredientMovement, recordItemMovement,
  listCentralDepotItems, receiveCentralStock, listStockTransferRequests, createStockTransferRequest, updateStockTransferRequest, reviewStockTransferRequest, deleteStockTransferRequest,
  updateCentralDepotItem, deleteCentralDepotItem,
  appendBarSaleMovements, removeBarSaleMovements, resolveBarFridgeSales, consumeBarFridgeSales, restoreBarFridgeSales,
  ensureBarStockMovementsSchema, ensureStockMovementsSchema,
  createInventory, getDailyFridgeInventory, listInventories, createArticle, listStockHistory,
  listStockTransfers, createStockTransfer,
};
