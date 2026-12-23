// models/restaurantModel.js
const { pool, withTransaction } = require('../config/db');
const { createCrudModel } = require('./crudFactory');
const stockModel = require('./stockModel');
const { convertQuantity } = require('../utils/unitConversion');
const ApiError = require('../utils/ApiError');
const { ensureActiveReportStateTable, clearActiveReportState } = require('./activeReportState.model');
const {
  canModifyRestaurantOrderMetadata,
  isEditableRestaurantOrderStatus,
} = require('../utils/restaurantOrderAccess');
const {
  normalizeDiscountedItem,
  normalizeOrderDiscountPercent,
  calculateDiscountedOrderTotal,
  canManageOrderDiscount,
} = require('../utils/orderItemDiscount');

let restaurantSchemaReady;
let standardRestaurantTablesReady;

// Older installations used the generic orders/payments tables before the
// restaurant columns were introduced. Make the restaurant API self-healing so
// order creation/payment does not fail with "unknown column" errors.
async function ensureRestaurantSchema() {
  if (!restaurantSchemaReady) {
    restaurantSchemaReady = (async () => {
      const [productColumns] = await pool.query('SHOW COLUMNS FROM products');
      if (!productColumns.some((column) => column.Field === 'archived_at')) {
        await pool.query('ALTER TABLE products ADD COLUMN archived_at DATETIME NULL DEFAULT NULL');
      }
      if (!productColumns.some((column) => column.Field === 'afficher_dans_bar')) {
        throw new Error(
          'La migration Database/migrations/20261112_restaurant_products_bar_visibility.sql doit être appliquée avant d’utiliser le module Restaurant.'
        );
      }
      if (!productColumns.some((column) => column.Field === 'envoyer_en_cuisine')) {
        await pool.query('ALTER TABLE products ADD COLUMN envoyer_en_cuisine TINYINT(1) NOT NULL DEFAULT 0');
      }

      const [barProductColumns] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'unite_consommation'");
      if (!barProductColumns.length) {
        await pool.query('ALTER TABLE bar_products ADD COLUMN unite_consommation VARCHAR(50) NULL AFTER categorie');
      }

      await stockModel.ensureBarStockMovementsSchema();
      await stockModel.ensureStockMovementsSchema();

      const [orderColumns] = await pool.query('SHOW COLUMNS FROM orders');
      if (!orderColumns.some((column) => column.Field === 'table_id')) {
        await pool.query('ALTER TABLE orders ADD COLUMN table_id BIGINT UNSIGNED NULL AFTER client_id');
      }
      if (!orderColumns.some((column) => column.Field === 'created_by')) {
        await pool.query('ALTER TABLE orders ADD COLUMN created_by BIGINT UNSIGNED NULL AFTER montant_total');
        await pool.query('ALTER TABLE orders ADD KEY idx_orders_created_by (created_by)');
      }
      if (!orderColumns.some((column) => column.Field === 'moyen_paiement_prevu')) {
        await pool.query("ALTER TABLE orders ADD COLUMN moyen_paiement_prevu VARCHAR(30) NULL AFTER montant_total");
      }
      if (!orderColumns.some((column) => column.Field === 'remise_globale_pourcentage')) {
        await pool.query('ALTER TABLE orders ADD COLUMN remise_globale_pourcentage DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER montant_total');
      }

      if (!orderColumns.some((column) => column.Field === 'cloturee')) {
        await pool.query('ALTER TABLE orders ADD COLUMN cloturee TINYINT(1) NOT NULL DEFAULT 0 AFTER statut');
      }
      if (!orderColumns.some((column) => column.Field === 'cloture_at')) {
        await pool.query('ALTER TABLE orders ADD COLUMN cloture_at DATETIME NULL AFTER cloturee');
      }

      const [paymentColumns] = await pool.query('SHOW COLUMNS FROM payments');
      if (!paymentColumns.some((column) => column.Field === 'order_id')) {
        await pool.query('ALTER TABLE payments ADD COLUMN order_id BIGINT UNSIGNED NULL AFTER id');
      }
      if (!paymentColumns.some((column) => column.Field === 'date_paiement')) {
        await pool.query('ALTER TABLE payments ADD COLUMN date_paiement DATETIME NULL AFTER moyen_paiement');
      }
      const paymentAuditColumns = [
        ['created_by', 'BIGINT UNSIGNED NULL'],
        ['cashier_session_id', 'BIGINT UNSIGNED NULL'],
        ['payment_group_id', 'BIGINT UNSIGNED NULL'],
        ['reversal_of_payment_id', 'BIGINT UNSIGNED NULL'],
        ['correction_of_payment_id', 'BIGINT UNSIGNED NULL'],
        ['correction_reason', 'VARCHAR(500) NULL'],
        ['credit_person', 'VARCHAR(255) NULL'],
      ];
      for (const [name, definition] of paymentAuditColumns) {
        if (!paymentColumns.some((column) => column.Field === name)) {
          await pool.query(`ALTER TABLE payments ADD COLUMN ${name} ${definition}`);
        }
      }

      const [ftColumns] = await pool.query('SHOW COLUMNS FROM financial_transactions');
      if (!ftColumns.some((column) => column.Field === 'cloturee')) {
        await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloturee TINYINT(1) NOT NULL DEFAULT 0 AFTER statut_sync');
      }
      if (!ftColumns.some((column) => column.Field === 'cloture_at')) {
        await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloture_at DATETIME NULL AFTER cloturee');
      }

      // Add notes column to orders for additional information
      if (!orderColumns.some((column) => column.Field === 'notes')) {
        await pool.query('ALTER TABLE orders ADD COLUMN notes TEXT NULL AFTER cloture_at');
      }
      if (!orderColumns.some((column) => column.Field === 'location_type')) {
        await pool.query('ALTER TABLE orders ADD COLUMN location_type VARCHAR(50) NULL AFTER notes');
      }
      if (!orderColumns.some((column) => column.Field === 'special_person_name')) {
        await pool.query('ALTER TABLE orders ADD COLUMN special_person_name VARCHAR(255) NULL AFTER location_type');
      }
      if (!orderColumns.some((column) => column.Field === 'hotel_reservation_id')) {
        await pool.query('ALTER TABLE orders ADD COLUMN hotel_reservation_id BIGINT UNSIGNED NULL AFTER special_person_name');
      }
      if (!orderColumns.some((column) => column.Field === 'room_id')) {
        await pool.query('ALTER TABLE orders ADD COLUMN room_id BIGINT UNSIGNED NULL AFTER hotel_reservation_id');
      }

      // Marque les commandes dont les ingrédients ont été sortis du stock (les anciennes
      // commandes, jamais déduites, ne doivent rien remettre en stock à l'annulation).
      if (!orderColumns.some((column) => column.Field === 'stock_deducted_at')) {
        await pool.query('ALTER TABLE orders ADD COLUMN stock_deducted_at DATETIME NULL');
      }
      if (!orderColumns.some((column) => column.Field === 'order_ingredients_deducted')) {
        await pool.query('ALTER TABLE orders ADD COLUMN order_ingredients_deducted TINYINT(1) NOT NULL DEFAULT 1');
      }
      for (const [name, definition] of [['started_at', 'DATETIME NULL'], ['started_by', 'BIGINT UNSIGNED NULL'], ['paid_at', 'DATETIME NULL'], ['paid_by', 'BIGINT UNSIGNED NULL']]) {
        if (!orderColumns.some((column) => column.Field === name)) await pool.query(`ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
      }

      // Add cuisson column to order_items for cooking level customization
      const [orderItemColumns] = await pool.query('SHOW COLUMNS FROM order_items');
      const cuissonColumn = orderItemColumns.find((column) => column.Field === 'cuisson');
      if (!cuissonColumn) {
        await pool.query('ALTER TABLE order_items ADD COLUMN cuisson VARCHAR(255) NULL AFTER prix_unitaire');
      } else {
        const currentCuissonLength = /^varchar\((\d+)\)$/i.exec(String(cuissonColumn.Type || ''))?.[1];
        if (currentCuissonLength && Number(currentCuissonLength) < 255) {
          await pool.query('ALTER TABLE order_items MODIFY COLUMN cuisson VARCHAR(255) NULL');
        }
      }
      if (!orderItemColumns.some((column) => column.Field === 'consommation')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN consommation TEXT NULL AFTER cuisson');
      }
      if (!orderItemColumns.some((column) => column.Field === 'prix_catalogue')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN prix_catalogue DECIMAL(10,2) NULL AFTER prix_unitaire');
        await pool.query('UPDATE order_items SET prix_catalogue = prix_unitaire WHERE prix_catalogue IS NULL');
      }
      if (!orderItemColumns.some((column) => column.Field === 'remise_pourcentage')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN remise_pourcentage DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER prix_catalogue');
      }
      if (!orderItemColumns.some((column) => column.Field === 'source_module')) {
        await pool.query("ALTER TABLE order_items ADD COLUMN source_module VARCHAR(20) NOT NULL DEFAULT 'RESTAURANT' AFTER cuisson");
      }
      if (!orderItemColumns.some((column) => column.Field === 'source_product_id')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN source_product_id BIGINT UNSIGNED NULL AFTER source_module');
      }
      if (!orderItemColumns.some((column) => column.Field === 'product_nom')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN product_nom VARCHAR(150) NULL AFTER source_product_id');
      }
      if (!orderItemColumns.some((column) => column.Field === 'statut_cuisine')) {
        await pool.query("ALTER TABLE order_items ADD COLUMN statut_cuisine VARCHAR(20) NOT NULL DEFAULT 'EN_ATTENTE'");
      }
      if (!orderItemColumns.some((column) => column.Field === 'is_addition')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN is_addition TINYINT(1) NOT NULL DEFAULT 0');
      }
      if (!orderItemColumns.some((column) => column.Field === 'statut_service')) {
        await pool.query("ALTER TABLE order_items ADD COLUMN statut_service VARCHAR(20) NOT NULL DEFAULT 'EN_ATTENTE'");
      }
      if (!orderItemColumns.some((column) => column.Field === 'requires_preparation')) {
        await pool.query('ALTER TABLE order_items ADD COLUMN requires_preparation TINYINT(1) NOT NULL DEFAULT 0');
      }
      for (const [name, definition] of [['ready_at', 'DATETIME NULL'], ['ready_by', 'BIGINT UNSIGNED NULL'], ['served_at', 'DATETIME NULL'], ['served_by', 'BIGINT UNSIGNED NULL']]) {
        if (!orderItemColumns.some((column) => column.Field === name)) await pool.query(`ALTER TABLE order_items ADD COLUMN ${name} ${definition}`);
      }

      const [recipeItemColumns] = await pool.query('SHOW COLUMNS FROM recipe_items');
      if (!recipeItemColumns.some((column) => column.Field === 'unite')) {
        await pool.query('ALTER TABLE recipe_items ADD COLUMN unite VARCHAR(50) NULL AFTER quantite');
      }

      await pool.query(
        `CREATE TABLE IF NOT EXISTS restaurant_ingredients (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          nom VARCHAR(150) NOT NULL,
          unite VARCHAR(50) NOT NULL,
          prix_achat DECIMAL(15,2) NOT NULL DEFAULT 0,
          actif TINYINT(1) NOT NULL DEFAULT 1,
          legacy_product_id BIGINT UNSIGNED NULL,
          stock_item_type VARCHAR(20) NULL,
          stock_item_id BIGINT UNSIGNED NULL,
          stock_location_id BIGINT UNSIGNED NULL,
          created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_restaurant_ingredients_legacy_product (legacy_product_id),
          KEY idx_restaurant_ingredients_nom (nom)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`
      );
      const [ingredientColumns] = await pool.query('SHOW COLUMNS FROM restaurant_ingredients');
      for (const [name, definition] of [
        ['stock_item_type', 'VARCHAR(20) NULL'],
        ['stock_item_id', 'BIGINT UNSIGNED NULL'],
        ['stock_location_id', 'BIGINT UNSIGNED NULL'],
      ]) {
        if (!ingredientColumns.some((column) => column.Field === name)) {
          await pool.query(`ALTER TABLE restaurant_ingredients ADD COLUMN ${name} ${definition}`);
        }
      }
      const [ingredientIndexes] = await pool.query('SHOW INDEX FROM restaurant_ingredients');
      if (!ingredientIndexes.some((index) => index.Key_name === 'uq_restaurant_ingredient_stock_source')) {
        await pool.query(
          'ALTER TABLE restaurant_ingredients ADD UNIQUE KEY uq_restaurant_ingredient_stock_source (stock_item_type, stock_item_id, stock_location_id)'
        );
      }
      await pool.query(
        `CREATE TABLE IF NOT EXISTS restaurant_ingredient_stocks (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          ingredient_id BIGINT UNSIGNED NOT NULL,
          location_id BIGINT UNSIGNED NOT NULL,
          quantite DECIMAL(15,3) NOT NULL DEFAULT 0,
          PRIMARY KEY (id),
          UNIQUE KEY uq_restaurant_ingredient_stock_location (ingredient_id, location_id),
          CONSTRAINT fk_restaurant_ingredient_stock_ingredient
            FOREIGN KEY (ingredient_id) REFERENCES restaurant_ingredients (id),
          CONSTRAINT fk_restaurant_ingredient_stock_location
            FOREIGN KEY (location_id) REFERENCES stock_locations (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`
      );
      await pool.query(
        `CREATE TABLE IF NOT EXISTS restaurant_ingredient_stock_movements (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          ingredient_id BIGINT UNSIGNED NOT NULL,
          location_id BIGINT UNSIGNED NOT NULL,
          type_mouvement VARCHAR(20) NOT NULL,
          quantite DECIMAL(15,3) NOT NULL,
          source_module VARCHAR(50) NULL,
          reference_id BIGINT UNSIGNED NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          stock_after DECIMAL(15,3) NULL,
          motif VARCHAR(255) NULL,
          user_id BIGINT UNSIGNED NULL,
          legacy_movement_id BIGINT UNSIGNED NULL,
          PRIMARY KEY (id),
          UNIQUE KEY uq_restaurant_ingredient_legacy_movement (legacy_movement_id),
          KEY idx_restaurant_ingredient_movement_date (ingredient_id, created_at),
          CONSTRAINT fk_restaurant_ingredient_movement_ingredient
            FOREIGN KEY (ingredient_id) REFERENCES restaurant_ingredients (id),
          CONSTRAINT fk_restaurant_ingredient_movement_location
            FOREIGN KEY (location_id) REFERENCES stock_locations (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`
      );

      const [recipeForeignKeys] = await pool.query(
        `SELECT CONSTRAINT_NAME, REFERENCED_TABLE_NAME
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'recipe_items'
            AND COLUMN_NAME = 'ingredient_id'
            AND REFERENCED_TABLE_NAME IS NOT NULL`
      );
      const recipesUseDedicatedIngredients = recipeForeignKeys.some(
        (key) => key.REFERENCED_TABLE_NAME === 'restaurant_ingredients'
      );

      if (!recipesUseDedicatedIngredients) {
        await pool.query(
          `INSERT IGNORE INTO restaurant_ingredients (nom, unite, prix_achat, actif, legacy_product_id)
           SELECT p.nom, COALESCE(NULLIF(p.unite, ''), 'PIECE'), COALESCE(p.prix_achat, 0), p.actif, p.id
             FROM products p
            WHERE p.type_produit = 'MATIERE_PREMIERE'
              AND (p.source_module = 'RESTAURANT'
                   OR EXISTS (SELECT 1 FROM recipe_items ri WHERE ri.ingredient_id = p.id))`
        );
        await pool.query(
          `INSERT IGNORE INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite)
           SELECT i.id, s.location_id, s.quantite
             FROM restaurant_ingredients i
             JOIN stocks s ON s.product_id = i.legacy_product_id
            WHERE i.legacy_product_id IS NOT NULL`
        );
        await pool.query(
          `INSERT IGNORE INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite)
           SELECT DISTINCT i.id, 2, 0
             FROM restaurant_ingredients i
             JOIN recipe_items ri ON ri.ingredient_id = i.legacy_product_id
            WHERE i.legacy_product_id IS NOT NULL`
        );
        await pool.query(
          `INSERT IGNORE INTO restaurant_ingredient_stock_movements
             (ingredient_id, location_id, type_mouvement, quantite, source_module,
              reference_id, created_at, stock_after, motif, user_id, legacy_movement_id)
           SELECT i.id, m.location_id, m.type_mouvement, m.quantite, m.source_module,
                  m.reference_id, m.created_at, m.stock_after, m.motif, m.user_id, m.id
             FROM restaurant_ingredients i
             JOIN stock_movements m ON m.product_id = i.legacy_product_id
            WHERE i.legacy_product_id IS NOT NULL`
        );
        // La clé vers `products` doit tomber avant la réécriture des ids, sinon
        // les nouveaux ids restaurant_ingredients sont refusés par l'ancienne FK.
        for (const key of recipeForeignKeys) {
          const constraintName = String(key.CONSTRAINT_NAME).replace(/`/g, '``');
          await pool.query(`ALTER TABLE recipe_items DROP FOREIGN KEY \`${constraintName}\``);
        }
        await pool.query(
          `UPDATE recipe_items ri
           JOIN restaurant_ingredients i ON i.legacy_product_id = ri.ingredient_id
              SET ri.ingredient_id = i.id`
        );
        await pool.query(
          `ALTER TABLE recipe_items
           ADD CONSTRAINT fk_recipe_items_restaurant_ingredient
           FOREIGN KEY (ingredient_id) REFERENCES restaurant_ingredients (id)`
        );
      }

      await pool.query(
        `UPDATE products p
         JOIN restaurant_ingredients i ON i.legacy_product_id = p.id
            SET p.actif = 0`
      );
    })().catch((error) => {
      restaurantSchemaReady = undefined;
      throw error;
    });
  }
  return restaurantSchemaReady;
}

const TablesRestaurant = createCrudModel({
  table: 'tables_restaurant', pk: 'id',
  fields: ['numero', 'capacite', 'statut'],
  sortable: ['id', 'numero', 'statut'],
});

const tablesRestaurantFindAll = TablesRestaurant.findAll;
function getMissingStandardRestaurantTableNumbers(existingTables) {
  const existingNumbers = new Set(existingTables
    .map((table) => String(table.numero ?? '').trim().toUpperCase().replace(/^TB?\s*/, ''))
    .filter((numero) => /^\d+$/.test(numero))
    .map(Number));
  return Array.from({ length: 16 }, (_, index) => index + 1)
    .filter((number) => !existingNumbers.has(number));
}

async function ensureStandardRestaurantTables() {
  if (!standardRestaurantTablesReady) {
    standardRestaurantTablesReady = (async () => {
      const [existingTables] = await pool.query('SELECT id, numero FROM tables_restaurant');
      const missingTables = getMissingStandardRestaurantTableNumbers(existingTables)
        .map((number) => [String(number), 4, 'LIBRE']);
      if (missingTables.length) {
        await pool.query(
          'INSERT INTO tables_restaurant (numero, capacite, statut) VALUES ?',
          [missingTables]
        );
      }
    })().catch((error) => {
      standardRestaurantTablesReady = undefined;
      throw error;
    });
  }
  return standardRestaurantTablesReady;
}

TablesRestaurant.findAll = async function(options) {
  await ensureStandardRestaurantTables();
  await pool.query(`
    UPDATE tables_restaurant tr
       SET tr.statut = CASE
         WHEN EXISTS (
           SELECT 1 FROM orders o
            WHERE o.table_id = tr.id
              AND o.source_module = 'RESTAURANT'
              AND o.statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')
         ) THEN 'OCCUPEE'
         ELSE 'LIBRE'
       END
  `);
  return tablesRestaurantFindAll.call(this, options);
};

// `orders` est une table générique partagée entre modules (source_module)
const Orders = createCrudModel({
  table: 'orders', pk: 'id',
  fields: ['client_id', 'table_id', 'source_module', 'montant_total', 'statut', 'created_at', 'notes'],
  sortable: ['id', 'created_at', 'montant_total', 'statut'],
});

const ordersFindAll = Orders.findAll;
const ordersCount = Orders.count;
const ordersFindById = Orders.findById;
const ordersCreate = Orders.create;
const ordersUpdate = Orders.update;

function restaurantOrderScope(whereSql = '') {
  const trimmed = String(whereSql || '').trim();
  if (!trimmed) return "WHERE source_module = 'RESTAURANT'";
  if (trimmed.toUpperCase().startsWith('WHERE')) return `${trimmed} AND source_module = 'RESTAURANT'`;
  return `source_module = 'RESTAURANT' AND (${trimmed})`;
}

function openRestaurantOrdersWhere(whereSql = '') {
  const trimmed = String(whereSql || '').trim();
  const activePredicate = '(cloturee = 0 OR cloturee IS NULL)';
  if (!trimmed) return `WHERE ${activePredicate}`;
  if (trimmed.toUpperCase().startsWith('WHERE')) {
    return trimmed.replace(/^WHERE/i, `WHERE ${activePredicate} AND (`) + ')';
  }
  return `${activePredicate} AND (${trimmed})`;
}

const OrderItems = createCrudModel({
  table: 'order_items', pk: 'id',
  fields: ['order_id', 'product_id', 'quantite', 'prix_unitaire', 'cuisson', 'consommation', 'statut_cuisine'],
  sortable: ['id'],
});

// --- Stock des ingrédients ---------------------------------------------------
// Une commande sort du stock du restaurant pour les plats suivis en stock et
// pour chacun des ingrédients de leur recette.
const RESTAURANT_LOCATION_ID = 2;
const DISH_CATEGORIES_WITHOUT_STOCK = new Set([
  'accompagnements', 'desserts', 'duo del pasta', 'pizza', 'plat du jour', 'plats', 'tapas',
]);

function isDishWithoutFinishedStock(product) {
  const category = String(product?.category_key || '').trim().toLowerCase();
  if (DISH_CATEGORIES_WITHOUT_STOCK.has(category)) return true;

  const sourceModule = String(product?.source_module || '').trim().toUpperCase();
  return String(product?.type_produit || '').trim().toUpperCase() === 'PRODUIT_FINI'
    && sourceModule === 'RESTAURANT'
    && !['production', 'consommation 8cl'].includes(category);
}

function getOrderItemIdentity(item) {
  const sourceModule = String(item.source_module || 'RESTAURANT').toUpperCase();
  const productId = sourceModule === 'BAR'
    ? Number(item.source_product_id ?? item.product_id)
    : Number(item.product_id ?? item.source_product_id);
  return [
    sourceModule,
    productId,
    String(item.cuisson || '').trim().toLowerCase(),
  ].join(':');
}

async function insertRestaurantOrderItems(conn, orderId, items, previousItems = []) {
  const productIds = [...new Set(items
    .filter((item) => String(item.source_module || 'RESTAURANT').toUpperCase() !== 'BAR')
    .map((item) => Number(item.product_id))
    .filter(Number.isSafeInteger))];
  const [products] = productIds.length
    ? await conn.query('SELECT id, envoyer_en_cuisine FROM products WHERE id IN (?)', [productIds])
    : [[]];
  const kitchenFlagByProductId = new Map(products.map((product) => [
    Number(product.id),
    Boolean(Number(product.envoyer_en_cuisine)),
  ]));
  const previousItemsByIdentity = new Map();
  for (const previousItem of previousItems) {
    const key = getOrderItemIdentity(previousItem);
    const rows = previousItemsByIdentity.get(key) || [];
    rows.push({
      quantity: Number(previousItem.quantite || 0),
      kitchenRequired: Boolean(Number(previousItem.envoyer_en_cuisine)),
      kitchenStatus: previousItem.statut_cuisine === 'PRETE' ? 'PRETE' : 'EN_ATTENTE',
      serviceStatus: previousItem.statut_service || 'EN_ATTENTE',
    });
    previousItemsByIdentity.set(key, rows);
  }

  let pendingKitchenItems = 0;
  for (const item of items) {
    const sourceModule = String(item.source_module || 'RESTAURANT').toUpperCase();
    const productId = Number(item.product_id);
    const envoyerEnCuisine = sourceModule !== 'BAR' && kitchenFlagByProductId.get(productId) === true;
    const previousRows = previousItemsByIdentity.get(getOrderItemIdentity(item)) || [];
    let remainingQuantity = Number(item.quantite || 0);
    while (remainingQuantity > 0) {
      const previous = previousRows[0];
      const quantity = previous ? Math.min(remainingQuantity, previous.quantity) : remainingQuantity;
      const statutCuisine = envoyerEnCuisine
        ? previous?.kitchenRequired ? previous.kitchenStatus : 'EN_ATTENTE'
        : 'EN_ATTENTE';
      if (envoyerEnCuisine && statutCuisine !== 'PRETE') pendingKitchenItems += 1;
      await conn.query(
        `INSERT INTO order_items
          (order_id, product_id, quantite, prix_unitaire, prix_catalogue, remise_pourcentage, cuisson, consommation, source_module, source_product_id,
           product_nom, statut_cuisine, is_addition, statut_service, requires_preparation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          sourceModule === 'BAR' ? null : item.product_id,
          quantity,
          item.prix_unitaire,
          item.prix_catalogue ?? item.prix_unitaire,
          item.remise_pourcentage || 0,
          item.cuisson || null,
          item.consommation || null,
          sourceModule,
          sourceModule === 'BAR' ? item.source_product_id : null,
          item.nom || null,
          statutCuisine,
          Number(previousItems.length > 0 && previousRows.length === 0),
          previous?.serviceStatus || 'EN_ATTENTE',
          Number(envoyerEnCuisine),
        ]
      );
      remainingQuantity -= quantity;
      if (previous) {
        previous.quantity -= quantity;
        if (previous.quantity === 0) previousRows.shift();
      }
    }
  }
  return pendingKitchenItems;
}

// Calcule le stock des produits et, pour les commandes historiques, des ingrédients de recette.
async function ingredientNeeds(conn, items, {
  includeProductStock = true,
  includeRecipeIngredients = true,
  includeProductionRecipes = true,
  includePlatDuJourRecipes = true,
  ingredientDetails,
} = {}) {
  const needs = new Map();
  const addProduct = (productId, qty, stockLocationId, productName, productUnit) => {
    const key = `product:${productId}`;
    needs.set(key, (needs.get(key) || 0) + qty);
    if (ingredientDetails) {
      const detail = ingredientDetails.get(key) || {
        ingredient_id: productId,
        itemKey: key,
        stock_item_type: 'PRODUCT',
        stock_item_id: productId,
        stock_location_id: stockLocationId || RESTAURANT_LOCATION_ID,
        nom: productName || `Article #${productId}`,
        unite: productUnit || '',
        requis: 0,
        articles: [],
      };
      detail.requis += qty;
      ingredientDetails.set(key, detail);
    }
  };
  for (const item of items) {
    const productId = Number(item.product_id);
    const quantity = Number(item.quantite);
    if (!productId || !(quantity > 0)) continue;
    if (includeProductStock) {
      const [[productStock]] = await conn.query(
        `SELECT p.type_produit, p.source_module, p.nom, p.unite,
                LOWER(TRIM(COALESCE(c.nom, ''))) AS category_key,
                s.id AS stock_id, s.location_id AS stock_location_id, s.quantite AS stock_quantity,
                EXISTS(SELECT 1 FROM recipes r WHERE r.product_id = p.id) AS has_recipe
           FROM products p
           LEFT JOIN stocks s ON s.product_id = p.id AND s.location_id IN (2, 9, 11, 12)
           LEFT JOIN categories c ON c.id = p.category_id
          WHERE p.id = ?
          ORDER BY CASE WHEN s.location_id IN (2, 9, 11, 12) AND s.quantite >= ? THEN 0 ELSE 1 END,
                   CASE WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour' AND s.location_id = 9 THEN 0
                        WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour' AND s.location_id = 12 THEN 1
                        WHEN s.location_id = 2 THEN 2 WHEN s.location_id = 11 THEN 3
                        WHEN s.location_id = 12 AND LOWER(TRIM(COALESCE(c.nom, ''))) = 'production' THEN 4
                        ELSE 5 END,
                   CASE WHEN s.quantite > 0 THEN 0 ELSE 1 END,
                   s.quantite DESC
          LIMIT 1`,
        [productId, quantity]
      );
      // Les plats sont suivis par leurs ingrédients, pas par un stock de produit fini.
      if (productStock?.category_key === 'production'
        || ([2, 11].includes(Number(productStock?.stock_location_id))
          && !isDishWithoutFinishedStock(productStock)
          && Number(productStock?.has_recipe) !== 1)) {
        addProduct(productId, quantity, productStock?.stock_location_id, productStock?.nom, productStock?.unite);
      }
    }

    if (!includeRecipeIngredients) continue;
    const [recipeItems] = await conn.query(
      `SELECT ri.ingredient_id, ri.quantite, ri.unite AS recipe_unite,
              i.nom AS ingredient_nom, i.unite AS stock_unite, p.nom AS product_nom,
              i.stock_item_type, i.stock_item_id, i.stock_location_id,
              sp.unite AS source_product_unit, bs.unite AS source_bar_unit, si.unite AS source_ingredient_unit
         FROM recipes r
         JOIN recipe_items ri ON ri.recipe_id = r.id
         JOIN restaurant_ingredients i ON i.id = ri.ingredient_id
         JOIN products p ON p.id = r.product_id
         LEFT JOIN categories pc ON pc.id = p.category_id
         LEFT JOIN products sp ON i.stock_item_type = 'PRODUCT' AND sp.id = i.stock_item_id
         LEFT JOIN bar_products bp ON i.stock_item_type = 'BAR_PRODUCT' AND bp.id = i.stock_item_id
         LEFT JOIN bar_stock bs ON bs.product_id = bp.id
         LEFT JOIN restaurant_ingredients si ON i.stock_item_type = 'INGREDIENT' AND si.id = i.stock_item_id
        WHERE r.product_id = ?
          AND (? = 1 OR COALESCE(pc.nom, '') <> 'Production')
          AND (? = 1 OR LOWER(TRIM(COALESCE(pc.nom, ''))) <> 'plat du jour')`,
      [productId, includeProductionRecipes ? 1 : 0, includePlatDuJourRecipes ? 1 : 0]
    );
    if (recipeItems.length) {
      recipeItems.forEach((ri) => {
        const recipeQuantity = Number(ri.quantite);
        const sourceType = ri.stock_item_type || 'INGREDIENT';
        const sourceId = Number(ri.stock_item_id || ri.ingredient_id);
        const sourceLocationId = Number(ri.stock_location_id || RESTAURANT_LOCATION_ID);
        if ([6, 7].includes(sourceLocationId)) {
          throw ApiError.conflict(`L'ingrédient « ${ri.ingredient_nom} » est encore au dépôt principal. Transférez-le vers un service avant la vente.`);
        }
        const stockUnit = ri.source_product_unit || ri.source_bar_unit || ri.source_ingredient_unit || ri.stock_unite;
        const stockQuantity = convertQuantity(recipeQuantity, ri.recipe_unite || stockUnit, stockUnit);
        const ingredientId = Number(ri.ingredient_id);
        const key = `recipe:${sourceType}:${sourceId}:${sourceLocationId}`;
        const quantityInStockUnit = (stockQuantity ?? recipeQuantity) * quantity;
        needs.set(key, (needs.get(key) || 0) + quantityInStockUnit);
        if (ingredientDetails) {
          const detail = ingredientDetails.get(key) || {
            ingredient_id: ingredientId,
            itemKey: key,
            stock_item_type: sourceType,
            stock_item_id: sourceId,
            stock_location_id: sourceLocationId,
            nom: ri.ingredient_nom || `Ingrédient #${ingredientId}`,
            unite: stockUnit,
            requis: 0,
            articles: [],
          };
          detail.requis += quantityInStockUnit;
          const article = detail.articles.find((entry) => entry.product_id === productId);
          if (article) {
            article.quantite += quantityInStockUnit;
          } else {
            detail.articles.push({
              product_id: productId,
              nom: ri.product_nom || item.nom || `Article #${productId}`,
              quantite: quantityInStockUnit,
              unite: stockUnit,
            });
          }
          ingredientDetails.set(key, detail);
        }
      });
    }
  }
  return needs;
}

async function consumeRestaurantRecipeIngredients(conn, { ingredients, productId, productName, userId }) {
  const requirements = ingredients
    .map((ingredient) => ({
      ...ingredient,
      quantityInStockUnit: convertQuantity(
        Number(ingredient.quantity),
        ingredient.unit,
        ingredient.stockUnit
      ),
    }))
    .sort((first, second) => Number(first.ingredientId) - Number(second.ingredientId));

  for (const ingredient of requirements) {
    if (ingredient.quantityInStockUnit === null) {
      throw ApiError.badRequest(
        `Unité « ${ingredient.unit} » incompatible avec l'unité de stock « ${ingredient.stockUnit} » pour ${ingredient.name}`
      );
    }
    const [[stock]] = await conn.query(
      `SELECT quantite FROM restaurant_ingredient_stocks
        WHERE ingredient_id = ? AND location_id = ? FOR UPDATE`,
      [ingredient.ingredientId, RESTAURANT_LOCATION_ID]
    );
    const available = Number(stock?.quantite || 0);
    if (available + 1e-9 < ingredient.quantityInStockUnit) {
      throw ApiError.conflict(
        `Stock insuffisant pour ${ingredient.name} : ${available} ${ingredient.stockUnit} disponible(s), ${ingredient.quantityInStockUnit} demandé(s).`
      );
    }
  }

  for (const ingredient of requirements) {
    await recordRestaurantIngredientMovement(conn, {
      ingredientId: ingredient.ingredientId,
      locationId: RESTAURANT_LOCATION_ID,
      type: 'SORTIE',
      quantite: ingredient.quantityInStockUnit,
      sourceModule: 'RESTAURANT',
      referenceId: productId,
      motif: `Ajout du plat « ${productName} »`,
      userId,
    });
  }
}

async function recordRestaurantIngredientMovement(conn, {
  ingredientId,
  locationId,
  type,
  quantite,
  sourceModule,
  referenceId,
  motif,
  userId,
}) {
  const signedQuantity = type === 'SORTIE' ? -Math.abs(Number(quantite)) : Math.abs(Number(quantite));
  const [[stock]] = await conn.query(
    `SELECT id, quantite
       FROM restaurant_ingredient_stocks
      WHERE ingredient_id = ? AND location_id = ?
      FOR UPDATE`,
    [ingredientId, locationId]
  );
  const newQuantity = Number(stock?.quantite || 0) + signedQuantity;
  if (stock) {
    await conn.query(
      'UPDATE restaurant_ingredient_stocks SET quantite = ? WHERE id = ?',
      [newQuantity, stock.id]
    );
  } else {
    await conn.query(
      'INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite) VALUES (?, ?, ?)',
      [ingredientId, locationId, newQuantity]
    );
  }
  await conn.query(
    `INSERT INTO restaurant_ingredient_stock_movements
       (ingredient_id, location_id, type_mouvement, quantite, source_module,
        reference_id, created_at, stock_after, motif, user_id)
     VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?)`,
    [
      ingredientId,
      locationId,
      type,
      Math.abs(Number(quantite)),
      sourceModule || 'RESTAURANT',
      referenceId || null,
      newQuantity,
      motif || null,
      userId || null,
    ]
  );
  return newQuantity;
}

// Ajuste le stock entre deux versions de commande ou restaure les mouvements historiques.
// Le stock des produits finis peut devenir négatif ; les commandes restent autorisées.
async function syncOrderIngredients(conn, {
  orderId,
  fromItems,
  toItems,
  motif,
  includeProductStock = true,
  includeRecipeIngredients = true,
  includeProductionRecipes = true,
  includePlatDuJourRecipes = false,
}) {
  const needsOptions = { includeProductStock, includeRecipeIngredients, includeProductionRecipes, includePlatDuJourRecipes };
  const ingredientDetails = new Map();
  const beforeDetails = new Map();
  const before = await ingredientNeeds(conn, fromItems, { ...needsOptions, ingredientDetails: beforeDetails });
  const after = await ingredientNeeds(conn, toItems, { ...needsOptions, ingredientDetails });
  for (const [key, detail] of beforeDetails) {
    if (!ingredientDetails.has(key)) ingredientDetails.set(key, detail);
  }
  const deltas = [...new Set([...before.keys(), ...after.keys()])]
    .map((itemKey) => ({
      itemKey,
      delta: Math.round(((after.get(itemKey) || 0) - (before.get(itemKey) || 0)) * 1000) / 1000,
    }))
    .filter(({ delta }) => delta !== 0);

  const deltasByKey = new Map(deltas.map(({ itemKey, delta }) => [itemKey, delta]));
  const stockStatuses = [];
  for (const detail of ingredientDetails.values()) {
    const delta = deltasByKey.get(detail.itemKey) || 0;
    let stockRows;
    if (detail.stock_item_type === 'PRODUCT') {
      [stockRows] = await conn.query('SELECT quantite FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE', [detail.stock_item_id, detail.stock_location_id]);
    } else if (detail.stock_item_type === 'BAR_PRODUCT') {
      [stockRows] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [detail.stock_item_id]);
    } else {
      [stockRows] = await conn.query('SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ? FOR UPDATE', [detail.stock_item_id, detail.stock_location_id]);
    }
    const available = Number(stockRows[0]?.quantite || 0);
    stockStatuses.push({
      ingredient_id: detail.ingredient_id,
      nom: detail.nom,
      unite: detail.unite,
      disponible: available,
      requis: Number(Math.max(delta, 0).toFixed(3)),
      suffisant: available + 1e-9 >= Math.max(delta, 0),
      articles: detail.articles.map((article) => ({
        ...article,
        quantite: Number(article.quantite.toFixed(3)),
      })),
      delta,
    });
  }

  const shortages = stockStatuses.filter((status) => status.delta > 0 && !status.suffisant);
  if (shortages.length) {
    const formatQuantity = (quantity) => Number(quantity.toFixed(3));
    const message = shortages.map((shortage) => (
      `« ${shortage.nom} » : ${formatQuantity(shortage.disponible)} ${shortage.unite || ''} disponible(s), ${formatQuantity(shortage.requis)} ${shortage.unite || ''} requis`
    )).join(' ; ');
    throw ApiError.conflict(
      `Stock cuisine insuffisant. La commande n’a pas été créée. ${message}.`,
      stockStatuses.map(({ delta, ...status }) => status)
    );
  }

  for (const { itemKey, delta } of deltas) {
    const detail = ingredientDetails.get(itemKey);
    const productMatch = /^product:(\d+)$/.exec(itemKey);
    const movement = {
      locationId: detail?.stock_location_id || RESTAURANT_LOCATION_ID,
      type: delta > 0 ? 'SORTIE' : 'ENTREE',
      quantite: Math.abs(delta),
      sourceModule: 'RESTAURANT',
      referenceId: orderId,
      motif: delta > 0 ? motif : `${motif} (retour en stock)`,
      allowNegative: false,
      conn,
    };
    if (productMatch) {
      await stockModel.recordMovement({ ...movement, productId: Number(productMatch[1]) });
    } else if (detail?.stock_item_type === 'BAR_PRODUCT') {
      await stockModel.recordBarMovement({ ...movement, productId: detail.stock_item_id });
    } else if (detail?.stock_item_type === 'PRODUCT') {
      await stockModel.recordMovement({ ...movement, productId: detail.stock_item_id });
    } else {
      await stockModel.recordIngredientMovement({ ...movement, ingredientId: detail?.stock_item_id || Number(itemKey.split(':')[2]) });
    }
  }
}

// Restaure le stock déduit pour une commande (annulation, suppression).
async function restoreOrderIngredients(conn, orderId, motif) {
  const [[order]] = await conn.query(
    'SELECT stock_deducted_at, order_ingredients_deducted FROM orders WHERE id = ? FOR UPDATE',
    [orderId]
  );
  if (!order?.stock_deducted_at) return;
  const [items] = await conn.query('SELECT product_id, quantite, source_module, source_product_id FROM order_items WHERE order_id = ?', [orderId]);
  await syncBarDrinkStock(conn, items, [], orderId, motif);
  await syncOrderIngredients(conn, {
    orderId,
    fromItems: items,
    toItems: [],
    motif,
    includeRecipeIngredients: Boolean(order.order_ingredients_deducted),
  });
  await conn.query(
    'UPDATE orders SET stock_deducted_at = NULL, order_ingredients_deducted = 0 WHERE id = ?',
    [orderId]
  );
}

async function syncBarDrinkStock(conn, fromItems, toItems, orderId, motif) {
  const sumByProduct = (items) => {
    const totals = new Map();
    for (const item of items || []) {
      if (String(item.source_module || 'RESTAURANT').toUpperCase() !== 'BAR') continue;
      const id = Number(item.source_product_id);
      const quantity = Number(item.quantite || 0);
      if (id > 0 && quantity > 0) totals.set(id, (totals.get(id) || 0) + quantity);
    }
    return totals;
  };
  const before = sumByProduct(fromItems);
  const after = sumByProduct(toItems);
  // Restaurant-only orders do not touch the Bar inventory or its movement
  // journal. Avoid querying Bar tables for orders with no Bar products.
  if (before.size === 0 && after.size === 0) return;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(id) || 0) - (before.get(id) || 0);
    if (!delta) continue;
    let [[stock]] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id]);
    // Lors d'une suppression/annulation (delta négatif), il faut pouvoir
    // recréer la ligne de stock manquante pour ne pas bloquer la suppression.
    // À la vente (delta positif), l'absence de stock reste une erreur.
    if (!stock && delta < 0) {
      const [[barProduct]] = await conn.query('SELECT id FROM bar_products WHERE id = ? LIMIT 1', [id]);
      if (barProduct) {
        await conn.query(
          "INSERT IGNORE INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, 0, 5, 'unités')",
          [id]
        );
        [[stock]] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE', [id]);
      }
    }
    // Le produit peut avoir été supprimé du catalogue. Dans ce cas il n'y a
    // plus de stock exploitable à recréditer et on laisse l'opération continuer.
    if (!stock && delta < 0) continue;
    if (!stock) throw ApiError.badRequest(`Stock introuvable pour la boisson #${id}.`);
    const next = Number(stock.quantite) - delta;
    if (next < 0) throw ApiError.badRequest(`Stock insuffisant pour la boisson #${id}. Disponible : ${stock.quantite}.`);
    await conn.query('UPDATE bar_stock SET quantite = ? WHERE product_id = ?', [next, id]);
  }
  await stockModel.removeBarSaleMovements(conn, orderId);
  for (const [id, quantity] of after) {
    const [[stock]] = await conn.query('SELECT quantite FROM bar_stock WHERE product_id = ?', [id]);
    await conn.query(
      `INSERT INTO bar_stock_movements
         (product_id, location_id, type_mouvement, quantite, source_module, reference_id,
          date_operation, created_at, stock_after, motif)
       VALUES (?, 3, 'SORTIE', ?, 'VENTE_BAR', ?, CURDATE(), NOW(), ?, ?)`,
      [id, quantity, orderId, Number(stock.quantite), motif]
    );
  }
}

const RestaurantCashiers = createCrudModel({
  table: 'restaurant_cashiers', pk: 'id',
  fields: ['nom', 'statut'],
  sortable: ['id', 'nom', 'statut'],
});

const RestaurantSessions = createCrudModel({
  table: 'restaurant_sessions', pk: 'id',
  fields: ['cashier_id', 'user_id', 'ouverture_at', 'fermeture_at', 'fond_initial', 'fond_final', 'ecart'],
  sortable: ['id', 'ouverture_at', 'fermeture_at'],
});

// --- Logique métier -------------------------------------------------------

// Crée une commande + ses lignes, calcule le montant_total automatiquement.
async function createOrderWithItems({ clientId, tableId, items, notes, locationType, specialPersonName, hotelReservationId = null, roomId = null, moyenPaiementPrevu = null, remiseGlobalePourcentage = 0, createdBy = null, actorRole = null, actorUserId = null }) {
  await ensureRestaurantSchema();
  items = (items || []).map((item) => normalizeDiscountedItem(item, 'prix_unitaire'));
  const discountPercent = normalizeOrderDiscountPercent(remiseGlobalePourcentage);
  if (discountPercent > 0 && !canManageOrderDiscount(actorRole)) {
    throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent appliquer une remise.');
  }
  return withTransaction(async (conn) => {
    const subtotal = items.reduce((sum, it) => sum + Number(it.quantite) * Number(it.prix_unitaire), 0);
    const montantTotal = calculateDiscountedOrderTotal(subtotal, discountPercent);
    if (tableId) {
      const [[tableRow]] = await conn.query(
        'SELECT id, statut FROM tables_restaurant WHERE id = ? LIMIT 1 FOR UPDATE',
        [tableId]
      );
      if (!tableRow) throw ApiError.badRequest('Table introuvable');
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [tableId]
      );
      if (Number(activeOrder.total) > 0) {
        throw ApiError.conflict('Cette table est encore occupée. Attendez son encaissement.');
      }
    }

    const [result] = await conn.query(
      `INSERT INTO orders (client_id, table_id, source_module, montant_total, remise_globale_pourcentage, moyen_paiement_prevu, created_by, statut, created_at, notes, location_type, special_person_name, hotel_reservation_id, room_id, order_ingredients_deducted)
      VALUES (?, ?, 'RESTAURANT', ?, ?, ?, ?, 'EN_ATTENTE', NOW(), ?, ?, ?, ?, ?, 1)`,
      [clientId, tableId, montantTotal, discountPercent, moyenPaiementPrevu, createdBy, notes || null, locationType || null, specialPersonName || null, hotelReservationId || null, roomId || null]
    );
    const orderId = result.insertId;

    const pendingKitchenItems = await insertRestaurantOrderItems(conn, orderId, items);
    if (pendingKitchenItems > 0) {
      await conn.query(
        "UPDATE orders SET statut = 'EN_COURS', started_at = NOW(), started_by = ? WHERE id = ?",
        [createdBy ?? actorUserId ?? null, orderId]
      );
    }
    await syncBarDrinkStock(conn, [], items, orderId, `Vente boisson Restaurant #${orderId}`);
    await syncOrderIngredients(conn, {
      orderId,
      fromItems: [],
      toItems: items,
      motif: `Commande restaurant #${orderId}`,
    });
    await conn.query('UPDATE orders SET stock_deducted_at = NOW() WHERE id = ?', [orderId]);
    if (tableId) {
      await conn.query('UPDATE tables_restaurant SET statut = "OCCUPEE" WHERE id = ?', [tableId]);
    }
    const [order] = await conn.query('SELECT * FROM orders WHERE id = ?', [orderId]);
    return order[0];
  });
}

async function updateOrderWithItems({ orderId, clientId, tableId, items, notes, locationType, specialPersonName, hotelReservationId = null, roomId = null, moyenPaiementPrevu = null, remiseGlobalePourcentage, actorRole = null, actorUserId = null }) {
  await ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    items = (items || []).map((item) => normalizeDiscountedItem(item, 'prix_unitaire'));
    const [existingRows] = await conn.query(
      `SELECT id, table_id, statut, created_by, client_id, moyen_paiement_prevu, remise_globale_pourcentage, notes, location_type, special_person_name,
              hotel_reservation_id, room_id,
              stock_deducted_at, order_ingredients_deducted
         FROM orders WHERE id = ? AND source_module = 'RESTAURANT' LIMIT 1 FOR UPDATE`,
      [orderId]
    );
    if (!existingRows[0]) return null;
    if (!isEditableRestaurantOrderStatus(existingRows[0].statut)) {
      throw ApiError.conflict('Cette commande est déjà payée ou annulée et ne peut plus être modifiée.');
    }
    const previousTableId = existingRows[0].table_id ? Number(existingRows[0].table_id) : null;
    const nextTableId = tableId ? Number(tableId) : null;
    if (!canModifyRestaurantOrderMetadata(existingRows[0], actorRole, actorUserId, {
      clientId,
      tableId,
      notes,
      locationType,
      specialPersonName,
      hotelReservationId,
      roomId,
      moyenPaiementPrevu,
    })) {
      throw ApiError.forbidden('Vous pouvez ajouter des articles à cette commande, mais seul son créateur peut modifier ses informations.');
    }
    const discountPercent = normalizeOrderDiscountPercent(
      remiseGlobalePourcentage === undefined
        ? existingRows[0].remise_globale_pourcentage
        : remiseGlobalePourcentage
    );
    if (discountPercent !== Number(existingRows[0].remise_globale_pourcentage || 0)
        && !canManageOrderDiscount(actorRole)) {
      throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent modifier une remise.');
    }
    const subtotal = items.reduce((sum, item) => sum + Number(item.quantite) * Number(item.prix_unitaire), 0);
    const montantTotal = calculateDiscountedOrderTotal(subtotal, discountPercent);
    if (nextTableId && nextTableId !== previousTableId) {
      const [[tableRow]] = await conn.query(
        'SELECT id, statut FROM tables_restaurant WHERE id = ? LIMIT 1 FOR UPDATE',
        [nextTableId]
      );
      if (!tableRow) throw ApiError.badRequest('Table introuvable');
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [nextTableId, orderId]
      );
      if (Number(activeOrder.total) > 0) {
        throw ApiError.conflict('Cette table est encore occupée. Attendez son encaissement.');
      }
    }
    // Seul l'écart entre l'ancienne et la nouvelle commande passe dans le stock.
    const [previousItems] = await conn.query(
      `SELECT oi.product_id, oi.quantite, oi.prix_unitaire, oi.prix_catalogue, oi.remise_pourcentage, oi.cuisson, oi.source_module, oi.source_product_id,
              GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS envoyer_en_cuisine,
              oi.statut_cuisine, oi.statut_service
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ?
        ORDER BY oi.id`,
      [orderId]
    );
    const previousItemCounts = new Map();
    for (const item of previousItems) {
      const key = getOrderItemIdentity(item);
      previousItemCounts.set(key, (previousItemCounts.get(key) || 0) + Number(item.quantite || 0));
    }
    let hasNewItems = false;
    for (const item of items) {
      const key = getOrderItemIdentity(item);
      const remaining = previousItemCounts.get(key) || 0;
      const requestedQuantity = Number(item.quantite || 0);
      const retainedQuantity = Math.min(remaining, requestedQuantity);
      previousItemCounts.set(key, remaining - retainedQuantity);
      if (requestedQuantity > retainedQuantity) hasNewItems = true;
    }
    if (['caisse', 'caissier', 'hotesse', 'serveur'].includes(String(actorRole || '').toLowerCase())) {
      const getItemKey = (item) => {
        const sourceModule = String(item.source_module || 'RESTAURANT').toUpperCase();
        const productId = sourceModule === 'BAR'
          ? Number(item.source_product_id ?? item.product_id)
          : Number(item.product_id ?? item.source_product_id);
        return `${sourceModule}:${productId}:${String(item.cuisson || '').trim().toLowerCase()}`;
      };
      const requestedByKey = new Map();
      for (const item of items) {
        const key = getItemKey(item);
        const catalogPrice = Number(item.prix_catalogue ?? item.prix_unitaire);
        const current = requestedByKey.get(key) || { quantity: 0, price: catalogPrice };
        current.quantity += Number(item.quantite);
        if (current.price !== catalogPrice) {
          throw ApiError.badRequest('Le prix d’un article déjà présent ne peut pas être modifié.');
        }
        requestedByKey.set(key, current);
      }
      const existingByKey = new Map();
      for (const item of previousItems) {
        const key = getItemKey(item);
        const current = existingByKey.get(key) || { quantity: 0, price: Number(item.prix_catalogue ?? item.prix_unitaire) };
        current.quantity += Number(item.quantite);
        existingByKey.set(key, current);
      }
      for (const [key, existing] of existingByKey) {
        const requested = requestedByKey.get(key);
        if (!requested || requested.quantity < existing.quantity || requested.price !== existing.price
            || (existing.price > 0 && requested.quantity > existing.quantity
              && previousItems.some((item) => getItemKey(item) === key && Number(item.remise_pourcentage) > 0))) {
          throw ApiError.forbidden('Vous pouvez ajouter des articles, mais pas retirer ou modifier ceux de la commande.');
        }
      }
    }
    const deducted = Boolean(existingRows[0].stock_deducted_at);
    if (deducted && Boolean(existingRows[0].order_ingredients_deducted)) {
      await syncOrderIngredients(conn, {
        orderId,
        fromItems: previousItems,
        toItems: [],
        motif: `Commande restaurant #${orderId} modifiée`,
        includeProductStock: false,
      });
    }
    if (deducted || existingRows[0].statut !== 'ANNULEE') {
      await syncBarDrinkStock(conn, deducted ? previousItems : [], items, Number(orderId), `Vente boisson Restaurant #${orderId}`);
      await syncOrderIngredients(conn, {
        orderId,
        fromItems: deducted ? previousItems : [],
        toItems: items,
        motif: `Commande restaurant #${orderId} modifiée`,
        includeRecipeIngredients: false,
      });
      await syncOrderIngredients(conn, {
        orderId,
        fromItems: [],
        toItems: items,
        motif: `Commande restaurant #${orderId} modifiée`,
        includeProductStock: false,
      });
      await conn.query(
        'UPDATE orders SET stock_deducted_at = NOW(), order_ingredients_deducted = 1 WHERE id = ?',
        [orderId]
      );
    }

    await conn.query(
      `UPDATE orders
       SET client_id = ?, table_id = ?, montant_total = ?, remise_globale_pourcentage = ?, moyen_paiement_prevu = ?, notes = ?, location_type = ?, special_person_name = ?, hotel_reservation_id = ?, room_id = ?,
           order_ingredients_deducted = ?
       WHERE id = ?`,
      [
        clientId || null,
        tableId || null,
        montantTotal,
        discountPercent,
        moyenPaiementPrevu,
        notes || null,
        locationType || null,
        specialPersonName || null,
        hotelReservationId || null,
        roomId || null,
        deducted || existingRows[0].statut !== 'ANNULEE' ? 1 : 0,
        orderId,
      ]
    );
    await conn.query('DELETE FROM order_items WHERE order_id = ?', [orderId]);
    const pendingKitchenItems = await insertRestaurantOrderItems(conn, orderId, items, previousItems);
    const currentStatus = String(existingRows[0].statut).toUpperCase();
    if (hasNewItems && currentStatus !== 'EN_ATTENTE') {
      await conn.query('UPDATE orders SET statut = "EN_ATTENTE" WHERE id = ?', [orderId]);
    } else if (pendingKitchenItems === 0 && currentStatus === 'EN_COURS') {
      await conn.query('UPDATE orders SET statut = "PRETE" WHERE id = ?', [orderId]);
    }
    if (previousTableId && previousTableId !== nextTableId) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [previousTableId, orderId]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [previousTableId]);
      }
    }
    if (nextTableId) {
      await conn.query('UPDATE tables_restaurant SET statut = "OCCUPEE" WHERE id = ?', [nextTableId]);
    }

    const [orders] = await conn.query('SELECT * FROM orders WHERE id = ?', [orderId]);
    const [orderItems] = await conn.query(
      `SELECT oi.*, COALESCE(oi.product_nom, p.nom, bp.nom) AS product_nom,
              COALESCE(p.unite, bp.unite_consommation, bs.unite) AS unite_consommation,
              GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS envoyer_en_cuisine,
              COALESCE(oi.statut_cuisine, 'EN_ATTENTE') AS statut_cuisine
         FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
       LEFT JOIN bar_stock bs ON bs.product_id = oi.source_product_id AND oi.source_module = 'BAR'
       WHERE oi.order_id = ?`,
      [orderId]
    );
    return { ...orders[0], items: orderItems };
  });
}

async function mergeRestaurantOrders(sourceOrderId, targetOrderId) {
  const sourceId = Number(sourceOrderId);
  const targetId = Number(targetOrderId);
  if (!Number.isSafeInteger(sourceId) || sourceId < 1 || !Number.isSafeInteger(targetId) || targetId < 1 || sourceId === targetId) {
    throw ApiError.badRequest('Sélectionnez deux commandes différentes.');
  }
  await ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    const [orders] = await conn.query(
      `SELECT id, table_id, statut, montant_total, remise_globale_pourcentage, notes, location_type, hotel_reservation_id, room_id, started_at, started_by
         FROM orders
        WHERE id IN (?, ?) AND source_module = 'RESTAURANT'
        ORDER BY id FOR UPDATE`,
      [sourceId, targetId]
    );
    if (orders.length !== 2) throw ApiError.notFound('Une des deux commandes est introuvable.');
    const source = orders.find((order) => Number(order.id) === sourceId);
    const target = orders.find((order) => Number(order.id) === targetId);
    const activeStatuses = new Set(['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE']);
    if (![source, target].every((order) => activeStatuses.has(String(order.statut || '').toUpperCase()))) {
      throw ApiError.conflict('Seules deux commandes actives et non encaissées peuvent être fusionnées.');
    }
    const sourceTableId = Number(source.table_id || 0);
    const targetTableId = Number(target.table_id || 0);
    if (!sourceTableId || !targetTableId || sourceTableId === targetTableId
        || source.hotel_reservation_id || target.hotel_reservation_id
        || source.room_id || target.room_id
        || String(source.location_type || '').toUpperCase() === 'CHAMBRE'
        || String(target.location_type || '').toUpperCase() === 'CHAMBRE') {
      throw ApiError.badRequest('Les deux commandes doivent appartenir à des tables différentes.');
    }

    const [[paymentCount]] = await conn.query(
      'SELECT COUNT(*) AS total FROM payments WHERE order_id IN (?, ?)',
      [sourceId, targetId]
    );
    if (Number(paymentCount.total) > 0) {
      throw ApiError.conflict('Une commande avec un paiement enregistré ne peut pas être fusionnée.');
    }
    const [tables] = await conn.query(
      'SELECT id FROM tables_restaurant WHERE id IN (?, ?) ORDER BY id FOR UPDATE',
      [sourceTableId, targetTableId]
    );
    if (tables.length !== 2) throw ApiError.badRequest('Une des tables sélectionnées n’existe plus.');

    await conn.query('UPDATE order_items SET order_id = ? WHERE order_id = ?', [targetId, sourceId]);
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

    const statusRank = { EN_ATTENTE: 0, EN_COURS: 1, PRETE: 2, SERVIE: 3 };
    const sourceStatus = String(source.statut).toUpperCase();
    const targetStatus = String(target.statut).toUpperCase();
    const mergedStatus = statusRank[sourceStatus] < statusRank[targetStatus] ? sourceStatus : targetStatus;
    const netTotal = Number(source.montant_total || 0) + Number(target.montant_total || 0);
    const [[itemsSubtotal]] = await conn.query(
      'SELECT COALESCE(SUM(quantite * prix_unitaire), 0) AS subtotal FROM order_items WHERE order_id = ?',
      [targetId]
    );
    const subtotal = Number(itemsSubtotal.subtotal || 0);
    const discountPercent = subtotal > 0
      ? Math.round((100 * (1 - netTotal / subtotal) + Number.EPSILON) * 100) / 100
      : 0;
    const total = calculateDiscountedOrderTotal(subtotal, discountPercent);
    const mergeNote = `Fusion de la commande #${sourceId} depuis la table #${sourceTableId}.`;
    const targetNotes = [target.notes, mergeNote].filter(Boolean).join('\n');
    const sourceNotes = [source.notes, `Fusionnée dans la commande #${targetId} (table #${targetTableId}).`].filter(Boolean).join('\n');
    const startedOrder = !source.started_at ? target : !target.started_at ? source
      : new Date(source.started_at) < new Date(target.started_at) ? source : target;

    await conn.query(
      'UPDATE orders SET montant_total = ?, remise_globale_pourcentage = ?, statut = ?, notes = ?, started_at = ?, started_by = ? WHERE id = ?',
      [total, discountPercent, mergedStatus, targetNotes, startedOrder.started_at || null, startedOrder.started_by || null, targetId]
    );
    await conn.query(
      "UPDATE orders SET table_id = NULL, montant_total = 0, statut = 'ANNULEE', notes = ? WHERE id = ?",
      [sourceNotes, sourceId]
    );
    await conn.query('UPDATE tables_restaurant SET statut = "OCCUPEE" WHERE id = ?', [targetTableId]);
    const [[remainingSourceOrder]] = await conn.query(
      `SELECT id FROM orders
        WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
          AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')
        LIMIT 1`,
      [sourceTableId, sourceId]
    );
    if (!remainingSourceOrder) {
      await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [sourceTableId]);
    }

    return {
      source_order_id: sourceId,
      target_order_id: targetId,
      source_table_id: sourceTableId,
      target_table_id: targetTableId,
      montant_total: total,
      statut: mergedStatus,
    };
  });
}

async function orderWithItems(orderId) {
  await ensureRestaurantSchema();
  const [orderRows] = await pool.query(
    `SELECT o.*, c.nom AS client_nom, c.prenom AS client_prenom,
            t.numero AS table_numero,
            u.nom AS creator_nom, u.prenom AS creator_prenom, u.role AS creator_role,
            su.nom AS started_by_nom, su.prenom AS started_by_prenom,
            pu.nom AS paid_by_nom, pu.prenom AS paid_by_prenom
     FROM orders o
     LEFT JOIN clients c ON c.id = o.client_id
     LEFT JOIN tables_restaurant t ON t.id = o.table_id
     LEFT JOIN users u ON u.id_admin = o.created_by
     LEFT JOIN users su ON su.id_admin = o.started_by
     LEFT JOIN users pu ON pu.id_admin = o.paid_by
     WHERE o.id = ?`,
    [orderId]
  );
  if (!orderRows[0]) return null;
  const [items] = await pool.query(
    `SELECT oi.*, COALESCE(oi.product_nom, p.nom, bp.nom) AS product_nom,
            COALESCE(p.unite, bp.unite_consommation, bs.unite) AS unite_consommation,
            ru.nom AS ready_by_nom, ru.prenom AS ready_by_prenom,
            vu.nom AS served_by_nom, vu.prenom AS served_by_prenom,
            GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS envoyer_en_cuisine,
            COALESCE(oi.statut_cuisine, 'EN_ATTENTE') AS statut_cuisine
       FROM order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
     LEFT JOIN bar_stock bs ON bs.product_id = oi.source_product_id AND oi.source_module = 'BAR'
     LEFT JOIN users ru ON ru.id_admin = oi.ready_by
     LEFT JOIN users vu ON vu.id_admin = oi.served_by
     WHERE oi.order_id = ?`,
    [orderId]
  );
  const [[paymentSummary]] = await pool.query(
    `SELECT COALESCE(SUM(montant), 0) AS montant_paye,
            (SELECT moyen_paiement FROM payments
              WHERE order_id = ? AND montant > 0 AND reversal_of_payment_id IS NULL
              ORDER BY date_paiement DESC, id DESC LIMIT 1) AS moyen_paiement
       FROM payments WHERE order_id = ?`,
    [orderId, orderId]
  );
  const [orderPayments] = await pool.query(
    `SELECT payment.id, payment.moyen_paiement, payment.credit_person,
            payment.montant, payment.date_paiement
       FROM payments payment
      WHERE payment.order_id = ?
        AND payment.montant > 0
        AND payment.reversal_of_payment_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM payments reversal
           WHERE reversal.reversal_of_payment_id = payment.id
        )
      ORDER BY payment.date_paiement ASC, payment.id ASC`,
    [orderId]
  );
  const montantPaye = Number(paymentSummary.montant_paye || 0);
  const montantTotal = Number(orderRows[0].montant_total || 0);
  return {
    ...orderRows[0],
    moyen_paiement: paymentSummary.moyen_paiement || orderRows[0].moyen_paiement_prevu || null,
    montant_paye: montantPaye,
    solde_restant: Math.max(0, montantTotal - montantPaye),
    payments: orderPayments.map((payment) => ({
      id: Number(payment.id),
      moyen_paiement: payment.moyen_paiement,
      credit_person: payment.credit_person || null,
      montant: Number(payment.montant),
      date_paiement: payment.date_paiement,
    })),
    items,
  };
}

Orders.findAll = async function(options) {
  await ensureRestaurantSchema();
  const opts = options ? { ...options } : {};
  opts.whereSql = restaurantOrderScope(opts.whereSql);
  if (!opts.include_closed) {
    opts.whereSql = openRestaurantOrdersWhere(opts.whereSql);
  }
  const rows = await ordersFindAll.call(this, opts);
  return Promise.all(rows.map((row) => orderWithItems(row.id)));
};

Orders.count = async function(options) {
  const opts = options ? { ...options } : {};
  opts.whereSql = restaurantOrderScope(opts.whereSql);
  if (!opts.include_closed) opts.whereSql = openRestaurantOrdersWhere(opts.whereSql);
  return ordersCount.call(this, opts);
};

Orders.findById = orderWithItems;
Orders.create = async function(data) {
  const row = await ordersCreate.call(this, data);
  return orderWithItems(row.id);
};
Orders.update = async function(id, data) {
  await ordersUpdate.call(this, id, data);
  return orderWithItems(id);
};
Orders.remove = async function(id) {
  await ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    const [orders] = await conn.query(
      "SELECT id, table_id, statut FROM orders WHERE id = ? AND source_module = 'RESTAURANT' LIMIT 1 FOR UPDATE",
      [id]
    );
    if (!orders[0]) return false;
    const [[paymentSummary]] = await conn.query(
      'SELECT COUNT(*) AS total FROM payments WHERE order_id = ?',
      [id]
    );
    if (['PAYE', 'PAYEE'].includes(String(orders[0].statut).toUpperCase()) || Number(paymentSummary.total) > 0) {
      throw ApiError.conflict('Une commande ayant un paiement doit rester dans l’historique ; annulez-la si nécessaire.');
    }

    await restoreOrderIngredients(conn, id, `Commande restaurant #${id} supprimée`);

    await conn.query('DELETE FROM payments WHERE order_id = ?', [id]);
    await conn.query(
      `DELETE FROM financial_transactions
       WHERE module = 'RESTAURANT' AND reference_id = ?`,
      [id]
    );
    await conn.query('DELETE FROM order_items WHERE order_id = ?', [id]);
    const [result] = await conn.query('DELETE FROM orders WHERE id = ?', [id]);
    if (orders[0].table_id) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [orders[0].table_id]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [orders[0].table_id]);
      }
    }
    return result.affectedRows > 0;
  });
};

// Changement de statut : une commande annulée rend ses ingrédients au stock.
async function updateOrderStatus(orderId, statut) {
  await ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    const [[order]] = await conn.query('SELECT id, table_id FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order) return null;
    if (statut === 'ANNULEE') {
      await restoreOrderIngredients(conn, orderId, `Commande restaurant #${orderId} annulée`);
    }
    await conn.query('UPDATE orders SET statut = ? WHERE id = ?', [statut, orderId]);
    if (['PAYEE', 'PAYE', 'ANNULEE'].includes(String(statut).toUpperCase()) && order.table_id) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [order.table_id, orderId]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
      }
    }
    const [[updated]] = await conn.query('SELECT * FROM orders WHERE id = ?', [orderId]);
    return updated;
  });
}

async function closeAllRestaurantOrders(orderIds = []) {
  await ensureRestaurantSchema();
  await ensureActiveReportStateTable();
  return withTransaction(async (conn) => {
    const ids = [...new Set(orderIds.map(Number))];
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      throw ApiError.badRequest('La liste des commandes à clôturer est invalide.');
    }

    let affectedRows = 0;
    if (ids.length > 0) {
      const [orders] = await conn.query(
        `SELECT id, statut FROM orders
         WHERE id IN (?) AND (source_module = 'RESTAURANT' OR source_module IS NULL)
         FOR UPDATE`,
        [ids]
      );
      if (orders.length !== ids.length || orders.some((order) => !['PAYE', 'PAYEE'].includes(String(order.statut).toUpperCase()))) {
        throw ApiError.conflict('Toutes les commandes ordinaires doivent être encaissées avant la clôture de la caisse.');
      }

      const [res] = await conn.query(
        `UPDATE orders SET cloturee = 1, cloture_at = NOW()
         WHERE id IN (?) AND (cloturee = 0 OR cloturee IS NULL)`,
        [ids]
      );
      affectedRows = res.affectedRows;
    }

    const [roomResult] = await conn.query(
      `UPDATE orders
          SET statut = 'CLOTUREE', cloturee = 1, cloture_at = NOW()
        WHERE source_module = 'RESTAURANT'
          AND (
            UPPER(COALESCE(location_type, '')) = 'CHAMBRE'
            OR UPPER(COALESCE(location_type, '')) LIKE 'CASINO%'
            OR hotel_reservation_id IS NOT NULL
            OR room_id IS NOT NULL
          )
          AND statut NOT IN ('PAYE', 'PAYEE', 'ANNULEE', 'CLOTUREE')
          AND (cloturee = 0 OR cloturee IS NULL)`
    );

    await conn.query(
      "UPDATE financial_transactions SET cloturee = 1, cloture_at = NOW() WHERE UPPER(COALESCE(module, '')) = 'RESTAURANT' AND (cloturee = 0 OR cloturee IS NULL)"
    );
    await clearActiveReportState('RESTAURANT', conn);

    return { closed_orders: affectedRows, hidden_from_daily_caisse: true };
  });
}

async function activeOrderByTable(tableId) {
  const [rows] = await pool.query(
    `SELECT id FROM orders
      WHERE table_id = ? AND source_module = 'RESTAURANT'
        AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')
      ORDER BY created_at DESC, id DESC
      LIMIT 2`,
    [tableId]
  );
  if (rows.length > 1) {
    throw ApiError.conflict('Plusieurs commandes actives sont associées à cette table. Contactez un responsable.');
  }
  return rows.length ? orderWithItems(rows[0].id) : null;
}

async function ordersByTable(statutFilter = 'EN_COURS') {
  const [rows] = await pool.query(
    `SELECT * FROM orders WHERE source_module = 'RESTAURANT' AND statut = ? AND (cloturee = 0 OR cloturee IS NULL) ORDER BY created_at DESC`,
    [statutFilter]
  );
  return rows;
}

async function getKitchenOrders() {
  await ensureRestaurantSchema();
  const [rows] = await pool.query(
    `SELECT o.id
       FROM orders o
      WHERE o.source_module = 'RESTAURANT'
        AND o.statut <> 'ANNULEE'
        AND (o.cloturee = 0 OR o.cloturee IS NULL)
        AND EXISTS (
          SELECT 1
            FROM order_items oi
            LEFT JOIN products p ON p.id = oi.product_id
           WHERE oi.order_id = o.id
             AND (COALESCE(oi.requires_preparation, 0) = 1 OR COALESCE(p.envoyer_en_cuisine, 0) = 1)
             AND COALESCE(oi.statut_cuisine, 'EN_ATTENTE') <> 'PRETE'
        )
      ORDER BY o.created_at ASC, o.id ASC`
  );
  const orders = await Promise.all(rows.map(({ id }) => orderWithItems(id)));
  return orders.map((order) => ({
    ...order,
    items: (order.items || []).filter((item) => Boolean(Number(item.envoyer_en_cuisine))),
  }));
}

async function markRestaurantKitchenItemReady(itemId, actor = null) {
  await ensureRestaurantSchema();
  return withTransaction(async (conn) => {
    const [[item]] = await conn.query(
      `SELECT oi.id, oi.order_id,
              GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS envoyer_en_cuisine,
              oi.statut_cuisine,
              o.statut AS order_status
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN products p ON p.id = oi.product_id
        WHERE oi.id = ? AND o.source_module = 'RESTAURANT'
          AND o.statut <> 'ANNULEE'
        LIMIT 1 FOR UPDATE`,
      [itemId]
    );
    if (!item) throw ApiError.notFound('Article de cuisine introuvable.');
    if (!Boolean(Number(item.envoyer_en_cuisine))) {
      throw ApiError.forbidden('Cet article n’est pas destiné à la cuisine.');
    }
    if (item.statut_cuisine === 'PRETE') {
      return { order_id: Number(item.order_id), statut: item.order_status, already_ready: true };
    }
    if (!['EN_ATTENTE', 'EN_COURS', 'PRETE', 'SERVIE', 'PAYEE', 'PAYE'].includes(String(item.order_status).toUpperCase())) {
      throw ApiError.conflict('Cette commande n’est plus en préparation.');
    }

    await conn.query(
      "UPDATE order_items SET statut_cuisine = 'PRETE', ready_at = NOW(), ready_by = ? WHERE id = ?",
      [Number(actor?.id_admin ?? actor?.id) || null, item.id]
    );
    const [[remaining]] = await conn.query(
      `SELECT COUNT(*) AS total
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ?
           AND (COALESCE(oi.requires_preparation, 0) = 1 OR COALESCE(p.envoyer_en_cuisine, 0) = 1)
           AND COALESCE(oi.statut_cuisine, 'EN_ATTENTE') <> 'PRETE'`,
      [item.order_id]
    );
    let orderStatus = String(item.order_status).toUpperCase();
    if (Number(remaining.total) === 0 && ['EN_ATTENTE', 'EN_COURS'].includes(String(item.order_status).toUpperCase())) {
      await conn.query(
        `UPDATE orders SET statut = 'PRETE'
          WHERE id = ? AND source_module = 'RESTAURANT'
            AND statut = 'EN_COURS'`,
        [item.order_id]
      );
      orderStatus = 'PRETE';
    }
    return { order_id: Number(item.order_id), statut: orderStatus, already_ready: false };
  });
}

async function updateRestaurantOrderItemStatus(itemId, nextItemStatus, actor) {
  await ensureRestaurantSchema();
  const role = String(actor?.role || '').toLowerCase();
  if (!['admin', 'super_admin', 'superadmin', 'super admin', 'croupier', 'caisse', 'caissier'].includes(role)) {
    throw ApiError.forbidden('Seule la caisse peut mettre à jour la préparation et le service des articles.');
  }
  const status = String(nextItemStatus || '').toUpperCase();
  if (!['PRETE', 'SERVIE'].includes(status)) throw ApiError.badRequest('Statut d’article invalide.');
  return withTransaction(async (conn) => {
    const [[item]] = await conn.query(
      `SELECT oi.id, oi.order_id, oi.statut_cuisine, oi.statut_service,
              GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) AS requires_preparation,
              o.statut AS order_status
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.id = ? AND o.source_module = 'RESTAURANT' LIMIT 1 FOR UPDATE`,
      [itemId]
    );
    if (!item) throw ApiError.notFound('Article de commande introuvable.');
    if (!['EN_COURS', 'PRETE'].includes(String(item.order_status).toUpperCase())) {
      throw ApiError.conflict('Démarrez d’abord la commande avant de traiter ses articles.');
    }
    const requiresPreparation = Boolean(Number(item.requires_preparation));
    if (status === 'PRETE' && requiresPreparation && ['caisse', 'caissier'].includes(role)) {
      throw ApiError.forbidden('Cet article doit être marqué prêt depuis la file de cuisine.');
    }
    if (status === 'SERVIE' && requiresPreparation && String(item.statut_cuisine).toUpperCase() !== 'PRETE') {
      throw ApiError.conflict('Marquez d’abord cet article comme prêt.');
    }
    const actorId = Number(actor?.id_admin ?? actor?.id) || null;
    if (status === 'PRETE') {
      await conn.query("UPDATE order_items SET statut_cuisine = 'PRETE', ready_at = NOW(), ready_by = ? WHERE id = ?", [actorId, item.id]);
    } else {
      await conn.query("UPDATE order_items SET statut_service = 'SERVIE', served_at = NOW(), served_by = ? WHERE id = ?", [actorId, item.id]);
    }
    const [[summary]] = await conn.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) = 1 THEN 1 ELSE 0 END) AS prepared_count,
              SUM(CASE WHEN GREATEST(COALESCE(oi.requires_preparation, 0), COALESCE(p.envoyer_en_cuisine, 0)) = 1 AND COALESCE(oi.statut_cuisine, 'EN_ATTENTE') <> 'PRETE' THEN 1 ELSE 0 END) AS pending_preparation,
              SUM(CASE WHEN oi.statut_service <> 'SERVIE' THEN 1 ELSE 0 END) AS pending_service
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ?`,
      [item.order_id]
    );
    let orderStatus = 'EN_COURS';
    if (Number(summary.total || 0) > 0 && Number(summary.pending_service || 0) === 0) orderStatus = 'SERVIE';
    else if (Number(summary.prepared_count || 0) > 0 && Number(summary.pending_preparation || 0) === 0) orderStatus = 'PRETE';
    await conn.query('UPDATE orders SET statut = ? WHERE id = ?', [orderStatus, item.order_id]);
    return { order_id: Number(item.order_id), item_id: Number(item.id), item_status: status, statut: orderStatus };
  });
}

module.exports = {
  TablesRestaurant, Orders, OrderItems,
  RestaurantCashiers, RestaurantSessions,
  getMissingStandardRestaurantTableNumbers,
  createOrderWithItems, updateOrderWithItems, mergeRestaurantOrders, orderWithItems, activeOrderByTable, ordersByTable, ensureRestaurantSchema, ingredientNeeds, restoreOrderIngredients,
  getKitchenOrders, markRestaurantKitchenItemReady, updateRestaurantOrderItemStatus,
  syncOrderIngredients,
  recordRestaurantIngredientMovement, consumeRestaurantRecipeIngredients,
  closeAllRestaurantOrders, updateOrderStatus,
};
