const { pool, withTransaction } = require('../config/db');
const { createOrder, ensureBarTransactionsSchema } = require('./barTransaction.model');
const stockModel = require('./stockModel');
const ApiError = require('../utils/ApiError');
const { getFinanceModule } = require('../utils/businessModuleContext');
const restaurantModel = require('./restaurantModel');
const { convertQuantity } = require('../utils/unitConversion');
const {
  ensureBarOrderPaymentSchema,
  listBarOrderPayments,
} = require('./barOrderPayment.model');
const {
  getBarOrderVisibilityFilter,
  getBarOrderHistoryVisibilityFilter,
  canAppendToBarOrder,
  canAppendToBarOrderByUser,
  canModifyBarOrderMetadata,
  canUserStartBarOrder,
  canUserMarkBarOrderReady,
  canUserServeBarOrder,
  canCancelBarOrder,
  canHardDeleteBarOrder,
} = require('../utils/barOrderAccess');
const {
  normalizeDiscountedItem,
  normalizeOrderDiscountPercent,
  calculateDiscountedOrderTotal,
  canManageOrderDiscount,
} = require('../utils/orderItemDiscount');

const isRestaurantItem = (item) => String(item.source_module || '').toUpperCase() === 'RESTAURANT';
const getOrderItemIdentity = (item) => {
  const sourceModule = isRestaurantItem(item) ? 'RESTAURANT' : 'BAR';
  const productId = Number(item.product_id ?? item.source_product_id);
  return productId > 0
    ? `${sourceModule}:${productId}`
    : `${sourceModule}:name:${String(item.nom || '').trim().toLowerCase()}`;
};

async function releaseBarTableIfFree(conn, tableId, excludeOrderId = null) {
  if (!tableId) return;
  const [active] = excludeOrderId
    ? await conn.query(
      `SELECT id FROM bar_orders
       WHERE table_id = ? AND id <> ? AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')
       LIMIT 1`,
      [tableId, excludeOrderId]
    )
    : await conn.query(
      `SELECT id FROM bar_orders
       WHERE table_id = ? AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')
       LIMIT 1`,
      [tableId]
    );
  if (active.length === 0) {
    await conn.query(
      'UPDATE bar_tables SET statut = "LIBRE" WHERE id = ? AND statut IN ("OCCUPEE", "EN_COURS")',
      [tableId]
    );
  }
}

async function validateRestaurantMenuItems(conn, items) {
  const productIds = [...new Set(items.filter(isRestaurantItem).map((item) => Number(item.product_id ?? item.source_product_id ?? item.id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!productIds.length) return;
  const [products] = await conn.query(
    `SELECT p.id
       FROM products p
      WHERE p.id IN (?)
        AND p.actif = 1
        AND p.type_produit = 'PRODUIT_FINI'
        AND (p.source_module = 'RESTAURANT' OR p.source_module IS NULL)`,
    [productIds]
  );
  const validIds = new Set(products.map((product) => Number(product.id)));
  const missingIds = productIds.filter((id) => !validIds.has(id));
  if (missingIds.length) throw ApiError.badRequest(`Plat Restaurant indisponible : ${missingIds.join(', ')}.`);
}

async function syncRestaurantItems(conn, orderId, fromItems, toItems, motif) {
  const restaurantItems = (items) => items.filter(isRestaurantItem).map((item) => ({
    product_id: Number(item.product_id ?? item.source_product_id ?? item.id),
    quantite: Number(item.quantite || 0),
  }));
  const before = restaurantItems(fromItems);
  const after = restaurantItems(toItems);
  if (!before.length && !after.length) return;
  await restaurantModel.syncOrderIngredients(conn, {
    orderId,
    fromItems: before,
    toItems: after,
    motif,
    includeProductionRecipes: true,
    includePlatDuJourRecipes: true,
  });
}

async function syncBarProductionIngredients(conn, orderId, fromItems, toItems, motif) {
  const requirementsFor = async (items) => {
    const needs = new Map();
    for (const item of items || []) {
      if (isRestaurantItem(item)) continue;
      const productId = Number(item.source_product_id ?? item.product_id ?? item.id);
      const quantity = Number(item.quantite || 1);
      if (!Number.isInteger(productId) || productId <= 0 || !(quantity > 0)) continue;
      const [[product]] = await conn.query('SELECT ingredients FROM bar_products WHERE id = ? FOR UPDATE', [productId]);
      if (!product?.ingredients) continue;
      let recipe;
      try { recipe = JSON.parse(product.ingredients); } catch { continue; }
      if (!Array.isArray(recipe)) continue;
      for (const ingredient of recipe) {
        const stockKey = String(ingredient?.stock_key || '');
        const stableMatch = /^PROD-(\d+)-(\d+)$/.exec(stockKey);
        const legacyMatch = /^STK-(\d+)$/.exec(stockKey);
        const ingredientMatch = /^ING-(\d+)-(\d+)$/.exec(stockKey);
        const ingredientQuantity = Number(ingredient?.quantite);
        if ((!stableMatch && !legacyMatch && !ingredientMatch) || !Number.isFinite(ingredientQuantity) || ingredientQuantity <= 0) continue;
        let stock;
        let itemType = 'PRODUCT';
        if (stableMatch && Number(stableMatch[2]) === 12) {
          [[stock]] = await conn.query(
            `SELECT s.product_id, s.location_id, p.nom, p.unite
               FROM stocks s JOIN products p ON p.id = s.product_id
              WHERE s.product_id = ? AND s.location_id = 12 FOR UPDATE`,
            [Number(stableMatch[1])]
          );
          if (!stock) throw ApiError.badRequest('Ingrédient de production introuvable dans le dépôt Production. Actualisez la recette du Bar.');
        } else if (legacyMatch) {
          [[stock]] = await conn.query(
            `SELECT s.product_id, s.location_id, p.nom, p.unite
               FROM stocks s JOIN products p ON p.id = s.product_id
              WHERE s.id = ? AND s.location_id = 12 FOR UPDATE`,
            [Number(legacyMatch[1])]
          );
        } else if (ingredientMatch && Number(ingredientMatch[2]) === 12) {
          itemType = 'INGREDIENT';
          [[stock]] = await conn.query(
            `SELECT s.ingredient_id AS product_id, s.location_id, i.nom, i.unite
               FROM restaurant_ingredient_stocks s
               JOIN restaurant_ingredients i ON i.id = s.ingredient_id
              WHERE s.ingredient_id = ? AND s.location_id = 12 AND i.actif = 1 FOR UPDATE`,
            [Number(ingredientMatch[1])]
          );
          if (!stock) throw ApiError.badRequest('Ingrédient de production introuvable dans le dépôt Production. Actualisez la recette du Bar.');
        }
        if (!stock) continue;
        const requiredQuantity = convertQuantity(
          ingredientQuantity,
          ingredient?.unite || stock.unite,
          stock.unite
        );
        if (requiredQuantity === null) {
          throw ApiError.badRequest(`Unité incompatible pour l'ingrédient ${stock.nom} dans la recette du Bar.`);
        }
        const key = `${itemType}:${stock.product_id}:${stock.location_id}`;
        const need = needs.get(key) || {
          itemType,
          productId: Number(stock.product_id),
          locationId: Number(stock.location_id),
          nom: stock.nom,
          quantity: 0,
        };
        need.quantity += requiredQuantity * quantity;
        needs.set(key, need);
      }
    }
    return needs;
  };

  const before = await requirementsFor(fromItems);
  const after = await requirementsFor(toItems);
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of keys) {
    const previous = before.get(key);
    const next = after.get(key);
    const detail = next || previous;
    const delta = Number((Number(next?.quantity || 0) - Number(previous?.quantity || 0)).toFixed(3));
    if (!delta) continue;
    const movement = {
      locationId: detail.locationId,
      type: delta > 0 ? 'SORTIE' : 'ENTREE',
      quantite: Math.abs(delta),
      sourceModule: 'VENTE_BAR_PRODUCTION',
      referenceId: orderId,
      motif,
      allowNegative: false,
      conn,
    };
    if (detail.itemType === 'INGREDIENT') {
      await stockModel.recordIngredientMovement({ ...movement, ingredientId: detail.productId });
    } else {
      await stockModel.recordMovement({ ...movement, productId: detail.productId });
    }
  }
}

async function findOrCreateClient(name, connection) {
  const clientName = String(name || '').trim();
  if (!clientName) return null;
  const [existing] = await connection.query('SELECT id FROM bar_clients WHERE nom = ? ORDER BY id ASC LIMIT 1', [clientName]);
  if (existing.length) return existing[0].id;
  const [result] = await connection.query("INSERT INTO bar_clients (nom, statut) VALUES (?, 'ACTIF')", [clientName]);
  return result.insertId;
}

let barOrderSchemaPromise;

async function ensureBarOrderTables() {
  if (!barOrderSchemaPromise) {
    barOrderSchemaPromise = applyBarOrderTablesSchema().catch((error) => {
      barOrderSchemaPromise = undefined;
      throw error;
    });
  }
  return barOrderSchemaPromise;
}

async function applyBarOrderTablesSchema() {
  const [barProductColumns] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'unite_consommation'");
  if (!barProductColumns.length) {
    await pool.query('ALTER TABLE bar_products ADD COLUMN unite_consommation VARCHAR(50) NULL AFTER categorie');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bar_orders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      client_name VARCHAR(150) DEFAULT NULL,
      table_id BIGINT UNSIGNED DEFAULT NULL,
      nombre_personnes INT UNSIGNED NOT NULL DEFAULT 1,
      moyen_paiement VARCHAR(30) NOT NULL DEFAULT 'ESPECES',
      observation TEXT DEFAULT NULL,
      statut VARCHAR(30) DEFAULT 'EN_ATTENTE',
      montant_total DECIMAL(10,2) DEFAULT 0.00,
      created_by BIGINT UNSIGNED DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_bar_orders_table_id (table_id),
      KEY idx_bar_orders_created_by (created_by)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bar_order_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      nom VARCHAR(150) DEFAULT NULL,
      quantite INT DEFAULT 1,
      prix DECIMAL(10,2) DEFAULT 0.00,
      source_module VARCHAR(20) NOT NULL DEFAULT 'BAR',
      source_product_id BIGINT UNSIGNED DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_bar_order_items_order_id (order_id),
      CONSTRAINT fk_bar_order_items_order FOREIGN KEY (order_id) REFERENCES bar_orders(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [itemColumns] = await pool.query('SHOW COLUMNS FROM bar_order_items');
  const existingItemColumns = new Set(itemColumns.map((column) => column.Field));
  if (!existingItemColumns.has('source_module')) {
    await pool.query("ALTER TABLE bar_order_items ADD COLUMN source_module VARCHAR(20) NOT NULL DEFAULT 'BAR' AFTER prix");
  }
  if (!existingItemColumns.has('source_product_id')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN source_product_id BIGINT UNSIGNED DEFAULT NULL AFTER source_module');
  }
  if (!existingItemColumns.has('fridge_stock_location_id')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN fridge_stock_location_id BIGINT UNSIGNED DEFAULT NULL AFTER source_product_id');
  }
  if (!existingItemColumns.has('fridge_stock_product_id')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN fridge_stock_product_id BIGINT UNSIGNED DEFAULT NULL AFTER fridge_stock_location_id');
  }
  if (!existingItemColumns.has('consommation')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN consommation TEXT NULL AFTER source_product_id');
  }
  if (!existingItemColumns.has('is_addition')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN is_addition TINYINT(1) NOT NULL DEFAULT 0 AFTER source_product_id');
  }
  if (!existingItemColumns.has('requires_preparation')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN requires_preparation TINYINT(1) NOT NULL DEFAULT 0 AFTER is_addition');
  }
  if (!existingItemColumns.has('statut_traitement')) {
    await pool.query("ALTER TABLE bar_order_items ADD COLUMN statut_traitement VARCHAR(20) NOT NULL DEFAULT 'EN_ATTENTE' AFTER requires_preparation");
  }
  for (const [name, definition] of [['ready_at', 'DATETIME NULL'], ['ready_by', 'BIGINT UNSIGNED NULL'], ['served_at', 'DATETIME NULL'], ['served_by', 'BIGINT UNSIGNED NULL']]) {
    if (!existingItemColumns.has(name)) await pool.query(`ALTER TABLE bar_order_items ADD COLUMN ${name} ${definition}`);
  }
  if (!existingItemColumns.has('prix_catalogue')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN prix_catalogue DECIMAL(10,2) NULL AFTER prix');
    await pool.query('UPDATE bar_order_items SET prix_catalogue = prix WHERE prix_catalogue IS NULL');
  }
  if (!existingItemColumns.has('remise_pourcentage')) {
    await pool.query('ALTER TABLE bar_order_items ADD COLUMN remise_pourcentage DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER prix_catalogue');
  }

  const [columns] = await pool.query('SHOW COLUMNS FROM bar_orders');
  const existing = new Set(columns.map((column) => column.Field));
  if (!existing.has('remise_globale_pourcentage')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN remise_globale_pourcentage DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER montant_total');
  }
  if (!existing.has('nombre_personnes')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN nombre_personnes INT UNSIGNED NOT NULL DEFAULT 1 AFTER table_id');
  }
  if (!existing.has('moyen_paiement')) {
    await pool.query("ALTER TABLE bar_orders ADD COLUMN moyen_paiement VARCHAR(30) NOT NULL DEFAULT 'ESPECES' AFTER nombre_personnes");
  }
  if (!existing.has('observation')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN observation TEXT DEFAULT NULL AFTER moyen_paiement');
  }
  if (!existing.has('created_by')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN created_by BIGINT UNSIGNED DEFAULT NULL AFTER montant_total');
    await pool.query('ALTER TABLE bar_orders ADD KEY idx_bar_orders_created_by (created_by)');
  }
  if (!existing.has('cloture_at')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN cloture_at DATETIME DEFAULT NULL AFTER created_at');
    await pool.query('ALTER TABLE bar_orders ADD KEY idx_bar_orders_cloture_at (cloture_at)');
  }
  if (!existing.has('hotel_reservation_id')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN hotel_reservation_id BIGINT UNSIGNED NULL AFTER observation');
  }
  if (!existing.has('room_id')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN room_id BIGINT UNSIGNED NULL AFTER hotel_reservation_id');
  }
  if (!existing.has('room_guest_name')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN room_guest_name VARCHAR(255) NULL AFTER room_id');
  }
  if (!existing.has('room_account_paid')) {
    await pool.query('ALTER TABLE bar_orders ADD COLUMN room_account_paid BOOLEAN NOT NULL DEFAULT FALSE AFTER room_guest_name');
  }
  for (const [name, definition] of [['started_at', 'DATETIME NULL'], ['started_by', 'BIGINT UNSIGNED NULL'], ['paid_at', 'DATETIME NULL'], ['paid_by', 'BIGINT UNSIGNED NULL']]) {
    if (!existing.has(name)) await pool.query(`ALTER TABLE bar_orders ADD COLUMN ${name} ${definition}`);
  }
  const [indexes] = await pool.query('SHOW INDEX FROM bar_orders WHERE Key_name = ?', ['idx_bar_orders_hotel_room']);
  if (!indexes.length) {
    await pool.query('ALTER TABLE bar_orders ADD INDEX idx_bar_orders_hotel_room (hotel_reservation_id, room_id, room_account_paid)');
  }
}

async function listBarOrders({ createdBy, user } = {}) {
  await ensureBarOrderTables();
  await ensureBarHistoryExclusions();
  const hasCreatorFilter = createdBy !== undefined && createdBy !== null;
  const visibility = user ? getBarOrderVisibilityFilter(user) : { sql: '1 = 1', values: [] };
  const whereValues = [...visibility.values];
  if (hasCreatorFilter) whereValues.push(createdBy);
  const creatorPredicate = hasCreatorFilter ? ' AND bo.created_by = ?' : '';
  const [orders] = await pool.query(
    `SELECT bo.*, room.numero AS room_numero,
            u.nom AS creator_nom, u.prenom AS creator_prenom, u.role AS creator_role,
            su.nom AS started_by_nom, su.prenom AS started_by_prenom,
            pu.nom AS paid_by_nom, pu.prenom AS paid_by_prenom
       FROM bar_orders bo
       LEFT JOIN rooms room ON room.id = bo.room_id
       LEFT JOIN users u ON u.id_admin = bo.created_by
       LEFT JOIN users su ON su.id_admin = bo.started_by
       LEFT JOIN users pu ON pu.id_admin = bo.paid_by
      LEFT JOIN bar_history_exclusions hidden
        ON hidden.entry_type = 'cash_order' AND hidden.entry_key = CAST(bo.id AS CHAR)
      WHERE bo.statut <> 'CLOTUREE' AND hidden.entry_key IS NULL
        AND (${visibility.sql})${creatorPredicate}
      ORDER BY bo.created_at DESC`,
    whereValues
  );
  const orderIds = orders.map((order) => order.id);
  if (!orderIds.length) return [];

  const [items] = await pool.query(
    `SELECT i.*, COALESCE(p.unite, bp.unite_consommation, bs.unite) AS unite_consommation,
            ru.nom AS ready_by_nom, ru.prenom AS ready_by_prenom,
            vu.nom AS served_by_nom, vu.prenom AS served_by_prenom,
            GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS kitchen_required
       FROM bar_order_items i
       LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
       LEFT JOIN bar_products bp ON bp.id = i.source_product_id AND i.source_module = 'BAR'
       LEFT JOIN bar_stock bs ON bs.product_id = i.source_product_id AND i.source_module = 'BAR'
       LEFT JOIN users ru ON ru.id_admin = i.ready_by
       LEFT JOIN users vu ON vu.id_admin = i.served_by
      WHERE i.order_id IN (?) ORDER BY i.id ASC`,
    [orderIds]
  );

  const grouped = {};
  for (const item of items || []) {
    const orderId = item.order_id;
    if (!grouped[orderId]) grouped[orderId] = [];
    grouped[orderId].push(item);
  }

  const paymentMap = await listBarOrderPayments(orderIds);
  return orders.map((order) => {
    const total = Number(order.montant_total || 0);
    const payments = paymentMap.get(Number(order.id)) || [];
    const paid = payments.reduce((sum, payment) => sum + Number(payment.montant || 0), 0);
    return {
      id: order.id,
      client: order.client_name,
      table: Number(order.table_id),
      nombre_personnes: Number(order.nombre_personnes || 1),
      moyen_paiement: order.moyen_paiement || 'ESPECES',
      observation: order.observation || '',
      statut: order.statut,
      total,
      remise_globale_pourcentage: Number(order.remise_globale_pourcentage || 0),
      montant_paye: paid,
      solde_restant: Math.max(0, total - paid),
      payments,
      created_by: order.created_by ?? null,
      creator_nom: order.creator_nom || null,
      creator_prenom: order.creator_prenom || null,
      creator_role: order.creator_role || null,
      created_at: order.created_at,
      started_at: order.started_at,
      started_by_nom: order.started_by_nom,
      started_by_prenom: order.started_by_prenom,
      paid_at: order.paid_at,
      paid_by_nom: order.paid_by_nom,
      paid_by_prenom: order.paid_by_prenom,
      hotel_reservation_id: order.hotel_reservation_id ?? null,
      room_id: order.room_id ?? null,
      room_numero: order.room_numero ?? null,
      room_guest_name: order.room_guest_name || null,
      room_account_paid: Boolean(order.room_account_paid),
      items: (grouped[order.id] || []).map((item) => ({
        id: Number(item.id),
        product_id: item.source_product_id == null ? undefined : Number(item.source_product_id),
        source_module: item.source_module || 'BAR',
        nom: item.nom,
        quantite: Number(item.quantite || 1),
        consommation: item.consommation || null,
        unite_consommation: item.unite_consommation || null,
        prix: Number(item.prix || 0),
        prix_catalogue: item.prix_catalogue == null ? Number(item.prix || 0) : Number(item.prix_catalogue),
        remise_pourcentage: Number(item.remise_pourcentage || 0),
        is_addition: Boolean(Number(item.is_addition)),
        requires_preparation: Boolean(Number(item.kitchen_required ?? item.requires_preparation)),
        statut_traitement: item.statut_traitement || 'EN_ATTENTE',
        ready_at: item.ready_at,
        ready_by_nom: item.ready_by_nom,
        ready_by_prenom: item.ready_by_prenom,
        served_at: item.served_at,
        served_by_nom: item.served_by_nom,
        served_by_prenom: item.served_by_prenom,
      })),
    };
  });
}

async function listBarHistory({ includeClosed = false, user } = {}) {
  await ensureBarOrderTables();
  await ensureBarHistoryExclusions();
  await ensureBarOrderPaymentSchema();
  const visibility = getBarOrderHistoryVisibilityFilter(user);
  if (!visibility) {
    throw ApiError.forbidden('Vous ne pouvez consulter que l’historique de paiement qui vous est attribué.');
  }
  const statusFilter = includeClosed
    ? "IN ('EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE', 'ENCAISSEE', 'CLOTUREE', 'PAYEE', 'ANNULEE')"
    : "IN ('ENCAISSEE', 'PAYEE')";
  const [orders] = await pool.query(
    `SELECT bo.*, u.nom AS creator_nom, u.prenom AS creator_prenom
       FROM bar_orders bo
       LEFT JOIN users u ON u.id_admin = bo.created_by
      LEFT JOIN bar_history_exclusions hidden
        ON hidden.entry_type = 'cash_order' AND hidden.entry_key = CAST(bo.id AS CHAR)
      WHERE UPPER(bo.statut) ${statusFilter}
        AND hidden.entry_key IS NULL
        AND (${visibility.sql})
      ORDER BY COALESCE(bo.cloture_at, bo.paid_at, bo.created_at) DESC, bo.created_at DESC`,
    visibility.values
  );
  const orderIds = orders.map((order) => order.id);
  if (!orderIds.length) return [];
  const [items] = await pool.query(
    `SELECT i.*, COALESCE(p.unite, bp.unite_consommation, bs.unite) AS unite_consommation FROM bar_order_items i
      JOIN bar_orders bo ON bo.id = i.order_id
      LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
      LEFT JOIN bar_products bp ON bp.id = i.source_product_id AND i.source_module = 'BAR'
      LEFT JOIN bar_stock bs ON bs.product_id = i.source_product_id AND i.source_module = 'BAR'
     WHERE i.order_id IN (?)
     ORDER BY i.id ASC`,
    [orderIds]
  );
  const grouped = {};
  for (const item of items) (grouped[item.order_id] ||= []).push(item);
  const paymentMap = await listBarOrderPayments(orderIds);
  return orders.map((order) => ({
    id: order.id,
    client: order.client_name,
    table: Number(order.table_id),
    nombre_personnes: Number(order.nombre_personnes || 1),
    moyen_paiement: order.moyen_paiement || 'ESPECES',
    observation: order.observation || '',
    statut: order.statut,
    total: Number(order.montant_total || 0),
    remise_globale_pourcentage: Number(order.remise_globale_pourcentage || 0),
    payments: paymentMap.get(Number(order.id)) || [],
    created_by: order.created_by ?? null,
    creator_nom: order.creator_nom || null,
    creator_prenom: order.creator_prenom || null,
    created_at: order.created_at,
    paid_at: order.paid_at,
    cloture_at: order.cloture_at,
    hotel_reservation_id: order.hotel_reservation_id ?? null,
    room_id: order.room_id ?? null,
    room_guest_name: order.room_guest_name || null,
    room_account_paid: Boolean(order.room_account_paid),
    items: (grouped[order.id] || []).map((item) => ({
      product_id: item.source_product_id == null ? undefined : Number(item.source_product_id),
      source_module: item.source_module || 'BAR',
      nom: item.nom,
      quantite: Number(item.quantite || 1),
      consommation: item.consommation || null,
      unite_consommation: item.unite_consommation || null,
      prix: Number(item.prix || 0),
      prix_catalogue: item.prix_catalogue == null ? Number(item.prix || 0) : Number(item.prix_catalogue),
      remise_pourcentage: Number(item.remise_pourcentage || 0),
    })),
  }));
}

let barHistoryExclusionsSchemaPromise;

async function ensureBarHistoryExclusions() {
  if (!barHistoryExclusionsSchemaPromise) {
    barHistoryExclusionsSchemaPromise = pool.query(`CREATE TABLE IF NOT EXISTS bar_history_exclusions (
      entry_type VARCHAR(32) NOT NULL,
      entry_key VARCHAR(128) NOT NULL,
      deleted_by BIGINT UNSIGNED NULL,
      deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (entry_type, entry_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch((error) => {
      barHistoryExclusionsSchemaPromise = undefined;
      throw error;
    });
  }
  await barHistoryExclusionsSchemaPromise;
}

async function listBarHistoryExclusions() {
  await ensureBarHistoryExclusions();
  const [rows] = await pool.query('SELECT entry_type, entry_key FROM bar_history_exclusions');
  return rows;
}

async function hideBarHistoryEntry({ entryType, entryKey, userId } = {}) {
  const type = String(entryType || '');
  const key = String(entryKey || '');
  if (!['cash_order', 'room_charge'].includes(type) || !key || key.length > 128) {
    throw ApiError.badRequest('Entrée d’historique invalide.');
  }
  await ensureBarHistoryExclusions();
  await pool.query(
    `INSERT INTO bar_history_exclusions (entry_type, entry_key, deleted_by)
     VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE deleted_by = VALUES(deleted_by), deleted_at = CURRENT_TIMESTAMP`,
    [type, key, userId || null]
  );
  return { entry_type: type, entry_key: key, hidden: true };
}

async function getActiveBarOrderByTable(tableId) {
  const orders = await listBarOrders();
  const activeOrder = orders.find((order) => (
    Number(order.table) === Number(tableId)
    && canAppendToBarOrder(order.statut)
  ));
  if (!activeOrder) await releaseBarTableIfFree(pool, Number(tableId));
  return activeOrder || null;
}

async function appendItemsToActiveBarOrder(tableId, items, actorRole = null, actor = null) {
  const activeOrder = await getActiveBarOrderByTable(tableId);
  if (!activeOrder) {
    throw ApiError.conflict('Aucune commande active ne peut recevoir des articles sur cette table.');
  }
  if (!canAppendToBarOrderByUser(activeOrder, actor)) {
    throw ApiError.forbidden('Cette table est occupée par un autre compte.');
  }
  return updateBarOrder(activeOrder.id, {
    clientName: activeOrder.client,
    tableId: activeOrder.table,
    nombrePersonnes: activeOrder.nombre_personnes,
    moyenPaiement: activeOrder.moyen_paiement,
    observation: activeOrder.observation,
    hotelReservationId: activeOrder.hotel_reservation_id,
    roomId: activeOrder.room_id,
    roomGuestName: activeOrder.room_guest_name,
    roomAccountPaid: activeOrder.room_account_paid,
    items: [...activeOrder.items, ...(items || [])],
    actorRole,
    actorUserId: actor?.id_admin ?? actor?.id,
    appendOnly: true,
  });
}

async function createBarOrder({ clientName, tableId, nombrePersonnes = 1, moyenPaiement = 'ESPECES', observation = '', items, remiseGlobalePourcentage = 0, createdBy = null, actorRole = null, actorUserId = null, hotelReservationId = null, roomId = null, roomGuestName = null, roomAccountPaid = false }) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await stockModel.ensureBarStockMovementsSchema();
  await stockModel.ensureStockMovementsSchema();
  items = (items || []).map((item) => normalizeDiscountedItem(item, 'prix'));
  const discountPercent = normalizeOrderDiscountPercent(remiseGlobalePourcentage);
  if (discountPercent > 0 && !canManageOrderDiscount(actorRole)) {
    throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent appliquer une remise.');
  }

  return withTransaction(async (conn) => {
    if (tableId) {
      const [[tableRow]] = await conn.query(
        'SELECT id, statut FROM bar_tables WHERE id = ? LIMIT 1 FOR UPDATE',
        [tableId]
      );
      if (!tableRow) throw ApiError.badRequest('Table introuvable');
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM bar_orders
         WHERE table_id = ? AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')`,
        [tableId]
      );
      if (Number(activeOrder.total) > 0) {
        throw ApiError.conflict('Cette table est encore occupée. Attendez son encaissement.');
      }
    }
    // Lock and validate each requested stock row before creating the order.
    // The stock decrement and order creation therefore succeed or fail together.
    const requestedQuantities = new Map();
    for (const item of items || []) {
      const productId = Number(item.product_id ?? item.id);
      const quantity = Number(item.quantite);
      if (!Number.isInteger(productId) || productId <= 0 || !Number.isFinite(quantity) || quantity <= 0) {
        throw ApiError.badRequest('Chaque article doit avoir un produit et une quantitÃ© positive.');
      }
      if (String(item.source_module || '').toUpperCase() !== 'RESTAURANT') {
        requestedQuantities.set(productId, (requestedQuantities.get(productId) || 0) + quantity);
      }
    }

    await validateRestaurantMenuItems(conn, items || []);
    const fridgeAssignments = await stockModel.resolveBarFridgeSales(conn, items || []);
    for (const [productId] of fridgeAssignments) requestedQuantities.delete(productId);

    for (const [productId, quantity] of requestedQuantities) {
      const [stocks] = await conn.query(
        `SELECT bs.quantite, bp.nom
         FROM bar_stock bs
         JOIN bar_products bp ON bp.id = bs.product_id
         WHERE bs.product_id = ? FOR UPDATE`,
        [productId]
      );
      if (!stocks.length) throw ApiError.badRequest(`Stock introuvable pour le produit #${productId}.`);
      if (Number(stocks[0].quantite) < quantity) {
        throw ApiError.badRequest(`Stock insuffisant pour ${stocks[0].nom}. Disponible : ${stocks[0].quantite}.`);
      }
    }

    const clientId = await findOrCreateClient(clientName, conn);
    const subtotal = (items || []).reduce((sum, item) => sum + Number(item.quantite || 1) * Number(item.prix || 0), 0);
    const total = calculateDiscountedOrderTotal(subtotal, discountPercent);

    const [result] = await conn.query(
      'INSERT INTO bar_orders (client_name, table_id, nombre_personnes, moyen_paiement, observation, hotel_reservation_id, room_id, room_guest_name, room_account_paid, statut, montant_total, remise_globale_pourcentage, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
      [clientName || null, tableId || null, Number(nombrePersonnes) || 1, moyenPaiement || 'ESPECES', observation || null, hotelReservationId ?? null, roomId ?? null, roomGuestName || null, roomAccountPaid ? 1 : 0, 'EN_ATTENTE', total, discountPercent, createdBy]
    );
    if (tableId) {
      await conn.query('UPDATE bar_tables SET statut = "OCCUPEE" WHERE id = ?', [tableId]);
    }

    const orderId = result.insertId;

    await syncBarProductionIngredients(conn, orderId, [], items || [], `Vente Bar #${orderId}`);
    await syncRestaurantItems(conn, orderId, [], items || [], `Vente restaurant via commande Bar #${orderId}`);

    for (const [productId, quantity] of requestedQuantities) {
      await conn.query(
        'UPDATE bar_stock SET quantite = quantite - ? WHERE product_id = ?',
        [quantity, productId]
      );
    }

    // Sortie de stock datée : sans cette écriture, la consommation de stock du
    // Bar n'a aucune trace temporelle (bar_stock n'a pas d'historique), ce qui
    // la rend invisible du reporting mensuel par département.
    const barStockTotal = (items || []).reduce((sum, item) => (
      isRestaurantItem(item) ? sum : sum + Number(item.quantite || 1) * Number(item.prix || 0)
    ), 0);
    if (barStockTotal > 0) {
      await conn.query(
        `INSERT INTO financial_transactions
           (module, type_flux, montant, reference_id, ref_flux_global, description, statut_sync, created_at)
         VALUES ('BAR', 'SORTIE', ?, ?, ?, ?, 'SYNCED', NOW())`,
        [barStockTotal, orderId, `BAR-ORDER-${orderId}-STOCK`, `Sortie de stock — commande bar #${orderId}`]
      );
    }

    const transactionItems = (items || []).filter((item) => !isRestaurantItem(item)).map((item) => ({
      product_id: item.product_id ?? item.id,
      quantite: Number(item.quantite || 1),
      prix_unitaire: Number(item.prix_unitaire ?? item.prix ?? 0),
    })).filter((item) => item.product_id);

    const transactionResult = await createOrder({
      client_id: clientId,
      table_id: tableId || null,
      order_id: orderId,
      items: transactionItems,
      session_id: null,
      connection: conn,
    });

    // Copie historisÃ©e de la vente dans le journal du stock Bar (le stock a
    // dÃ©jÃ  Ã©tÃ© dÃ©crÃ©mentÃ© ci-dessus : aucune double dÃ©crÃ©mentation).
    await stockModel.appendBarSaleMovements(conn, orderId, transactionItems.filter((transaction) => (
      !fridgeAssignments.has(Number(transaction.product_id))
    )));

    await stockModel.consumeBarFridgeSales(conn, orderId, fridgeAssignments);

    for (const item of items || []) {
      let requiresPreparation = 0;
      if (isRestaurantItem(item)) {
        const productId = Number(item.product_id ?? item.source_product_id ?? item.id);
        if (productId > 0) {
          const [[product]] = await conn.query('SELECT envoyer_en_cuisine FROM products WHERE id = ? LIMIT 1', [productId]);
          requiresPreparation = Number(product?.envoyer_en_cuisine) === 1 ? 1 : 0;
        }
      }
      await conn.query(
        'INSERT INTO bar_order_items (order_id, nom, quantite, prix, prix_catalogue, remise_pourcentage, source_module, source_product_id, fridge_stock_location_id, fridge_stock_product_id, consommation, requires_preparation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
        [orderId, item.nom || null, Number(item.quantite || 1), Number(item.prix || 0), Number(item.prix_catalogue ?? item.prix ?? 0), Number(item.remise_pourcentage || 0), isRestaurantItem(item) ? 'RESTAURANT' : 'BAR', Number(item.product_id ?? item.source_product_id ?? item.id) || null, fridgeAssignments.get(Number(item.product_id ?? item.source_product_id ?? item.id))?.locationId || null, fridgeAssignments.get(Number(item.product_id ?? item.source_product_id ?? item.id))?.stockProductId || null, item.consommation || null, requiresPreparation]
      );
    }

    return {
      id: orderId,
      client: clientName,
      table: Number(tableId),
      nombre_personnes: Number(nombrePersonnes) || 1,
      moyen_paiement: moyenPaiement || 'ESPECES',
      observation: observation || '',
      statut: 'EN_ATTENTE',
      total,
      remise_globale_pourcentage: discountPercent,
      items: (items || []).map((item) => ({
        product_id: Number(item.product_id ?? item.id),
        source_module: isRestaurantItem(item) ? 'RESTAURANT' : 'BAR',
        nom: item.nom,
        quantite: Number(item.quantite || 1),
        consommation: item.consommation || null,
        prix: Number(item.prix || 0),
        prix_catalogue: Number(item.prix_catalogue ?? item.prix ?? 0),
        remise_pourcentage: Number(item.remise_pourcentage || 0),
      })),
      transaction_ids: transactionResult.ids,
      client_id: clientId,
    };
  });
}

async function updateBarOrder(id, { clientName, tableId, nombrePersonnes = 1, moyenPaiement = 'ESPECES', observation = '', items, remiseGlobalePourcentage, createdBy, actorRole = null, actorUserId = null, appendOnly = false, hotelReservationId = null, roomId = null, roomGuestName = null, roomAccountPaid = false }) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await stockModel.ensureBarStockMovementsSchema();
  await stockModel.ensureStockMovementsSchema();

  return withTransaction(async (conn) => {
    const [orders] = await conn.query('SELECT * FROM bar_orders WHERE id = ? FOR UPDATE', [id]);
    if (!orders.length) return null;
    if (!canAppendToBarOrder(orders[0].statut)) {
      throw ApiError.conflict('Une commande encaissée ou annulée ne peut plus être modifiée.');
    }
    const discountPercent = normalizeOrderDiscountPercent(
      remiseGlobalePourcentage === undefined
        ? orders[0].remise_globale_pourcentage
        : remiseGlobalePourcentage
    );
    if (discountPercent !== Number(orders[0].remise_globale_pourcentage || 0)
        && !canManageOrderDiscount(actorRole)) {
      throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent modifier une remise.');
    }
    const normalizedActorRole = String(actorRole || '').toLowerCase();
    const isOrderOwner = Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0
      && Number(orders[0].created_by) === Number(actorUserId);
    const isCashier = ['caisse', 'caissier'].includes(normalizedActorRole);
    if (Number(orders[0].table_id) > 0 && normalizedActorRole !== 'admin' && !isCashier && !isOrderOwner) {
      throw ApiError.forbidden('La modification d’une commande sur une table occupée est réservée à son responsable ou à l’administrateur.');
    }
    if (!canModifyBarOrderMetadata(orders[0], actorRole, actorUserId, {
      clientName,
      tableId,
      nombrePersonnes,
      moyenPaiement,
      observation,
      hotelReservationId,
      roomId,
      roomGuestName,
      roomAccountPaid,
    })) {
      throw ApiError.forbidden('Vous pouvez ajouter des articles, mais pas modifier les informations de cette commande.');
    }
    const previousTableId = orders[0].table_id ? Number(orders[0].table_id) : null;
    const nextTableId = tableId !== undefined ? (tableId ? Number(tableId) : null) : previousTableId;
    if (nextTableId && nextTableId !== previousTableId) {
      const [[tableRow]] = await conn.query(
        'SELECT id, statut FROM bar_tables WHERE id = ? LIMIT 1 FOR UPDATE',
        [nextTableId]
      );
      if (!tableRow) throw ApiError.badRequest('Table introuvable');
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM bar_orders
         WHERE table_id = ? AND id <> ? AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')`,
        [nextTableId, id]
      );
      if (Number(activeOrder.total) > 0) {
        throw ApiError.conflict('Cette table est encore occupée. Attendez son encaissement.');
      }
    }

    const [existingOrderItems] = await conn.query(
      'SELECT * FROM bar_order_items WHERE order_id = ? ORDER BY id FOR UPDATE',
      [id]
    );

    items = (items || []).map((item) => normalizeDiscountedItem(item, 'prix'));

    const addOnlyRoles = ['hotesse', 'barman', 'water'];
    const isAddOnlyRole = appendOnly || (addOnlyRoles.includes(String(actorRole || '').toLowerCase())
      && !(isCashier && isOrderOwner));
    if (isAddOnlyRole && (items || []).some((item) => !Number.isFinite(Number(item.quantite ?? 1)) || Number(item.quantite ?? 1) <= 0)) {
      throw ApiError.forbidden('Vous pouvez ajouter des articles, mais pas retirer ou modifier ceux de la commande.');
    }

    const normalizedItems = (items || [])
      .map((item) => ({
        product_id: Number(item.product_id ?? item.source_product_id ?? item.id),
        source_module: isRestaurantItem(item) ? 'RESTAURANT' : 'BAR',
        nom: item.nom,
        quantite: Number(item.quantite || 1),
        prix: Number(item.prix_unitaire ?? item.prix ?? 0),
        prix_catalogue: Number(item.prix_catalogue ?? item.prix_unitaire ?? item.prix ?? 0),
        remise_pourcentage: Number(item.remise_pourcentage || 0),
        consommation: String(item.consommation || '').trim() || null,
      }))
      .filter((item) => item.nom && item.quantite > 0);

    if (!normalizedItems.length) {
      throw ApiError.badRequest('Au moins un article est requis pour modifier la commande.');
    }

    if (isAddOnlyRole) {
      const requestedByProduct = new Map();
      const requestedByName = new Map();
      for (const item of normalizedItems) {
        const nameKey = String(item.nom || '').trim().toLowerCase();
        const catalogPrice = Number(item.prix_catalogue ?? item.prix);
        const namedItem = requestedByName.get(nameKey) || { quantity: 0, price: catalogPrice };
        if (namedItem.price !== catalogPrice) {
          namedItem.price = null;
        }
        namedItem.quantity += item.quantite;
        requestedByName.set(nameKey, namedItem);
        const productKey = `${item.source_module}:${item.product_id}`;
        if (item.product_id > 0) {
          const current = requestedByProduct.get(productKey) || { quantity: 0, price: catalogPrice };
          if (current.price !== catalogPrice) {
            throw ApiError.badRequest('Le prix d’un article déjà présent ne peut pas être modifié.');
          }
          current.quantity += item.quantite;
          requestedByProduct.set(productKey, current);
        }
      }

      const existingByIdentity = new Map();
      for (const row of existingOrderItems || []) {
        const sourceModule = String(row.source_module || 'BAR').toUpperCase();
        const productId = row.source_product_id == null ? null : Number(row.source_product_id);
        const identity = productId === null
          ? `${sourceModule}:name:${String(row.nom || '').trim().toLowerCase()}`
          : `${sourceModule}:${productId}`;
        const current = existingByIdentity.get(identity) || {
          quantity: 0,
          price: Number(row.prix_catalogue ?? row.prix),
          sourceProductId: productId,
          name: String(row.nom || '').trim().toLowerCase(),
          sourceModule,
        };
        current.quantity += Number(row.quantite || 0);
        existingByIdentity.set(identity, current);
      }
      for (const existing of existingByIdentity.values()) {
        const requested = existing.sourceProductId === null
          ? requestedByName.get(existing.name)
          : requestedByProduct.get(`${existing.sourceModule}:${existing.sourceProductId}`);
        if (!requested || requested.quantity < existing.quantity || requested.price !== existing.price) {
          throw ApiError.forbidden('Vous pouvez ajouter des articles, mais pas retirer ou modifier ceux de la commande.');
        }
      }
    }

    const remainingExistingByIdentity = new Map();
    for (const row of existingOrderItems) {
      const key = getOrderItemIdentity(row);
      remainingExistingByIdentity.set(
        key,
        (remainingExistingByIdentity.get(key) || 0) + Number(row.quantite || 0)
      );
    }
    const additions = [];
    for (const item of normalizedItems) {
      const key = getOrderItemIdentity(item);
      const existingQuantity = remainingExistingByIdentity.get(key) || 0;
      const retainedQuantity = Math.min(existingQuantity, item.quantite);
      remainingExistingByIdentity.set(key, existingQuantity - retainedQuantity);
      const increment = item.quantite - retainedQuantity;
      if (increment > 0) additions.push({ ...item, quantite: increment });
    }

    for (const item of normalizedItems) {
      const existingRows = (existingOrderItems || []).filter((row) => (
        String(row.source_module || 'BAR').toUpperCase() === item.source_module
        && Number(row.source_product_id || 0) === item.product_id
      ));
      for (const row of existingRows) {
        await conn.query('UPDATE bar_order_items SET consommation = ? WHERE id = ?', [item.consommation, row.id]);
      }
    }

    await validateRestaurantMenuItems(conn, additions);

    const [[currentItemsTotal]] = await conn.query(
      'SELECT COALESCE(SUM(quantite * COALESCE(prix_catalogue, prix)), 0) AS total FROM bar_order_items WHERE order_id = ?',
      [id]
    );
    const totalNewItems = additions.reduce((sum, item) => sum + item.quantite * item.prix, 0);
    if (!additions.length) {
      const currentOrder = orders[0];
      const nextTotal = calculateDiscountedOrderTotal(Number(currentItemsTotal.total || 0), discountPercent);
      const clientValue = isAddOnlyRole ? currentOrder.client_name : clientName !== undefined ? (clientName || null) : currentOrder.client_name;
      const tableValue = isAddOnlyRole ? currentOrder.table_id : tableId !== undefined ? (tableId || null) : currentOrder.table_id;
      const guestValue = isAddOnlyRole ? Number(currentOrder.nombre_personnes || 1) : Number(nombrePersonnes || currentOrder.nombre_personnes || 1);
      const paymentValue = isAddOnlyRole ? currentOrder.moyen_paiement : moyenPaiement || currentOrder.moyen_paiement || 'ESPECES';
      const observationValue = isAddOnlyRole ? currentOrder.observation : observation !== undefined ? (observation || null) : currentOrder.observation || null;
      const nextStatus = additions.length > 0 && ['PRETE', 'SERVIE'].includes(String(currentOrder.statut).toUpperCase())
        ? 'EN_PREPARATION'
        : currentOrder.statut;
      const hotelReservationValue = isAddOnlyRole ? currentOrder.hotel_reservation_id : hotelReservationId !== null ? (hotelReservationId ?? null) : currentOrder.hotel_reservation_id ?? null;
      const roomIdValue = isAddOnlyRole ? currentOrder.room_id : roomId !== null ? (roomId ?? null) : currentOrder.room_id ?? null;
      const roomGuestNameValue = isAddOnlyRole ? currentOrder.room_guest_name : roomGuestName !== null ? (roomGuestName || null) : currentOrder.room_guest_name ?? null;
      const roomAccountPaidValue = isAddOnlyRole ? (currentOrder.room_account_paid ? 1 : 0) : roomAccountPaid !== false ? (roomAccountPaid ? 1 : 0) : (currentOrder.room_account_paid ? 1 : 0);
      await conn.query(
        'UPDATE bar_orders SET client_name = ?, table_id = ?, nombre_personnes = ?, moyen_paiement = ?, observation = ?, hotel_reservation_id = ?, room_id = ?, room_guest_name = ?, room_account_paid = ?, montant_total = ?, remise_globale_pourcentage = ? WHERE id = ?',
        [clientValue, tableValue, guestValue, paymentValue, observationValue, hotelReservationValue, roomIdValue, roomGuestNameValue, roomAccountPaidValue, nextTotal, discountPercent, id]
      );
      if (previousTableId && previousTableId !== nextTableId) await releaseBarTableIfFree(conn, previousTableId, id);
      if (nextTableId) await conn.query('UPDATE bar_tables SET statut = "OCCUPEE" WHERE id = ?', [nextTableId]);
      return {
        id: Number(id),
        client: clientValue,
        table: Number(tableValue || 0),
        nombre_personnes: guestValue,
        moyen_paiement: paymentValue,
        observation: observationValue || '',
        statut: currentOrder.statut,
        total: nextTotal,
        remise_globale_pourcentage: discountPercent,
        created_at: currentOrder.created_at,
        items: normalizedItems.map((item) => ({ nom: item.nom, quantite: item.quantite, prix: item.prix, consommation: item.consommation })),
      };
    }

    const requestedQuantities = new Map();
    for (const item of additions) {
      if (item.product_id > 0 && item.source_module !== 'RESTAURANT') {
        requestedQuantities.set(item.product_id, (requestedQuantities.get(item.product_id) || 0) + item.quantite);
      }
    }

    const fridgeAssignments = await stockModel.resolveBarFridgeSales(conn, additions);
    for (const [productId] of fridgeAssignments) requestedQuantities.delete(productId);

    for (const [productId, quantity] of requestedQuantities) {
      const [stocks] = await conn.query(
        `SELECT bs.quantite, bp.nom
         FROM bar_stock bs
         JOIN bar_products bp ON bp.id = bs.product_id
         WHERE bs.product_id = ? FOR UPDATE`,
        [productId]
      );
      if (!stocks.length) throw ApiError.badRequest(`Stock introuvable pour le produit #${productId}.`);
      if (Number(stocks[0].quantite) < quantity) {
        throw ApiError.badRequest(`Stock insuffisant pour ${stocks[0].nom}. Disponible : ${stocks[0].quantite}.`);
      }
    }

    const currentOrder = orders[0];
    const nextTotal = calculateDiscountedOrderTotal(Number(currentItemsTotal.total || 0) + totalNewItems, discountPercent);

    const clientValue = isAddOnlyRole ? currentOrder.client_name : clientName !== undefined ? (clientName || null) : currentOrder.client_name;
    const tableValue = isAddOnlyRole ? currentOrder.table_id : tableId !== undefined ? (tableId || null) : currentOrder.table_id;
    const guestValue = isAddOnlyRole ? Number(currentOrder.nombre_personnes || 1) : Number(nombrePersonnes || currentOrder.nombre_personnes || 1);
    const paymentValue = isAddOnlyRole ? currentOrder.moyen_paiement : moyenPaiement || currentOrder.moyen_paiement || 'ESPECES';
    const observationValue = isAddOnlyRole ? currentOrder.observation : observation !== undefined ? (observation || null) : currentOrder.observation || null;
    const hotelReservationValue = isAddOnlyRole ? currentOrder.hotel_reservation_id : hotelReservationId !== null ? (hotelReservationId ?? null) : currentOrder.hotel_reservation_id ?? null;
    const roomIdValue = isAddOnlyRole ? currentOrder.room_id : roomId !== null ? (roomId ?? null) : currentOrder.room_id ?? null;
    const roomGuestNameValue = isAddOnlyRole ? currentOrder.room_guest_name : roomGuestName !== null ? (roomGuestName || null) : currentOrder.room_guest_name ?? null;
    const roomAccountPaidValue = isAddOnlyRole ? (currentOrder.room_account_paid ? 1 : 0) : roomAccountPaid !== false ? (roomAccountPaid ? 1 : 0) : (currentOrder.room_account_paid ? 1 : 0);
    const nextStatus = additions.length > 0 && String(currentOrder.statut).toUpperCase() !== 'EN_ATTENTE'
      ? 'EN_ATTENTE'
      : currentOrder.statut;

    await conn.query(
      'UPDATE bar_orders SET client_name = ?, table_id = ?, nombre_personnes = ?, moyen_paiement = ?, observation = ?, hotel_reservation_id = ?, room_id = ?, room_guest_name = ?, room_account_paid = ?, montant_total = ?, remise_globale_pourcentage = ?, statut = ? WHERE id = ?',
      [clientValue, tableValue, guestValue, paymentValue, observationValue, hotelReservationValue, roomIdValue, roomGuestNameValue, roomAccountPaidValue, nextTotal, discountPercent, nextStatus, id]
    );
    if (previousTableId && previousTableId !== nextTableId) await releaseBarTableIfFree(conn, previousTableId, id);
    if (nextTableId) await conn.query('UPDATE bar_tables SET statut = "OCCUPEE" WHERE id = ?', [nextTableId]);

    await syncBarProductionIngredients(conn, id, [], additions, `Vente Bar #${id}`);
    await syncRestaurantItems(conn, id, [], additions, `Vente restaurant via commande Bar #${id}`);
    await stockModel.consumeBarFridgeSales(conn, id, fridgeAssignments);

    for (const item of additions) {
      let requiresPreparation = 0;
      if (String(item.source_module || '').toUpperCase() === 'RESTAURANT') {
        const [[product]] = await conn.query('SELECT envoyer_en_cuisine FROM products WHERE id = ? LIMIT 1', [Number(item.product_id)]);
        requiresPreparation = Number(product?.envoyer_en_cuisine) === 1 ? 1 : 0;
      }
      await conn.query(
        'INSERT INTO bar_order_items (order_id, nom, quantite, prix, prix_catalogue, remise_pourcentage, source_module, source_product_id, fridge_stock_location_id, fridge_stock_product_id, consommation, is_addition, requires_preparation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW())',
        [id, item.nom || null, item.quantite, item.prix, item.prix_catalogue, item.remise_pourcentage, item.source_module, item.product_id, fridgeAssignments.get(item.product_id)?.locationId || null, fridgeAssignments.get(item.product_id)?.stockProductId || null, item.consommation || null, requiresPreparation]
      );
    }

    for (const [productId, quantity] of requestedQuantities) {
      await conn.query(
        'UPDATE bar_stock SET quantite = quantite - ? WHERE product_id = ?',
        [quantity, productId]
      );
    }

    // Sortie de stock datÃ©e pour les articles ajoutÃ©s Ã  une commande existante
    // (voir la mÃªme Ã©criture dans createBarOrder pour le contexte).
    const barStockTotal = additions.reduce((sum, item) => (
      isRestaurantItem(item) ? sum : sum + item.quantite * item.prix
    ), 0);
    if (barStockTotal > 0) {
      const stockTransactionRef = `BAR-ORDER-${id}-STOCK`;
      const [[stockTransaction]] = await conn.query(
        'SELECT id FROM financial_transactions WHERE module = ? AND ref_flux_global = ? FOR UPDATE',
        [getFinanceModule(), stockTransactionRef]
      );
      if (stockTransaction) {
        await conn.query(
          'UPDATE financial_transactions SET montant = montant + ?, description = ? WHERE id = ?',
          [barStockTotal, `Sortie de stock — commande bar #${id}`, stockTransaction.id]
        );
      } else {
        await conn.query(
          `INSERT INTO financial_transactions
             (module, type_flux, montant, reference_id, ref_flux_global, description, statut_sync, created_at)
           VALUES ('BAR', 'SORTIE', ?, ?, ?, ?, 'SYNCED', NOW())`,
          [barStockTotal, id, stockTransactionRef, `Sortie de stock — commande bar #${id}`]
        );
      }
    }

    const clientId = await findOrCreateClient(clientValue, conn);
    const transactionItems = additions.filter((item) => item.source_module !== 'RESTAURANT').map((item) => ({
      product_id: item.product_id,
      quantite: item.quantite,
      prix_unitaire: item.prix,
    })).filter((item) => item.product_id > 0);

    await createOrder({
      client_id: clientId,
      table_id: tableValue || null,
      order_id: id,
      items: transactionItems,
      session_id: null,
      connection: conn,
    });

    await stockModel.appendBarSaleMovements(conn, id, transactionItems.filter((transaction) => (
      !fridgeAssignments.has(Number(transaction.product_id))
    )));

    return {
      id: Number(id),
      client: clientValue,
      table: Number(tableValue || 0),
      nombre_personnes: Number(guestValue),
      moyen_paiement: paymentValue,
      observation: observationValue || '',
      statut: nextStatus,
      total: Number(nextTotal),
      remise_globale_pourcentage: discountPercent,
      created_at: currentOrder.created_at,
      items: normalizedItems.map((item) => ({
        product_id: item.product_id,
        source_module: item.source_module,
        nom: item.nom,
        quantite: item.quantite,
        prix: item.prix,
      })),
    };
  });
}

async function deleteBarOrder(id) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureBarOrderPaymentSchema();
  await stockModel.ensureStockMovementsSchema();

  return withTransaction(async (conn) => {
    const [orders] = await conn.query('SELECT id, table_id, statut FROM bar_orders WHERE id = ? FOR UPDATE', [id]);
    if (!orders.length) return false;

    const [[paymentRows]] = await conn.query(
      'SELECT COUNT(*) AS count FROM bar_order_payments WHERE order_id = ?',
      [id]
    );
    if (!canHardDeleteBarOrder({
      statut: orders[0].statut,
      has_payment_rows: Number(paymentRows.count) > 0,
    })) {
      throw ApiError.conflict('Une commande payée ou ayant un historique de paiement ne peut pas être supprimée.');
    }

    const [orderItems] = await conn.query(
      'SELECT source_module, source_product_id, quantite FROM bar_order_items WHERE order_id = ?',
      [id]
    );
    await syncBarProductionIngredients(conn, id, orderItems, [], `Annulation commande Bar #${id}`);
    await syncRestaurantItems(conn, id, orderItems, [], `Annulation commande Bar #${id}`);
    await stockModel.restoreBarFridgeSales(conn, id);

    const [transactions] = await conn.query(
      `SELECT t.product_id, t.quantite FROM bar_transactions t
        WHERE t.order_id = ? AND NOT EXISTS (
          SELECT 1 FROM bar_order_items i WHERE i.order_id = t.order_id
            AND i.source_module = 'BAR' AND i.source_product_id = t.product_id
            AND i.fridge_stock_product_id IS NOT NULL
        )`,
      [id]
    );
    for (const transaction of transactions) {
      await conn.query(
        'UPDATE bar_stock SET quantite = quantite + ? WHERE product_id = ?',
        [transaction.quantite, transaction.product_id]
      );
    }
    // La commande disparaÃ®t : ses lignes de journal de vente aussi.
    await stockModel.removeBarSaleMovements(conn, id);
    await conn.query('DELETE FROM bar_transactions WHERE order_id = ?', [id]);
    await conn.query(
      `DELETE FROM financial_transactions
       WHERE module = 'BAR' AND ref_flux_global IN (?, ?)`,
      [`BAR-ORDER-${id}`, `BAR-ORDER-${id}-STOCK`]
    );
    await conn.query('DELETE FROM bar_orders WHERE id = ?', [id]);
    if (orders[0].table_id) {
      await releaseBarTableIfFree(conn, Number(orders[0].table_id), id);
    }
    return true;
  });
}

async function deleteBarOrderItem(orderId, itemId) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await stockModel.ensureBarStockMovementsSchema();
  await stockModel.ensureStockMovementsSchema();
  await restaurantModel.ensureRestaurantSchema();

  return withTransaction(async (conn) => {
    const [[order]] = await conn.query('SELECT id, table_id, statut, remise_globale_pourcentage FROM bar_orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order) throw ApiError.notFound(`Commande #${orderId} introuvable`);
    if (!['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE'].includes(String(order.statut || '').toUpperCase())) {
      throw ApiError.conflict('Les articles d’une commande encaissée ou annulée ne peuvent plus être supprimés.');
    }
    const [[payment]] = await conn.query(
      `SELECT COUNT(*) AS total FROM bar_order_payments
        WHERE order_id = ? AND montant > 0 AND reversal_of_payment_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM bar_order_payments reversal WHERE reversal.reversal_of_payment_id = bar_order_payments.id)`,
      [orderId]
    );
    if (Number(payment.total) > 0) throw ApiError.conflict('Régularisez le paiement avant de retirer un article du ticket.');

    const [[item]] = await conn.query('SELECT * FROM bar_order_items WHERE id = ? AND order_id = ? FOR UPDATE', [itemId, orderId]);
    if (!item) throw ApiError.notFound('Article introuvable dans ce ticket.');

    await syncBarProductionIngredients(conn, orderId, [item], [], `Article retiré de la commande Bar #${orderId}`);
    if (String(item.source_module || 'BAR').toUpperCase() === 'RESTAURANT') {
      await syncRestaurantItems(conn, orderId, [item], [], `Article retiré de la commande Bar #${orderId}`);
    } else if (item.fridge_stock_product_id) {
      await stockModel.recordMovement({
        productId: Number(item.fridge_stock_product_id), locationId: Number(item.fridge_stock_location_id),
        type: 'ENTREE', quantite: Number(item.quantite), sourceModule: 'ANNULATION_VENTE_BAR_FRIGO',
        referenceId: Number(orderId), motif: `Retour au frigo — article retiré de la commande Bar #${orderId}`, conn,
      });
    } else if (item.source_product_id) {
      await stockModel.recordBarMovement({
        productId: Number(item.source_product_id), locationId: 3, type: 'ENTREE', quantite: Number(item.quantite),
        sourceModule: 'ANNULATION_VENTE_BAR', referenceId: Number(orderId),
        motif: `Retour en stock — article retiré de la commande Bar #${orderId}`, conn,
      });
    }
    if (String(item.source_module || 'BAR').toUpperCase() === 'BAR' && item.source_product_id) {
      const [[transaction]] = await conn.query(
        'SELECT id, quantite FROM bar_transactions WHERE order_id = ? AND product_id = ? ORDER BY id ASC LIMIT 1 FOR UPDATE',
        [orderId, item.source_product_id]
      );
      if (transaction) {
        if (Number(transaction.quantite) <= Number(item.quantite)) await conn.query('DELETE FROM bar_transactions WHERE id = ?', [transaction.id]);
        else await conn.query('UPDATE bar_transactions SET quantite = quantite - ? WHERE id = ?', [item.quantite, transaction.id]);
      }
    }

    await conn.query('DELETE FROM bar_order_items WHERE id = ?', [itemId]);
    const [[totals]] = await conn.query(
      `SELECT COUNT(*) AS item_count,
              COALESCE(SUM(quantite * prix), 0) AS subtotal,
              COALESCE(SUM(CASE WHEN source_module = 'BAR' THEN quantite * prix ELSE 0 END), 0) AS bar_total
         FROM bar_order_items WHERE order_id = ?`,
      [orderId]
    );
    const total = calculateDiscountedOrderTotal(
      Number(totals.subtotal || 0),
      Number(order.remise_globale_pourcentage || 0)
    );
    if (Number(totals.item_count) === 0) {
      await conn.query("UPDATE bar_orders SET montant_total = 0, statut = 'ANNULEE' WHERE id = ?", [orderId]);
      await conn.query("UPDATE bar_transactions SET statut = 'ANNULEE' WHERE order_id = ?", [orderId]);
      if (order.table_id) await releaseBarTableIfFree(conn, Number(order.table_id), orderId);
    } else {
      await conn.query('UPDATE bar_orders SET montant_total = ? WHERE id = ?', [total, orderId]);
    }

    await stockModel.removeBarSaleMovements(conn, orderId);
    const [remainingBarItems] = await conn.query(
      "SELECT source_product_id AS product_id, SUM(quantite) AS quantite FROM bar_order_items WHERE order_id = ? AND source_module = 'BAR' AND fridge_stock_product_id IS NULL AND source_product_id IS NOT NULL GROUP BY source_product_id",
      [orderId]
    );
    await stockModel.appendBarSaleMovements(conn, orderId, remainingBarItems);
    const stockReference = `BAR-ORDER-${orderId}-STOCK`;
    if (Number(totals.bar_total) > 0) {
      await conn.query(
        "UPDATE financial_transactions SET montant = ?, description = ? WHERE module = 'BAR' AND ref_flux_global = ?",
        [Number(totals.bar_total), `Sortie de stock — commande bar #${orderId}`, stockReference]
      );
    } else {
      await conn.query("DELETE FROM financial_transactions WHERE module = 'BAR' AND ref_flux_global = ?", [stockReference]);
    }
    return { orderId: Number(orderId), itemId: Number(itemId), total };
  });
}

async function mergeBarOrders({ sourceOrderId, targetOrderId, user } = {}) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  await ensureBarOrderPaymentSchema();
  await stockModel.ensureBarStockMovementsSchema();
  await stockModel.ensureStockMovementsSchema();
  await restaurantModel.ensureRestaurantSchema();

  const role = String(user?.role || '').trim().toLowerCase();
  if (!['caisse', 'caissier', 'admin', 'super_admin', 'superadmin', 'super admin'].includes(role)) {
    throw ApiError.forbidden('Seuls la caisse et le super administrateur peuvent fusionner deux factures.');
  }
  const sourceId = Number(sourceOrderId);
  const targetId = Number(targetOrderId);
  if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !Number.isSafeInteger(targetId) || targetId <= 0 || sourceId === targetId) {
    throw ApiError.badRequest('Sélectionnez deux commandes différentes.');
  }

  return withTransaction(async (conn) => {
    const [orders] = await conn.query('SELECT * FROM bar_orders WHERE id IN (?, ?) ORDER BY id FOR UPDATE', [sourceId, targetId]);
    if (orders.length !== 2) throw ApiError.notFound('Une des deux commandes est introuvable.');
    const source = orders.find((order) => Number(order.id) === sourceId);
    const target = orders.find((order) => Number(order.id) === targetId);
    const activeStatuses = new Set(['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE']);
    if (![source, target].every((order) => activeStatuses.has(String(order.statut || '').toUpperCase()))) {
      throw ApiError.conflict('Seules deux factures actives et non encaissées peuvent être fusionnées.');
    }
    const sourceTableId = Number(source.table_id || 0);
    const targetTableId = Number(target.table_id || 0);
    if (!sourceTableId || !targetTableId || sourceTableId === targetTableId) {
      throw ApiError.badRequest('Les deux factures doivent appartenir à deux tables différentes.');
    }

    const [payments] = await conn.query(
      'SELECT order_id, COUNT(*) AS total FROM bar_order_payments WHERE order_id IN (?, ?) GROUP BY order_id',
      [sourceId, targetId]
    );
    if (payments.length || Number(source.montant_paye || 0) > 0 || Number(target.montant_paye || 0) > 0) {
      throw ApiError.conflict('Une facture avec un paiement enregistré ne peut pas être fusionnée.');
    }

    const [tables] = await conn.query(
      'SELECT id FROM bar_tables WHERE id IN (?, ?) ORDER BY id FOR UPDATE',
      [sourceTableId, targetTableId]
    );
    if (tables.length !== 2) throw ApiError.badRequest('Une des tables sélectionnées n’existe plus.');

    const [sourceStockTransaction] = await conn.query(
      "SELECT id, montant FROM financial_transactions WHERE module = 'BAR' AND ref_flux_global = ? FOR UPDATE",
      [`BAR-ORDER-${sourceId}-STOCK`]
    );
    const [targetStockTransaction] = await conn.query(
      "SELECT id, montant FROM financial_transactions WHERE module = 'BAR' AND ref_flux_global = ? FOR UPDATE",
      [`BAR-ORDER-${targetId}-STOCK`]
    );

    await conn.query('UPDATE bar_order_items SET order_id = ? WHERE order_id = ?', [targetId, sourceId]);
    await conn.query('UPDATE bar_transactions SET order_id = ?, table_id = ? WHERE order_id = ?', [targetId, targetTableId, sourceId]);
    await conn.query(
      "UPDATE bar_stock_movements SET reference_id = ? WHERE source_module = 'VENTE_BAR' AND reference_id = ?",
      [targetId, sourceId]
    );
    await conn.query(
      "UPDATE stock_movements SET reference_id = ? WHERE source_module IN ('VENTE_BAR_FRIGO', 'RESTAURANT') AND reference_id = ?",
      [targetId, sourceId]
    );
    await conn.query(
      "UPDATE restaurant_ingredient_stock_movements SET reference_id = ? WHERE source_module = 'RESTAURANT' AND reference_id = ?",
      [targetId, sourceId]
    );

    if (sourceStockTransaction.length) {
      if (targetStockTransaction.length) {
        await conn.query('UPDATE financial_transactions SET montant = montant + ? WHERE id = ?', [sourceStockTransaction[0].montant, targetStockTransaction[0].id]);
        await conn.query('DELETE FROM financial_transactions WHERE id = ?', [sourceStockTransaction[0].id]);
      } else {
        await conn.query(
          "UPDATE financial_transactions SET reference_id = ?, ref_flux_global = ?, description = ? WHERE id = ?",
          [targetId, `BAR-ORDER-${targetId}-STOCK`, `Sortie de stock — commande bar #${targetId}`, sourceStockTransaction[0].id]
        );
      }
    }

    const statusRank = { EN_ATTENTE: 0, EN_PREPARATION: 1, PRETE: 2, SERVIE: 3 };
    const mergedStatus = statusRank[String(source.statut).toUpperCase()] < statusRank[String(target.statut).toUpperCase()]
      ? source.statut
      : target.statut;
    const sourceClient = String(source.client_name || '').trim();
    const targetClient = String(target.client_name || '').trim();
    const mergedClient = sourceClient && targetClient && sourceClient.toLowerCase() !== targetClient.toLowerCase()
      ? `${targetClient} / ${sourceClient}`.slice(0, 150)
      : targetClient || sourceClient || null;
    const guestCount = Number(source.nombre_personnes || 1) + Number(target.nombre_personnes || 1);
    const netTotal = Number(source.montant_total || 0) + Number(target.montant_total || 0);
    const [[itemsSubtotal]] = await conn.query(
      'SELECT COALESCE(SUM(quantite * prix), 0) AS subtotal FROM bar_order_items WHERE order_id = ?',
      [targetId]
    );
    const subtotal = Number(itemsSubtotal.subtotal || 0);
    const discountPercent = subtotal > 0
      ? Math.round((100 * (1 - netTotal / subtotal) + Number.EPSILON) * 100) / 100
      : 0;
    const total = calculateDiscountedOrderTotal(subtotal, discountPercent);
    const mergeNote = `Fusion de la commande #${sourceId} depuis la table #${sourceTableId}.`;
    const targetObservation = [target.observation, mergeNote].filter(Boolean).join('\n');
    const sourceObservation = [source.observation, `Fusionnée dans la commande #${targetId} (table #${targetTableId}).`].filter(Boolean).join('\n');

    await conn.query(
      'UPDATE bar_orders SET client_name = ?, nombre_personnes = ?, montant_total = ?, remise_globale_pourcentage = ?, statut = ?, observation = ? WHERE id = ?',
      [mergedClient, guestCount, total, discountPercent, mergedStatus, targetObservation, targetId]
    );
    await conn.query(
      "UPDATE bar_orders SET table_id = NULL, montant_total = 0, statut = 'ANNULEE', observation = ? WHERE id = ?",
      [sourceObservation, sourceId]
    );
    await conn.query('UPDATE bar_tables SET statut = "OCCUPEE" WHERE id = ?', [targetTableId]);
    await releaseBarTableIfFree(conn, sourceTableId, sourceId);

    return {
      source_order_id: sourceId,
      target_order_id: targetId,
      source_table_id: sourceTableId,
      target_table_id: targetTableId,
      montant_total: total,
      nombre_personnes: guestCount,
      statut: mergedStatus,
    };
  });
}

async function updateBarOrderItemStatus(itemId, statut, actor = null) {
  await ensureBarOrderTables();
  const role = String(actor?.role || '').toLowerCase();
  if (!['admin', 'super_admin', 'superadmin', 'super admin', 'caisse', 'caissier', 'barman'].includes(role)) {
    throw ApiError.forbidden('Le barman, la caisse ou l’administrateur peut mettre à jour la préparation et le service des articles.');
  }
  if (!['PRETE', 'SERVIE'].includes(String(statut).toUpperCase())) {
    throw ApiError.badRequest('Statut d’article invalide.');
  }
  return withTransaction(async (conn) => {
    const [[item]] = await conn.query(
      `SELECT i.id, i.order_id,
              GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS requires_preparation,
              i.statut_traitement, o.statut AS order_status
         FROM bar_order_items i
         JOIN bar_orders o ON o.id = i.order_id
         LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
        WHERE i.id = ? LIMIT 1 FOR UPDATE`,
      [itemId]
    );
    if (!item) throw ApiError.notFound('Article de commande Bar introuvable.');
    if (!['EN_PREPARATION', 'PRETE'].includes(String(item.order_status).toUpperCase())) {
      throw ApiError.conflict('Démarrez d’abord la commande avant de traiter ses articles.');
    }
    const requiresPreparation = Boolean(Number(item.requires_preparation));
    const currentItemStatus = String(item.statut_traitement || 'EN_ATTENTE').toUpperCase();
    if (statut === 'SERVIE' && requiresPreparation && currentItemStatus !== 'PRETE') {
      throw ApiError.conflict('Marquez d’abord cet article comme prêt.');
    }
    const actorId = Number(actor?.id_admin ?? actor?.id) || null;
    const timestampColumn = String(statut).toUpperCase() === 'PRETE' ? 'ready_at' : 'served_at';
    const actorColumn = String(statut).toUpperCase() === 'PRETE' ? 'ready_by' : 'served_by';
    await conn.query(`UPDATE bar_order_items SET statut_traitement = ?, ${timestampColumn} = NOW(), ${actorColumn} = ? WHERE id = ?`, [statut, actorId, item.id]);

    const [[summary]] = await conn.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) = 1 THEN 1 ELSE 0 END) AS prepared_count,
              SUM(CASE WHEN GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) = 1 AND COALESCE(i.statut_traitement, 'EN_ATTENTE') <> 'PRETE' THEN 1 ELSE 0 END) AS pending_preparation,
              SUM(CASE WHEN COALESCE(i.statut_traitement, 'EN_ATTENTE') <> 'SERVIE' THEN 1 ELSE 0 END) AS pending_service
         FROM bar_order_items i
         LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
        WHERE i.order_id = ?`,
      [item.order_id]
    );
    let nextOrderStatus = 'EN_PREPARATION';
    if (Number(summary.total || 0) > 0 && Number(summary.pending_service || 0) === 0) nextOrderStatus = 'SERVIE';
    else if (Number(summary.prepared_count || 0) > 0 && Number(summary.pending_preparation || 0) === 0) nextOrderStatus = 'PRETE';
    await conn.query('UPDATE bar_orders SET statut = ? WHERE id = ?', [nextOrderStatus, item.order_id]);
    return { order_id: Number(item.order_id), item_id: Number(item.id), item_status: statut, statut: nextOrderStatus };
  });
}

async function getBarKitchenOrders() {
  await ensureBarOrderTables();
  // The kitchen queue joins Restaurant products to read their preparation flag.
  // Ensure that schema before querying so the combined Restaurant/Bar endpoint
  // cannot race its first-time Restaurant schema initialization.
  await restaurantModel.ensureRestaurantSchema();
  const [rows] = await pool.query(
    `SELECT bo.id, bo.table_id, bo.client_name, bo.statut, bo.created_at,
            bo.observation, bo.created_by,
            u.nom AS creator_nom, u.prenom AS creator_prenom,
            bt.numero AS table_numero
       FROM bar_orders bo
       LEFT JOIN users u ON u.id_admin = bo.created_by
       LEFT JOIN bar_tables bt ON bt.id = bo.table_id
      WHERE bo.statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')
        AND EXISTS (SELECT 1 FROM bar_order_items i
                     LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
                     WHERE i.order_id = bo.id
                       AND (i.requires_preparation = 1 OR COALESCE(p.envoyer_en_cuisine, 0) = 1)
                       AND COALESCE(i.statut_traitement, 'EN_ATTENTE') <> 'PRETE')
      ORDER BY bo.created_at ASC, bo.id ASC`
  );
  if (!rows.length) return [];
  const [items] = await pool.query(
    `SELECT i.*, ru.nom AS ready_by_nom, ru.prenom AS ready_by_prenom,
            vu.nom AS served_by_nom, vu.prenom AS served_by_prenom,
            GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS kitchen_required
       FROM bar_order_items i
       LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
       LEFT JOIN users ru ON ru.id_admin = i.ready_by
       LEFT JOIN users vu ON vu.id_admin = i.served_by
      WHERE i.order_id IN (?)
        AND (i.requires_preparation = 1 OR COALESCE(p.envoyer_en_cuisine, 0) = 1)
      ORDER BY i.id ASC`,
    [rows.map((row) => row.id)]
  );
  const byOrder = new Map();
  for (const item of items) {
    const list = byOrder.get(Number(item.order_id)) || [];
    list.push({
      id: Number(item.id), product_id: item.source_product_id == null ? null : Number(item.source_product_id),
      product_nom: item.nom || 'Article', quantite: Number(item.quantite || 1),
      statut_cuisine: item.statut_traitement || 'EN_ATTENTE', source_module: 'BAR',
    });
    byOrder.set(Number(item.order_id), list);
  }
  return rows.map((order) => ({
    ...order, id: Number(order.id), source_module: 'BAR', statut: order.statut,
    creator_name: `${order.creator_prenom || ''} ${order.creator_nom || ''}`.trim() || 'Utilisateur inconnu',
    items: byOrder.get(Number(order.id)) || [],
  }));
}

async function markBarKitchenItemReady(itemId, actor = null) {
  await ensureBarOrderTables();
  await restaurantModel.ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    const [[item]] = await conn.query(
      `SELECT i.id, i.order_id,
              GREATEST(COALESCE(i.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS requires_preparation,
              i.statut_traitement, o.statut AS order_status
         FROM bar_order_items i JOIN bar_orders o ON o.id = i.order_id
         LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
        WHERE i.id = ? LIMIT 1 FOR UPDATE`, [itemId]
    );
    if (!item) throw ApiError.notFound('Article de cuisine introuvable.');
    if (!Boolean(Number(item.requires_preparation))) throw ApiError.forbidden('Cet article n’est pas destiné à la cuisine.');
    if (!['EN_ATTENTE', 'EN_PREPARATION', 'PRETE'].includes(String(item.order_status).toUpperCase())) {
      throw ApiError.conflict('Cette commande n’est plus en préparation.');
    }
    if (item.statut_traitement !== 'PRETE') {
      await conn.query("UPDATE bar_order_items SET statut_traitement = 'PRETE', ready_at = NOW(), ready_by = ? WHERE id = ?", [Number(actor?.id_admin ?? actor?.id) || null, item.id]);
    }
    const [[remaining]] = await conn.query(
      `SELECT COUNT(*) AS total
         FROM bar_order_items i
         LEFT JOIN products p ON p.id = i.source_product_id AND i.source_module = 'RESTAURANT'
        WHERE i.order_id = ?
          AND (i.requires_preparation = 1 OR COALESCE(p.envoyer_en_cuisine, 0) = 1)
          AND COALESCE(i.statut_traitement, 'EN_ATTENTE') <> 'PRETE'`,
      [item.order_id]
    );
    let status = String(item.order_status).toUpperCase();
    if (Number(remaining.total) === 0 && status === 'EN_PREPARATION') {
      await conn.query("UPDATE bar_orders SET statut = 'PRETE' WHERE id = ?", [item.order_id]);
      status = 'PRETE';
    }
    return { order_id: Number(item.order_id), item_id: Number(item.id), statut: status, already_ready: item.statut_traitement === 'PRETE' };
  });
}

async function updateBarOrderStatus(id, statut, moyenPaiement, actor = null) {
  await ensureBarOrderTables();
  if (statut === 'ANNULEE') {
    await stockModel.ensureBarStockMovementsSchema();
    await stockModel.ensureStockMovementsSchema();
    await ensureBarOrderPaymentSchema();
  }
  if (statut === 'ENCAISSEE') {
    throw ApiError.conflict('L’encaissement doit être enregistré avec ses montants et modes de paiement.');
  }
  const role = String(typeof actor === 'string' ? actor : actor?.role || '').toLowerCase();
  const actorUser = typeof actor === 'string' ? { role: actor } : actor;
  const isPreparationRole = canUserStartBarOrder(actorUser);
  const canMarkReady = canUserMarkBarOrderReady(typeof actor === 'string' ? { role: actor } : actor);
  const isServingRole = canUserServeBarOrder(typeof actor === 'string' ? { role: actor } : actor);
  const allowedTransitions = {
    EN_ATTENTE: 'EN_PREPARATION',
    EN_PREPARATION: 'PRETE',
    PRETE: 'SERVIE',
  };

  return withTransaction(async (conn) => {
    const [orders] = await conn.query(
      'SELECT id, table_id, statut, moyen_paiement, created_by FROM bar_orders WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!orders.length) return null;

    const currentStatus = String(orders[0].statut || '')
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (currentStatus === statut) {
      return { id: Number(id), statut, already_started: true };
    }
    // Another cashier/hostess may have started or advanced the same order
    // while this screen still showed it as pending. Treat a stale start click
    // as successful and let the client refresh the authoritative status.
    if (statut === 'EN_PREPARATION' && ['PRETE', 'SERVIE'].includes(currentStatus)) {
      return { id: Number(id), statut: currentStatus, already_started: true };
    }
    if (role && statut === 'EN_PREPARATION' && !isPreparationRole) {
      throw ApiError.forbidden('Votre rôle ne peut pas démarrer cette commande.');
    }
    if (role && statut === 'PRETE' && !canMarkReady) {
      throw ApiError.forbidden('Seule la préparation peut marquer une commande comme prête.');
    }
    if (role && statut === 'SERVIE' && !isServingRole) {
      throw ApiError.forbidden('Votre rôle ne peut pas marquer cette commande comme servie.');
    }
    if (currentStatus === 'EN_PREPARATION' && statut === 'SERVIE') {
      throw ApiError.badRequest('La commande doit d’abord être marquée comme prête avant de pouvoir être servie.');
    }
    if (statut === 'ANNULEE') {
      const [[paymentSummary]] = await conn.query(
        `SELECT COUNT(*) AS count
           FROM bar_order_payments payment
          WHERE payment.order_id = ?
            AND payment.montant > 0
            AND payment.reversal_of_payment_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM bar_order_payments reversal
               WHERE reversal.reversal_of_payment_id = payment.id
            )`,
        [id]
      );
      if (Number(paymentSummary.count) > 0) {
        throw ApiError.conflict('Cette commande a déjà été encaissée partiellement ; remboursez ou régularisez le paiement avant de l’annuler.');
      }
      if (['ENCAISSEE', 'CLOTUREE', 'ANNULEE'].includes(String(currentStatus).toUpperCase())) {
        throw ApiError.conflict('Cette commande ne peut plus être annulée.');
      }
      if (!canCancelBarOrder({
        ...orders[0],
        has_payments: Number(paymentSummary.count) > 0,
      }, typeof actor === 'string' ? { role: actor } : actor)) {
        throw ApiError.forbidden('Seule l’hôtesse propriétaire peut annuler une commande en attente ; le manager ou l’admin peut annuler toute commande impayée.');
      }

      const [orderItems] = await conn.query(
        'SELECT source_module, source_product_id, quantite FROM bar_order_items WHERE order_id = ?',
        [id]
      );
      await syncBarProductionIngredients(conn, id, orderItems, [], `Annulation commande Bar #${id}`);
      await syncRestaurantItems(conn, id, orderItems, [], `Annulation commande Bar #${id}`);
      await stockModel.restoreBarFridgeSales(conn, id);

      const [transactions] = await conn.query(
        `SELECT t.product_id, t.quantite FROM bar_transactions t
          WHERE t.order_id = ? AND NOT EXISTS (
            SELECT 1 FROM bar_order_items i WHERE i.order_id = t.order_id
              AND i.source_module = 'BAR' AND i.source_product_id = t.product_id
              AND i.fridge_stock_product_id IS NOT NULL
          )`,
        [id]
      );
      for (const transaction of transactions) {
        await stockModel.recordBarMovement({
          productId: Number(transaction.product_id),
          type: 'ENTREE',
          quantite: Number(transaction.quantite),
          sourceModule: 'ANNULATION_BAR',
          referenceId: Number(id),
          motif: `Retour de stock – commande Bar #${id} annulée`,
          conn,
        });
      }
      await stockModel.removeBarSaleMovements(conn, id);
      await conn.query("UPDATE bar_transactions SET statut = 'ANNULEE' WHERE order_id = ?", [id]);
      await conn.query(
        "DELETE FROM financial_transactions WHERE module = 'BAR' AND ref_flux_global = ?",
        [`BAR-ORDER-${id}-STOCK`]
      );
      await conn.query("UPDATE bar_orders SET statut = 'ANNULEE' WHERE id = ?", [id]);
      if (orders[0].table_id) {
        await releaseBarTableIfFree(conn, Number(orders[0].table_id), id);
      }
      return { id: Number(id), statut };
    }

    let expectedStatus = allowedTransitions[currentStatus];
    if (expectedStatus !== statut) {
      throw ApiError.badRequest('Transition de statut de commande invalide.');
    }

    if (statut === 'ENCAISSEE') {
      const paymentValue = moyenPaiement || orders[0].moyen_paiement || 'ESPECES';
      await conn.query('UPDATE bar_orders SET statut = ?, moyen_paiement = ?, paid_at = NOW(), paid_by = ? WHERE id = ?', [statut, paymentValue, Number(actorUser?.id_admin ?? actorUser?.id) || null, id]);
    } else if (statut === 'EN_PREPARATION') {
      await conn.query('UPDATE bar_orders SET statut = ?, started_at = NOW(), started_by = ? WHERE id = ?', [statut, Number(actorUser?.id_admin ?? actorUser?.id) || null, id]);
    } else {
      await conn.query('UPDATE bar_orders SET statut = ? WHERE id = ?', [statut, id]);
    }
    if (statut === 'ENCAISSEE') {
      await conn.query(
        "UPDATE bar_transactions SET statut = 'PAYEE' WHERE order_id = ?",
        [id]
      );

      const [[order]] = await conn.query(
        'SELECT montant_total, client_name FROM bar_orders WHERE id = ?',
        [id]
      );
      const [[existingTransaction]] = await conn.query(
        `SELECT id FROM financial_transactions
         WHERE module = 'BAR' AND ref_flux_global = ? LIMIT 1`,
        [`BAR-ORDER-${id}`]
      );
      if (!existingTransaction) {
        await conn.query(
          `INSERT INTO financial_transactions
             (module, type_flux, montant, reference_id, ref_flux_global, description, statut_sync, created_at)
           VALUES ('BAR', 'ENTREE', ?, ?, ?, ?, 'SYNCED', NOW())`,
          [order.montant_total, id, `BAR-ORDER-${id}`, `Encaissement commande bar #${id}`]
        );
      }
      if (orders[0].table_id) {
        await releaseBarTableIfFree(conn, Number(orders[0].table_id), id);
      }
    }
    return { id: Number(id), statut };
  });
}

async function closeAllBarOrders(orderIds = []) {
  await ensureBarOrderTables();
  await ensureBarTransactionsSchema();
  const [financialColumns] = await pool.query('SHOW COLUMNS FROM financial_transactions');
  const existingFinancialColumns = new Set(financialColumns.map((column) => column.Field));
  if (!existingFinancialColumns.has('cloturee')) {
    await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloturee TINYINT(1) NOT NULL DEFAULT 0 AFTER statut_sync');
  }
  if (!existingFinancialColumns.has('cloture_at')) {
    await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloture_at DATETIME NULL AFTER cloturee');
  }

  return withTransaction(async (conn) => {
    const targetIds = [...new Set(orderIds.map(Number))];
    if (targetIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      throw ApiError.badRequest('La liste des commandes à clôturer est invalide.');
    }
    if (targetIds.length > 0) {
      const [orders] = await conn.query(
        'SELECT id, statut FROM bar_orders WHERE id IN (?) FOR UPDATE',
        [targetIds]
      );
      if (orders.length !== targetIds.length || orders.some((order) => !['ENCAISSEE', 'CLOTUREE'].includes(String(order.statut).toUpperCase()))) {
        throw ApiError.conflict('Toutes les commandes ordinaires doivent être encaissées avant la clôture de la caisse.');
      }
    }
    if (targetIds.length > 0) {
      await conn.query("UPDATE bar_orders SET statut = 'CLOTUREE', cloture_at = NOW() WHERE id IN (?) AND statut = 'ENCAISSEE'", [targetIds]);
      // Reset the active Bar cash register totals while preserving the closed
      // movements for the financial history and global reports.
      await conn.query(
        `UPDATE financial_transactions
            SET cloturee = 1, cloture_at = NOW()
          WHERE UPPER(COALESCE(module, '')) = 'BAR'
            AND reference_id IN (?)
            AND (cloturee = 0 OR cloturee IS NULL)`,
        [targetIds]
      );
    } else {
      await conn.query(
        `UPDATE financial_transactions
            SET cloturee = 1, cloture_at = NOW()
          WHERE UPPER(COALESCE(module, '')) = 'BAR'
            AND (cloturee = 0 OR cloturee IS NULL)`
      );
    }
    await conn.query(
      `UPDATE bar_orders
          SET statut = 'CLOTUREE', cloture_at = NOW()
        WHERE (
          UPPER(COALESCE(observation, '')) = 'CHAMBRE'
          OR hotel_reservation_id IS NOT NULL
          OR room_id IS NOT NULL
          OR UPPER(COALESCE(observation, '')) LIKE 'CASINO%'
        )
        AND statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')`
    );
    return { closed_orders: targetIds.length, archived: true };
  });
}
module.exports = {
  ensureBarOrderTables,
  listBarOrders,
  listBarHistory,
  listBarHistoryExclusions,
  hideBarHistoryEntry,
  createBarOrder,
  getActiveBarOrderByTable,
  appendItemsToActiveBarOrder,
  updateBarOrder,
  deleteBarOrder,
  deleteBarOrderItem,
  mergeBarOrders,
  updateBarOrderStatus,
  updateBarOrderItemStatus,
  getBarKitchenOrders,
  markBarKitchenItemReady,
  closeAllBarOrders,
};
