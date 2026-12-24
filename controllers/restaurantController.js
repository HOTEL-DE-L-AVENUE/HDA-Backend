// controllers/restaurantController.js
const resto = require('../models/restaurantModel');
const barOrders = require('../models/barOrder.model');
const { createCrudController } = require('./controllerFactory');
const ApiError = require('../utils/ApiError');
const { convertQuantity } = require('../utils/unitConversion');
const { ok, created, noContent } = require('../utils/apiResponse');
const { pool, withTransaction } = require('../config/db');
const stock = require('../models/stockModel');
const PDFDocument = require('pdfkit');
const {
  getRestaurantReport,
  saveRestaurantReport,
  getActiveRestaurantReport,
} = require('../models/restaurantReport.model');
const {
  ensureRestaurantSaleHides,
  getProductHistory,
  getMonthlyProductSales,
  hideRestaurantOrder,
  hideProductHistoryEntry,
  getHiddenRestaurantOrderIds,
} = require('../models/restaurantProductHistory.model');
const { nextRestaurantProductCode: formatNextRestaurantProductCode } = require('../utils/restaurantProductCode');
const {
  getRestaurantHistoryDateRange,
  buildRestaurantHistoryResponse,
} = require('../utils/restaurantOrderHistory');
const { getPagination, getSort, buildWhere } = require('../utils/queryHelpers');
const {
  canServeRestaurantOrder,
} = require('../utils/restaurantKitchenRules');
const {
  getRestaurantOrderOwnerId,
  canAccessRestaurantOrder,
  canViewRestaurantOrder,
  canUserStartRestaurantOrder,
  canUserServeRestaurantOrder,
  canCancelRestaurantOrder,
} = require('../utils/restaurantOrderAccess');
const {
  normalizeRestaurantPayments,
  normalizeRestaurantPaymentCorrection,
  canCorrectRestaurantPayment,
  getRestaurantPaymentStatus,
} = require('../utils/restaurantPaymentRules');
const {
  normalizeOrderDiscountPercent,
  calculateDiscountedOrderTotal,
  canManageOrderDiscount,
} = require('../utils/orderItemDiscount');

// Simple HTML escaper for values interpolated into the invoice template
function escapeHtml(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const tablesCrud = {
  ...createCrudController(resto.TablesRestaurant, { filterable: ['statut'] }),
  list: async (req, res) => {
    const { sql: whereSql, values: whereValues } = buildWhere(req.query, ['statut']);
    const tables = await resto.TablesRestaurant.findAll({ whereSql, whereValues, orderBy: '`id` ASC' });
    return ok(res, tables, {
      page: 1,
      limit: Math.max(tables.length, 1),
      total: tables.length,
      totalPages: 1,
    });
  },
};
const ordersCrudBase = createCrudController(resto.Orders, { filterable: ['client_id', 'statut', 'source_module', 'created_by'] });
const orderFilters = ['client_id', 'statut', 'source_module', 'created_by'];
const ordersCrud = {
  ...ordersCrudBase,
  list: async (req, res) => {
    const ownerId = getRestaurantOrderOwnerId(req.user);
    if (ownerId === null) {
      throw ApiError.forbidden('Identifiant utilisateur invalide pour consulter les commandes.');
    }
    const filters = { ...req.query };
    if (ownerId !== undefined) delete filters.created_by;
    const { page, limit, offset } = getPagination(filters);
    const orderBy = getSort(filters, resto.Orders.sortableCols, resto.Orders.pk);
    const { sql: baseWhereSql, values: baseWhereValues } = buildWhere(
      filters,
      ownerId === undefined ? orderFilters : orderFilters.filter((field) => field !== 'created_by')
    );
    let whereSql = baseWhereSql;
    let whereValues = baseWhereValues;
    if (ownerId !== undefined) {
      const requestedPredicate = baseWhereSql.replace(/^WHERE\s*/i, '').trim();
      const visibilityPredicate = String(req.user?.role || '').toLowerCase() === 'hotesse'
        ? 'created_by = ?'
        : "(created_by = ? OR statut IN ('EN_COURS', 'PRETE'))";
      whereSql = `WHERE (${visibilityPredicate}${requestedPredicate ? ` AND (${requestedPredicate})` : ''})`;
      whereValues = [ownerId, ...baseWhereValues];
    }
    const [rows, total] = await Promise.all([
      resto.Orders.findAll({ whereSql, whereValues, orderBy, limit, offset }),
      resto.Orders.count({ whereSql, whereValues }),
    ]);
    return ok(res, rows, { page, limit, total, totalPages: Math.ceil(total / limit) });
  },
  getOne: async (req, res) => {
    const order = await resto.orderWithItems(req.params.id);
    if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
    if (!canViewRestaurantOrder(order, req.user)) {
      throw ApiError.forbidden('Cette commande ne fait pas partie de vos commandes.');
    }
    return ok(res, order);
  },
};

function canonicalOrderStatus(status) {
  const normalized = String(status || '').toUpperCase();
  return normalized === 'PAYE' ? 'PAYEE' : normalized;
}

function isAllowedRestaurantStatusTransition(currentStatus, nextStatus) {
  const current = canonicalOrderStatus(currentStatus);
  const next = canonicalOrderStatus(nextStatus);
  if (current === next) return true;

  const allowedNextStatuses = {
    EN_ATTENTE: ['EN_COURS', 'ANNULEE'],
    EN_COURS: ['PRETE', 'ANNULEE'],
    PRETE: ['SERVIE', 'ANNULEE'],
    SERVIE: ['PAYEE', 'ANNULEE'],
  };
  return Boolean(allowedNextStatuses[current]?.includes(next));
}

async function getRestaurantReportHandler(req, res) {
  return ok(res, await getRestaurantReport(req.params.date));
}

async function getActiveRestaurantReportHandler(req, res) {
  return ok(res, await getActiveRestaurantReport());
}

async function saveRestaurantReportHandler(req, res) {
  const { reportDate, personnel, manual, metrics } = req.body || {};
  return ok(res, await saveRestaurantReport({
    reportDate,
    personnel,
    manual,
    metrics,
    createdBy: req.user?.id_admin ?? req.user?.id ?? null,
  }));
}

async function getProductHistoryHandler(req, res) {
  const { dateFrom, dateTo, productName, paymentMethod } = req.query;
  await resto.ensureRestaurantSchema();
  const history = await getProductHistory({ dateFrom, dateTo, productName, paymentMethod });
  return ok(res, history);
}

async function hideProductHistoryEntryHandler(req, res) {
  return ok(res, await hideProductHistoryEntry({
    productId: req.body?.product_id,
    saleDate: req.body?.date_vente,
    userId: req.user?.id_admin || req.user?.id || null,
  }));
}

async function hideRestaurantOrderHandler(req, res) {
  return ok(res, await hideRestaurantOrder({
    orderId: req.params.orderId,
    userId: req.user?.id_admin || req.user?.id || null,
  }));
}

async function getHiddenRestaurantOrderIdsHandler(req, res) {
  return ok(res, await getHiddenRestaurantOrderIds());
}

async function getMonthlySalesReportHandler(req, res) {
  const year = Number(req.params.year);
  if (!/^\d{4}$/.test(req.params.year) || !Number.isInteger(year) || year < 2000 || year > 9998) {
    throw ApiError.badRequest('Année de rapport invalide.');
  }
  await resto.ensureRestaurantSchema();
  return ok(res, await getMonthlyProductSales(year));
}

const orderItemsCrud = createCrudController(resto.OrderItems, { filterable: ['order_id', 'product_id'] });
const cashiersCrud = createCrudController(resto.RestaurantCashiers, { filterable: ['statut'] });
const sessionsCrud = createCrudController(resto.RestaurantSessions, { filterable: ['cashier_id', 'user_id'] });

const normalizeRestaurantProductName = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const isRestaurantBeverageCategory = (value) => normalizeRestaurantProductName(value).includes('boisson');

async function saveRestaurantProductRecipe(conn, productId, productName, recipeIngredients, {
  consumeIngredients = false,
  userId = null,
} = {}) {
  const ingredients = [];
  const seenIds = new Set();
  const [[productCategory]] = await conn.query(
    `SELECT LOWER(TRIM(COALESCE(c.nom, ''))) AS category_key
       FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?`,
    [productId]
  );
  const isProductionProduct = productCategory?.category_key === 'production';
  const isPlatDuJourProduct = productCategory?.category_key === 'plat du jour';

  for (const item of recipeIngredients) {
    const quantity = Number(item?.quantite);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw ApiError.badRequest('Chaque ingrédient doit avoir une quantité positive');
    }

    const ingredientId = item?.stock_key
      ? await resolveRecipeStockItem(conn, String(item.stock_key))
      : Number(item?.ingredient_id);
    if (!ingredientId || !Number.isInteger(ingredientId)) {
      throw ApiError.badRequest('ingredient_id est requis et doit être un entier valide');
    }
    if (seenIds.has(ingredientId)) throw ApiError.badRequest('Un ingrédient ne peut apparaître qu\'une seule fois');

    const [[ingredient]] = await conn.query(
      'SELECT id, nom, unite, stock_item_type, stock_location_id FROM restaurant_ingredients WHERE id = ? AND actif = 1',
      [ingredientId]
    );
    if (ingredient && isProductionProduct && Number(ingredient.stock_location_id) !== 12) {
      throw ApiError.badRequest(`L'ingrédient « ${ingredient.nom} » doit provenir du dépôt Production.`);
    }
    if (ingredient && isPlatDuJourProduct && Number(ingredient.stock_location_id) !== 9) {
      throw ApiError.badRequest(`L'ingrédient « ${ingredient.nom} » doit provenir de Cuisine Rooftop.`);
    }
    if (ingredient && !isProductionProduct && !isPlatDuJourProduct && ![8, 9, 12].includes(Number(ingredient.stock_location_id))) {
      throw ApiError.badRequest(`L'ingrédient « ${ingredient.nom} » doit provenir de Cuisine RDC, Cuisine Rooftop ou Production.`);
    }
    if (!ingredient) throw ApiError.badRequest(`Ingrédient #${ingredientId} introuvable ou inactif`);

    const stockUnit = ingredient.unite;
    const recipeUnit = String(item?.unite || '').trim() || stockUnit;

    if (convertQuantity(1, recipeUnit, stockUnit) === null) {
      throw ApiError.badRequest(`Unité « ${recipeUnit} » incompatible avec l'unité de stock « ${stockUnit} » pour un ingrédient du plat`);
    }

    seenIds.add(ingredientId);
    ingredients.push({
      ingredientId,
      quantity,
      unit: recipeUnit,
      stockUnit,
      name: ingredient.nom,
    });
  }

  const productStockLocationIds = isProductionProduct ? [12] : isPlatDuJourProduct ? [] : [2];
  for (const locationId of productStockLocationIds) {
    const [[productStock]] = await conn.query(
      'SELECT id FROM stocks WHERE product_id = ? AND location_id = ? LIMIT 1',
      [productId, locationId]
    );
    if (!productStock) {
      await conn.query(
        'INSERT INTO stocks (product_id, location_id, quantite) VALUES (?, ?, 0)',
        [productId, locationId]
      );
    }
  }

  const [[recipe]] = await conn.query(
    'SELECT id FROM recipes WHERE product_id = ? ORDER BY id LIMIT 1 FOR UPDATE',
    [productId]
  );
  let recipeId = recipe?.id;
  if (recipeId) {
    await conn.query('UPDATE recipes SET nom = ? WHERE id = ?', [`Recette: ${productName}`, recipeId]);
    await conn.query('DELETE FROM recipe_items WHERE recipe_id = ?', [recipeId]);
  } else {
    const [createdRecipe] = await conn.query(
      'INSERT INTO recipes (product_id, nom) VALUES (?, ?)',
      [productId, `Recette: ${productName}`]
    );
    recipeId = createdRecipe.insertId;
  }

  for (const ingredient of ingredients) {
    await conn.query(
      'INSERT INTO recipe_items (recipe_id, ingredient_id, quantite, unite) VALUES (?, ?, ?, ?)',
      [recipeId, ingredient.ingredientId, ingredient.quantity, ingredient.unit]
    );
    const [[stockSource]] = await conn.query('SELECT stock_item_type FROM restaurant_ingredients WHERE id = ?', [ingredient.ingredientId]);
    const stockRow = stockSource?.stock_item_type
      ? null
      : (await conn.query(
        'SELECT id FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = 2 LIMIT 1',
        [ingredient.ingredientId]
      ))[0][0];
    if (!stockSource?.stock_item_type && !stockRow) {
      await conn.query(
        'INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite) VALUES (?, 2, 0)',
        [ingredient.ingredientId]
      );
    }
  }

  if (consumeIngredients && ingredients.length > 0) {
    await resto.consumeRestaurantRecipeIngredients(conn, {
      ingredients,
      productId,
      productName,
      userId,
    });
  }
}

async function resolveRecipeStockItem(conn, stockKey) {
  let type;
  let id;
  let locationId;
  let item;
  let match = /^BAR-(\d+)$/.exec(stockKey);
  if (match) {
    type = 'BAR_PRODUCT';
    id = Number(match[1]);
    locationId = 3;
    const [[row]] = await conn.query(
      `SELECT bp.nom, COALESCE(bs.unite, 'unitÃ©s') AS unite FROM bar_products bp
         LEFT JOIN bar_stock bs ON bs.product_id = bp.id WHERE bp.id = ? AND bp.archived_at IS NULL`,
      [id]
    );
    item = row;
  } else if ((match = /^PROD-(\d+)-(\d+)$/.exec(stockKey))) {
    const productId = Number(match[1]);
    const requestedLocationId = Number(match[2]);
    const [[row]] = await conn.query(
      `SELECT p.id, p.nom, COALESCE(NULLIF(p.unite, ''), 'unités') AS unite, s.location_id
         FROM products p
         JOIN stocks s ON s.product_id = p.id
        WHERE p.id = ?
        ORDER BY (s.location_id = ?) DESC, (s.location_id = 12) DESC, s.id
        LIMIT 1`,
      [productId, requestedLocationId]
    );
    if (!row) throw ApiError.badRequest('Article introuvable dans le stock. Actualisez la liste.');
    type = 'PRODUCT';
    id = Number(row.id);
    locationId = Number(row.location_id);
    item = row;
  } else if ((match = /^STK-(\d+)$/.exec(stockKey))) {
    const stockId = Number(match[1]);
    const [[row]] = await conn.query(
      `SELECT p.id, p.nom, COALESCE(NULLIF(p.unite, ''), 'unitÃ©s') AS unite, s.location_id
         FROM stocks s JOIN products p ON p.id = s.product_id WHERE s.id = ?`,
      [stockId]
    );
    if (!row) throw ApiError.badRequest('Article introuvable dans le stock. Actualisez la liste.');
    type = 'PRODUCT';
    id = Number(row.id);
    locationId = Number(row.location_id);
    item = row;
  } else if ((match = /^ING-(\d+)-(\d+)$/.exec(stockKey))) {
    type = 'INGREDIENT';
    id = Number(match[1]);
    locationId = Number(match[2]);
    const [[row]] = await conn.query(
      'SELECT nom, unite FROM restaurant_ingredients WHERE id = ? AND actif = 1', [id]
    );
    item = row;
  }
  if (!type || !id || !locationId || !item) throw ApiError.badRequest('Article de stock invalide. Actualisez la liste.');
  await conn.query(
    `INSERT INTO restaurant_ingredients
       (nom, unite, prix_achat, actif, stock_item_type, stock_item_id, stock_location_id)
     VALUES (?, ?, 0, 1, ?, ?, ?)
     ON DUPLICATE KEY UPDATE nom = VALUES(nom), unite = VALUES(unite), actif = 1,
       stock_item_type = VALUES(stock_item_type), stock_item_id = VALUES(stock_item_id),
       stock_location_id = VALUES(stock_location_id)`,
    [item.nom, item.unite, type, id, locationId]
  );
  const [[proxy]] = await conn.query(
    'SELECT id FROM restaurant_ingredients WHERE stock_item_type = ? AND stock_item_id = ? AND stock_location_id = ?',
    [type, id, locationId]
  );
  return Number(proxy.id);
}

async function nextRestaurantProductCode() {
  const year = new Date().getFullYear();
  const [rows] = await pool.query(
    `SELECT code
       FROM products
      WHERE source_module = 'RESTAURANT'
        AND code REGEXP ?`,
    [`^PLAT[0-9]+/${year}$`]
  );
  return formatNextRestaurantProductCode(rows.map((row) => row.code), year);
}

// Override productsCrud to only return menu items (PRODUIT_FINI) for restaurant
const productsCrud = {
  ...createCrudController(stock.Products, { filterable: ['category_id', 'subcategory_id', 'actif'] }),
  list: async (req, res) => {
    await resto.ensureRestaurantSchema();
    const { category_id, subcategory_id, actif } = req.query;
    let whereSql = "WHERE p.type_produit = 'PRODUIT_FINI' AND p.source_module = 'RESTAURANT'";
    const params = [];

    if (category_id) {
      whereSql += ' AND p.category_id = ?';
      params.push(category_id);
    }
    if (subcategory_id) {
      whereSql += ' AND p.subcategory_id = ?';
      params.push(subcategory_id);
    }
    if (actif !== undefined) {
      whereSql += ' AND p.actif = ?';
      params.push(actif);
    }

    const [rows] = await pool.query(
      `SELECT p.*, c.nom AS category_nom, sc.nom AS subcategory_nom 
       FROM products p 
       LEFT JOIN categories c ON c.id = p.category_id 
       LEFT JOIN subcategories sc ON sc.id = p.subcategory_id 
       ${whereSql} 
       ORDER BY c.nom, p.nom`,
      params
    );
    return ok(res, rows);
  },
  getOne: async (req, res) => {
    const product = await stock.Products.findById(req.params.id);
    if (!product || product.source_module !== 'RESTAURANT') {
      throw ApiError.notFound(`Produit restaurant #${req.params.id} introuvable`);
    }
    return ok(res, product);
  },
  nextCode: async (req, res) => ok(res, { code: await nextRestaurantProductCode() }),
  create: async (req, res) => {
    await resto.ensureRestaurantSchema();
    const productName = String(req.body?.nom || '').trim();
    if (!productName) throw ApiError.badRequest('Le nom du produit est requis');
    if (req.body?.ingredients !== undefined && !Array.isArray(req.body.ingredients)) {
      throw ApiError.badRequest('ingredients doit être une liste');
    }
    const normalizedName = normalizeRestaurantProductName(productName);
    const [restaurantProducts] = await pool.query(
      "SELECT nom FROM products WHERE source_module = 'RESTAURANT' AND actif = 1"
    );
    const duplicate = normalizedName && restaurantProducts.some(
      (product) => normalizeRestaurantProductName(product.nom) === normalizedName
    );
    if (duplicate) {
      throw ApiError.conflict(`Le produit « ${productName} » est déjà enregistré et ne peut pas être ajouté une deuxième fois.`);
    }

    const code = await nextRestaurantProductCode();
    await resto.ensureRestaurantSchema();
    const product = await withTransaction(async (conn) => {
      const [[category]] = req.body?.category_id
        ? await conn.query('SELECT nom FROM categories WHERE id = ? LIMIT 1', [req.body.category_id])
        : [[null]];
      const envoyerEnCuisine = isRestaurantBeverageCategory(category?.nom)
        ? 0
        : Number(req.body?.envoyer_en_cuisine ?? 1) === 1 ? 1 : 0;
      const productData = {
        ...req.body,
        nom: productName,
        code,
        type_produit: 'PRODUIT_FINI',
        source_module: 'RESTAURANT',
        prix_achat: 0,
        envoyer_en_cuisine: envoyerEnCuisine,
      };
      const columns = stock.Products.fields.filter((field) => productData[field] !== undefined);
      const values = columns.map((field) => (
        typeof productData[field] === 'boolean' ? Number(productData[field]) : productData[field]
      ));
      const [result] = await conn.query(
        `INSERT INTO products (${columns.map((field) => `\`${field}\``).join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        values
      );
      const productId = Number(result.insertId);
      const productCategoryName = normalizeRestaurantProductName(category?.nom);
      const productStockLocationIds = productCategoryName === 'production' ? [12]
        : productCategoryName === 'plat du jour' ? [] : [2];
      for (const locationId of productStockLocationIds) {
        const [[productStock]] = await conn.query(
          'SELECT id FROM stocks WHERE product_id = ? AND location_id = ? LIMIT 1',
          [productId, locationId]
        );
        if (productStock) continue;
        await conn.query(
          'INSERT INTO stocks (product_id, location_id, quantite) VALUES (?, ?, 0)',
          [productId, locationId]
        );
      }
      if (Array.isArray(req.body?.ingredients)) {
        await saveRestaurantProductRecipe(conn, productId, productName, req.body.ingredients);
      }
      const [[createdProduct]] = await conn.query('SELECT * FROM products WHERE id = ?', [productId]);
      return createdProduct;
    });
    return created(res, product);
  },
  update: async (req, res) => {
    await resto.ensureRestaurantSchema();
    const product = await stock.Products.findById(req.params.id);
    if (!product || product.source_module !== 'RESTAURANT') {
      throw ApiError.notFound(`Produit restaurant #${req.params.id} introuvable`);
    }
    return ok(res, await stock.Products.update(req.params.id, {
      ...req.body,
      type_produit: 'PRODUIT_FINI',
      source_module: 'RESTAURANT',
    }));
  },
  remove: async (req, res) => {
    await resto.ensureRestaurantSchema();
    const id = req.params.id;
    const product = await stock.Products.findById(id);
    if (!product || product.source_module !== 'RESTAURANT') {
      throw ApiError.notFound(`Produit restaurant #${req.params.id} introuvable`);
    }

    await withTransaction(async (conn) => {
      await conn.query(
        `UPDATE order_items
            SET product_nom = COALESCE(NULLIF(product_nom, ''), ?), product_id = NULL
          WHERE product_id = ?`,
        [product.nom || `Produit #${id}`, id]
      );
      await conn.query(
        `UPDATE stock_movements
            SET motif = CONCAT('Produit retiré : ', ?, CASE WHEN motif IS NULL OR motif = '' THEN '' ELSE CONCAT(' — ', motif) END),
                product_id = NULL
          WHERE product_id = ?`,
        [product.nom || `Produit #${id}`, id]
      );
      await conn.query(
        `DELETE ri FROM recipe_items ri
          JOIN recipes r ON r.id = ri.recipe_id
         WHERE r.product_id = ?`,
        [id]
      );
      await conn.query('DELETE FROM recipes WHERE product_id = ?', [id]);
      await conn.query('DELETE FROM stocks WHERE product_id = ?', [id]);
      await conn.query(
        'DELETE FROM products WHERE id = ? AND source_module = ?',
        [id, 'RESTAURANT']
      );
    });
    return ok(res, { message: 'Produit supprimé de la vente, historique conservé', id: Number(id) });

    /*
    // Ancienne suppression physique conservée pour référence.
    for (const tableName of ['purchase_items', 'minibar_consumptions']) {
      const [columns] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\``);
      if (!columns.some((column) => column.Field === 'product_nom')) {
        await pool.query(`ALTER TABLE \`${tableName}\` ADD COLUMN product_nom VARCHAR(255) NULL`);
      }
      if (tableName === 'minibar_consumptions') {
        const productIdColumn = columns.find((column) => column.Field === 'product_id');
        if (productIdColumn?.Null !== 'YES') {
          const [foreignKeys] = await pool.query(
            `SELECT k.CONSTRAINT_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
                    r.UPDATE_RULE, r.DELETE_RULE
               FROM information_schema.KEY_COLUMN_USAGE k
               JOIN information_schema.REFERENTIAL_CONSTRAINTS r
                 ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
                AND r.TABLE_NAME = k.TABLE_NAME
                AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
              WHERE k.TABLE_SCHEMA = DATABASE()
                AND k.TABLE_NAME = 'minibar_consumptions'
                AND k.COLUMN_NAME = 'product_id'
                AND k.REFERENCED_TABLE_NAME IS NOT NULL`
          );
          const dropForeignKeys = [];
          const addForeignKeys = [];
          for (const foreignKey of foreignKeys) {
            const constraintName = String(foreignKey.CONSTRAINT_NAME).replace(/`/g, '``');
            const onDelete = ['CASCADE', 'SET NULL', 'NO ACTION', 'RESTRICT'].includes(foreignKey.DELETE_RULE)
              ? foreignKey.DELETE_RULE
              : 'RESTRICT';
            const onUpdate = ['CASCADE', 'SET NULL', 'NO ACTION', 'RESTRICT'].includes(foreignKey.UPDATE_RULE)
              ? foreignKey.UPDATE_RULE
              : 'RESTRICT';
            dropForeignKeys.push(`DROP FOREIGN KEY \`${constraintName}\``);
            addForeignKeys.push(
              `ADD CONSTRAINT \`${constraintName}\` FOREIGN KEY (product_id) REFERENCES \`${foreignKey.REFERENCED_TABLE_NAME}\` (\`${foreignKey.REFERENCED_COLUMN_NAME}\`) ON DELETE ${onDelete} ON UPDATE ${onUpdate}`
            );
          }
          // MySQL can report ER_FK_DUP_NAME when a constraint is dropped and
          // recreated with the same name in one ALTER TABLE statement. Apply
          // these schema changes separately so the old name is released first.
          if (dropForeignKeys.length) {
            await pool.query(`ALTER TABLE minibar_consumptions ${dropForeignKeys.join(', ')}`);
          }
          await pool.query('ALTER TABLE minibar_consumptions MODIFY COLUMN product_id BIGINT UNSIGNED NULL');
          for (const addForeignKey of addForeignKeys) {
            await pool.query(`ALTER TABLE minibar_consumptions ${addForeignKey}`);
          }
        }
      }
    }

    await withTransaction(async (conn) => {
      // Keep historical order lines readable after removing their catalog link.
      await conn.query(
        `UPDATE order_items
            SET product_nom = COALESCE(NULLIF(product_nom, ''), ?), product_id = NULL
          WHERE product_id = ?`,
        [product.nom || `Produit #${id}`, id]
      );
      // Preserve stock movement records, but detach them from the deleted
      // catalog row and keep its name in the movement reason.
      await conn.query(
        `UPDATE stock_movements
            SET motif = CONCAT('Produit supprimé : ', ?, CASE WHEN motif IS NULL OR motif = '' THEN '' ELSE CONCAT(' — ', motif) END),
                product_id = NULL
          WHERE product_id = ?`,
        [product.nom || `Produit #${id}`, id]
      );
      // A recipe belongs to its finished product, so remove that product's
      // recipe rows and ingredients with it.
      await conn.query(
        `DELETE ri FROM recipe_items ri
          JOIN recipes r ON r.id = ri.recipe_id
         WHERE r.product_id = ?`,
        [id]
      );
      await conn.query('DELETE FROM recipes WHERE product_id = ?', [id]);
      // Remove this product from other recipes when it was used as an ingredient.
      await conn.query('DELETE FROM recipe_items WHERE ingredient_id = ?', [id]);
      // Remove current inventory rows before deleting the catalog row.
      await conn.query('DELETE FROM stocks WHERE product_id = ?', [req.params.id]);

      const [references] = await conn.query(
        `SELECT k.TABLE_NAME, k.COLUMN_NAME, c.IS_NULLABLE
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.COLUMNS c
             ON c.TABLE_SCHEMA = k.TABLE_SCHEMA
            AND c.TABLE_NAME = k.TABLE_NAME
            AND c.COLUMN_NAME = k.COLUMN_NAME
          WHERE k.TABLE_SCHEMA = DATABASE()
            AND k.REFERENCED_TABLE_NAME = 'products'
            AND k.REFERENCED_COLUMN_NAME = 'id'`
      );
      for (const reference of references) {
        const tableName = String(reference.TABLE_NAME);
        const columnName = String(reference.COLUMN_NAME);
        if (['stocks', 'stock_movements', 'order_items', 'recipes'].includes(tableName)) continue;

        if (tableName === 'room_minibar') {
          await conn.query('DELETE FROM room_minibar WHERE product_id = ?', [id]);
          continue;
        }
        if (reference.IS_NULLABLE === 'YES') {
          const [[snapshotColumn]] = await conn.query(
            `SELECT COUNT(*) AS found
               FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'product_nom'`,
            [tableName]
          );
          if (Number(snapshotColumn?.found) > 0) {
            await conn.query(
              `UPDATE \`${tableName}\`
                  SET product_nom = COALESCE(NULLIF(product_nom, ''), ?), \`${columnName}\` = NULL
                WHERE \`${columnName}\` = ?`,
              [product.nom || `Produit #${id}`, id]
            );
          } else {
            await conn.query(
              `UPDATE \`${tableName}\` SET \`${columnName}\` = NULL WHERE \`${columnName}\` = ?`,
              [id]
            );
          }
          continue;
        }

        const [[usage]] = await conn.query(
          `SELECT COUNT(*) AS total FROM \`${tableName}\` WHERE \`${columnName}\` = ?`,
          [id]
        );
        if (Number(usage?.total) > 0) {
          throw ApiError.conflict(`Suppression impossible : ${tableName}.${columnName} contient une référence obligatoire à cet article.`);
        }
      }

      await conn.query(
        "DELETE FROM products WHERE id = ? AND source_module = 'RESTAURANT'",
        [req.params.id]
      );
    });
    */
    return noContent(res);
  }
};

async function restaurantIngredientsHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const rows = await stock.stockOverview();
  return ok(res, rows.filter((item) => ![6, 7].includes(Number(item.location_id))).map((item) => ({
    id: Number(item.ingredient_id || item.product_id || 0),
    stock_key: item.item_type === 'PRODUCT' && item.product_id && item.location_id
      ? `PROD-${Number(item.product_id)}-${Number(item.location_id)}`
      : item.cle,
    nom: item.nom,
    code: item.code || null,
    unite: item.unite || 'unitÃ©s',
    prix_achat: Number(item.prix_achat || 0),
    quantite_stock: Number(item.quantite || 0),
    emplacement: item.emplacement,
    location_id: item.location_id ?? null,
    categorie: item.categorie || null,
  })));
}

async function createRestaurantIngredientHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const { nom, unite, prix_achat, quantite, location_id } = req.body;
  
  if (!nom || !nom.trim()) throw ApiError.badRequest('Le nom de l\'ingrédient est requis');
  if (!unite || !unite.trim()) throw ApiError.badRequest('L\'unité est requise');
  const initialQuantity = Number(quantite);
  if (quantite === undefined || quantite === null || !Number.isFinite(initialQuantity) || initialQuantity < 0) {
    throw ApiError.badRequest('La quantité doit être un nombre positif ou nul');
  }
  const purchasePrice = Number(prix_achat ?? 0);
  if (!Number.isFinite(purchasePrice) || purchasePrice < 0) {
    throw ApiError.badRequest('Le prix d’achat doit être un nombre positif ou nul');
  }
  
  const locationId = Number(location_id) || 7;
  
  const ingredient = await withTransaction(async (conn) => {
    const [existingRows] = await conn.query(
      'SELECT id FROM restaurant_ingredients WHERE LOWER(TRIM(nom)) = LOWER(TRIM(?)) AND actif = 1 LIMIT 1 FOR UPDATE',
      [nom.trim()]
    );
    if (existingRows.length > 0) {
      throw ApiError.conflict(`L'ingrédient « ${nom.trim()} » existe déjà.`);
    }

    const [result] = await conn.query(
      `INSERT INTO restaurant_ingredients (nom, unite, prix_achat, actif)
       VALUES (?, ?, ?, 1)`,
      [nom.trim(), unite.trim(), purchasePrice]
    );
    const ingredientId = result.insertId;
    
    await conn.query(
      `INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite)
       VALUES (?, ?, ?)`,
      [ingredientId, locationId, initialQuantity]
    );
    
    await conn.query(
      `INSERT INTO restaurant_ingredient_stock_movements (ingredient_id, location_id, type_mouvement, quantite, source_module, created_at, stock_after, motif)
       VALUES (?, ?, 'ENTREE', ?, 'MANUEL', NOW(), ?, ?)`,
      [ingredientId, locationId, initialQuantity, initialQuantity, 'Création ingrédient']
    );
    
    const [[ingredient]] = await conn.query(
      'SELECT * FROM restaurant_ingredients WHERE id = ?',
      [ingredientId]
    );
    return ingredient;
  });
  
  return created(res, ingredient);
}

async function updateRestaurantIngredientHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const ingredientId = Number(req.params.id);
  const { nom, unite, prix_achat, quantite, location_id } = req.body || {};

  if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
    throw ApiError.badRequest('Identifiant d’ingrédient invalide');
  }
  if (typeof nom !== 'string' || !nom.trim()) {
    throw ApiError.badRequest('Le nom de l’ingrédient est requis');
  }
  if (typeof unite !== 'string' || !unite.trim()) {
    throw ApiError.badRequest('L’unité est requise');
  }
  const price = Number(prix_achat);
  const quantity = Number(quantite);
  const locationId = Number(location_id);
  if (!Number.isFinite(price) || price < 0) {
    throw ApiError.badRequest('Le prix d’achat doit être un nombre positif ou nul');
  }
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw ApiError.badRequest('La quantité doit être un nombre positif ou nul');
  }
  if (!Number.isInteger(locationId) || locationId <= 0) {
    throw ApiError.badRequest('Emplacement de stock invalide');
  }

  const updatedIngredient = await withTransaction(async (conn) => {
    const [[ingredient]] = await conn.query(
      'SELECT id, unite FROM restaurant_ingredients WHERE id = ? AND actif = 1 FOR UPDATE',
      [ingredientId]
    );
    if (!ingredient) throw ApiError.notFound(`Ingrédient #${ingredientId} introuvable`);

    const newUnit = unite.trim();
    if (newUnit !== ingredient.unite) {
      const [recipeUnits] = await conn.query(
        `SELECT ri.unite
           FROM recipe_items ri
           JOIN recipes r ON r.id = ri.recipe_id
          WHERE ri.ingredient_id = ?`,
        [ingredientId]
      );
      const incompatibleRecipe = recipeUnits.find(
        (recipe) => convertQuantity(1, recipe.unite || ingredient.unite, newUnit) === null
      );
      if (incompatibleRecipe) {
        throw ApiError.badRequest(
          `Impossible de modifier l’unité : elle est incompatible avec une unité utilisée dans les recettes (${incompatibleRecipe.unite || ingredient.unite}).`
        );
      }
    }

    const [[currentStock]] = await conn.query(
      `SELECT id, quantite FROM restaurant_ingredient_stocks
        WHERE ingredient_id = ? AND location_id = ? FOR UPDATE`,
      [ingredientId, locationId]
    );
    const previousQuantity = Number(currentStock?.quantite || 0);
    await conn.query(
      'UPDATE restaurant_ingredients SET nom = ?, unite = ?, prix_achat = ? WHERE id = ?',
      [nom.trim(), newUnit, price, ingredientId]
    );
    if (currentStock) {
      await conn.query(
        'UPDATE restaurant_ingredient_stocks SET quantite = ? WHERE id = ?',
        [quantity, currentStock.id]
      );
    } else {
      await conn.query(
        'INSERT INTO restaurant_ingredient_stocks (ingredient_id, location_id, quantite) VALUES (?, ?, ?)',
        [ingredientId, locationId, quantity]
      );
    }

    const unitChanged = newUnit !== ingredient.unite;
    const delta = quantity - previousQuantity;
    if (unitChanged || delta !== 0) {
      const movementType = unitChanged ? 'AJUSTEMENT' : delta > 0 ? 'ENTREE' : 'SORTIE';
      const movementQuantity = unitChanged ? quantity : Math.abs(delta);
      const movementNote = unitChanged
        ? `Modification de l’unité (${ingredient.unite} → ${newUnit}) et du stock`
        : 'Modification de la quantité du stock';
      await conn.query(
        `INSERT INTO restaurant_ingredient_stock_movements
           (ingredient_id, location_id, type_mouvement, quantite, source_module,
            created_at, stock_after, motif, user_id)
         VALUES (?, ?, ?, ?, 'MANUEL', NOW(), ?, ?, ?)`,
        [
          ingredientId,
          locationId,
          movementType,
          movementQuantity,
          quantity,
          movementNote,
          req.user?.id_admin ?? null,
        ]
      );
    }

    return { id: ingredientId, nom: nom.trim(), unite: newUnit, prix_achat: price, quantite: quantity };
  });

  return ok(res, updatedIngredient);
}

async function listRestaurantRecipesHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const [rows] = await pool.query(
    `SELECT p.id AS product_id, p.nom AS product_nom, ri.ingredient_id, ri.quantite,
            COALESCE(ri.unite, ip.unite) AS unite, ip.nom AS ingredient_nom
       FROM recipes r
       JOIN products p ON p.id = r.product_id
       JOIN recipe_items ri ON ri.recipe_id = r.id
       JOIN restaurant_ingredients ip ON ip.id = ri.ingredient_id
      WHERE p.source_module = 'RESTAURANT' AND p.type_produit = 'PRODUIT_FINI' AND p.actif = 1
      ORDER BY p.nom, ip.nom`
  );
  return ok(res, rows);
}

async function getRestaurantProductRecipeHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const [[product]] = await pool.query(
    "SELECT id FROM products WHERE id = ? AND source_module = 'RESTAURANT' AND type_produit = 'PRODUIT_FINI'",
    [req.params.id]
  );
  if (!product) throw ApiError.notFound(`Plat restaurant #${req.params.id} introuvable`);

  const [rows] = await pool.query(
    `SELECT ri.ingredient_id, ri.quantite, COALESCE(ri.unite, p.unite) AS unite,
            p.nom AS ingredient_nom, NULL AS ingredient_code, p.unite AS ingredient_unite,
            p.stock_item_type, p.stock_item_id, p.stock_location_id,
            COALESCE((SELECT source_stock.location_id
               FROM stocks source_stock
              WHERE source_stock.product_id = p.stock_item_id
              ORDER BY (source_stock.location_id = p.stock_location_id) DESC,
                       (source_stock.location_id = 12) DESC, source_stock.id
              LIMIT 1), p.stock_location_id) AS source_stock_location_id
       FROM recipes r
       JOIN recipe_items ri ON ri.recipe_id = r.id
       JOIN restaurant_ingredients p ON p.id = ri.ingredient_id
      WHERE r.product_id = ?
      ORDER BY ri.id`,
    [req.params.id]
  );
  return ok(res, rows.map((row) => ({
    ...row,
    stock_key: row.stock_item_type === 'BAR_PRODUCT'
      ? `BAR-${row.stock_item_id}`
      : row.stock_item_type === 'PRODUCT'
        ? `PROD-${row.stock_item_id}-${row.source_stock_location_id}`
        : row.stock_item_type === 'INGREDIENT'
          ? `ING-${row.stock_item_id}-${row.stock_location_id}`
          : `ING-${row.ingredient_id}-2`,
  })));
}

async function saveRestaurantProductRecipeHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const [[product]] = await pool.query(
    "SELECT id, nom FROM products WHERE id = ? AND source_module = 'RESTAURANT' AND type_produit = 'PRODUIT_FINI'",
    [req.params.id]
  );
  if (!product) throw ApiError.notFound(`Plat restaurant #${req.params.id} introuvable`);
  if (!Array.isArray(req.body?.ingredients)) {
    throw ApiError.badRequest('ingredients doit être une liste');
  }

  await withTransaction((conn) => saveRestaurantProductRecipe(
    conn,
    Number(req.params.id),
    product.nom,
    req.body.ingredients
  ));

  return ok(res, { message: 'Recette enregistrée avec succès' });
}

async function createOrderHandler(req, res) {
  console.debug('[restaurant] createOrderHandler body:', JSON.stringify(req.body));
  const { client_id, table_id, items, notes, location_type, special_person_name, hotel_reservation_id, room_id, moyen_paiement, remise_globale_pourcentage } = req.body;
  if (!items || !items.length) throw ApiError.badRequest('items requis (au moins une ligne)');
  const roomLink = await normalizeRestaurantRoomLink(location_type, hotel_reservation_id, room_id);

  try {
    if (client_id) {
      const [[client]] = await pool.query('SELECT id FROM clients WHERE id = ? LIMIT 1', [client_id]);
      if (!client) throw ApiError.badRequest(`client_id ${client_id} introuvable`);
    }

    if (table_id) {
      const [[tableRow]] = await pool.query('SELECT id FROM tables_restaurant WHERE id = ? LIMIT 1', [table_id]);
      if (!tableRow) throw ApiError.badRequest(`table_id ${table_id} introuvable`);
    }

    const restaurantItems = items.filter((item) => String(item.source_module || 'RESTAURANT').toUpperCase() !== 'BAR');
    const barItems = items.filter((item) => String(item.source_module || '').toUpperCase() === 'BAR');
    const productIds = restaurantItems.map((item) => Number(item.product_id)).filter(Boolean);
    const barProductIds = barItems.map((item) => Number(item.source_product_id)).filter(Boolean);
    if (!productIds.length && !barProductIds.length) throw ApiError.badRequest('Chaque ligne doit contenir un produit valide');
    if (productIds.length !== restaurantItems.length || barProductIds.length !== barItems.length) throw ApiError.badRequest('Identifiant produit invalide dans la commande');
    const [foundProducts] = productIds.length
      ? await pool.query(`SELECT id FROM products WHERE id IN (?)`, [productIds])
      : [[]];
    const foundIds = new Set(foundProducts.map((p) => Number(p.id)));
    const missing = productIds.filter((id) => !foundIds.has(id));
    if (missing.length) throw ApiError.badRequest(`product_id introuvable: ${missing.join(',')}`);
    const [foundBarProducts] = barProductIds.length
      ? await pool.query('SELECT bp.id FROM bar_products bp JOIN bar_stock bs ON bs.product_id = bp.id WHERE bp.id IN (?)', [barProductIds])
      : [[]];
    const foundBarIds = new Set(foundBarProducts.map((product) => Number(product.id)));
    const missingBar = barProductIds.filter((id) => !foundBarIds.has(id));
    if (missingBar.length) throw ApiError.badRequest(`Boisson introuvable ou sans stock: ${missingBar.join(',')}`);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[restaurant] validation error', err);
    throw ApiError.badRequest('Données de référence invalides');
  }

  const order = await resto.createOrderWithItems({
    clientId: client_id,
    tableId: table_id,
    items,
    notes,
    locationType: location_type,
    specialPersonName: special_person_name,
    hotelReservationId: roomLink.hotelReservationId,
    roomId: roomLink.roomId,
    moyenPaiementPrevu: moyen_paiement || null,
    remiseGlobalePourcentage: remise_globale_pourcentage,
    createdBy: req.user?.id_admin ?? req.user?.id ?? null,
    actorRole: req.user?.role,
    actorUserId: req.user?.id_admin ?? req.user?.id,
  });
  return created(res, order);
}

async function activeOrderByTableHandler(req, res) {
  const tableId = Number(req.params.tableId);
  if (!Number.isSafeInteger(tableId) || tableId < 1) {
    throw ApiError.badRequest('Identifiant de table invalide');
  }
  const order = await resto.activeOrderByTable(tableId);
  if (order && !canAccessRestaurantOrder(order, req.user)) {
    const creatorName = [order.creator_prenom, order.creator_nom].filter(Boolean).join(' ');
    const detailsAvailable = canViewRestaurantOrder(order, req.user);
    return ok(res, {
      occupied: true,
      can_add: false,
      table_id: Number(order.table_id),
      statut: order.statut,
      creator_name: creatorName || null,
      details_available: detailsAvailable,
      ...(detailsAvailable ? {
        client_nom: order.client_nom ?? null,
        client_prenom: order.client_prenom ?? null,
        special_person_name: order.special_person_name ?? null,
        created_at: order.created_at,
        montant_total: Number(order.montant_total) || 0,
        items: (order.items || []).map((item) => ({
          product_nom: item.product_nom || item.product?.nom || `Article #${item.product_id}`,
          quantite: Number(item.quantite) || 0,
          consommation: item.consommation || null,
          cuisson: item.cuisson || null,
          statut_cuisine: item.statut_cuisine || null,
        })),
      } : {}),
    });
  }
  return ok(res, order ? { ...order, occupied: true, can_add: true } : null);
}

async function updateOrderHandler(req, res) {
  const { client_id, table_id, items, notes, location_type, special_person_name, hotel_reservation_id, room_id, moyen_paiement, remise_globale_pourcentage } = req.body;
  if (!Array.isArray(items) || !items.length) throw ApiError.badRequest('items requis (au moins une ligne)');
  const roomLink = await normalizeRestaurantRoomLink(location_type, hotel_reservation_id, room_id);

  const restaurantItems = items.filter((item) => String(item.source_module || 'RESTAURANT').toUpperCase() !== 'BAR');
  const barItems = items.filter((item) => String(item.source_module || '').toUpperCase() === 'BAR');
  const productIds = restaurantItems.map((item) => Number(item.product_id)).filter(Boolean);
  const barProductIds = barItems.map((item) => Number(item.source_product_id)).filter(Boolean);
  if (!productIds.length && !barProductIds.length) throw ApiError.badRequest('Chaque ligne doit contenir un produit valide');
  if (productIds.length !== restaurantItems.length || barProductIds.length !== barItems.length) throw ApiError.badRequest('Identifiant produit invalide dans la commande');
  const [foundProducts] = productIds.length
    ? await pool.query('SELECT id FROM products WHERE id IN (?)', [productIds])
    : [[]];
  const foundIds = new Set(foundProducts.map((product) => Number(product.id)));
  const missing = productIds.filter((id) => !foundIds.has(id));
  if (missing.length) throw ApiError.badRequest(`product_id introuvable: ${missing.join(',')}`);
  const [foundBarProducts] = barProductIds.length
    ? await pool.query('SELECT bp.id FROM bar_products bp JOIN bar_stock bs ON bs.product_id = bp.id WHERE bp.id IN (?)', [barProductIds])
    : [[]];
  const foundBarIds = new Set(foundBarProducts.map((product) => Number(product.id)));
  const missingBar = barProductIds.filter((id) => !foundBarIds.has(id));
  if (missingBar.length) throw ApiError.badRequest(`Boisson introuvable ou sans stock: ${missingBar.join(',')}`);

  const order = await resto.updateOrderWithItems({
    orderId: req.params.id,
    clientId: client_id,
    tableId: table_id,
    items,
    notes,
    locationType: location_type,
    specialPersonName: special_person_name,
    hotelReservationId: roomLink.hotelReservationId,
    roomId: roomLink.roomId,
    moyenPaiementPrevu: moyen_paiement || null,
    remiseGlobalePourcentage: remise_globale_pourcentage,
    actorRole: req.user?.role,
    actorUserId: req.user?.id_admin ?? req.user?.id,
  });
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  return ok(res, order);
}

async function normalizeRestaurantRoomLink(locationType, reservationId, roomId) {
  if (String(locationType || '').trim().toUpperCase() !== 'CHAMBRE') {
    return { hotelReservationId: null, roomId: null };
  }
  const normalizedReservationId = Number(reservationId);
  const normalizedRoomId = Number(roomId);
  if (!Number.isSafeInteger(normalizedReservationId) || normalizedReservationId <= 0
      || !Number.isSafeInteger(normalizedRoomId) || normalizedRoomId <= 0) {
    throw ApiError.badRequest('Sélectionnez un client déjà arrivé et sa chambre.');
  }
  const [[reservation]] = await pool.query(
    'SELECT id FROM reservations WHERE id = ? AND room_id = ? LIMIT 1',
    [normalizedReservationId, normalizedRoomId]
  );
  if (!reservation) throw ApiError.badRequest('La réservation sélectionnée ne correspond pas à cette chambre.');
  return { hotelReservationId: normalizedReservationId, roomId: normalizedRoomId };
}

async function orderDetailHandler(req, res) {
  const order = await resto.orderWithItems(req.params.id);
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  if (!canViewRestaurantOrder(order, req.user)) {
    throw ApiError.forbidden('Cette commande ne fait pas partie de vos commandes.');
  }
  return ok(res, order);
}

async function orderByIdHandler(req, res) {
  const order = await resto.orderWithItems(req.params.id);
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  if (!canViewRestaurantOrder(order, req.user)) {
    throw ApiError.forbidden('Cette commande ne fait pas partie de vos commandes.');
  }
  return ok(res, order);
}

async function orderInvoiceHandler(req, res) {
  const order = await resto.orderWithItems(req.params.id);
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  if (!canAccessRestaurantOrder(order, req.user)) {
    throw ApiError.forbidden('Cette commande ne fait pas partie de vos commandes.');
  }

  let client = null;
  if (order.client_id) {
    const [[c]] = await pool.query('SELECT * FROM clients WHERE id = ? LIMIT 1', [order.client_id]);
    client = c || null;
  }

  const rows = order.items || [];
  const total = Number(order.montant_total || rows.reduce((s, r) => s + Number(r.quantite) * Number(r.prix_unitaire || 0), 0));

  const date = order.created_at ? new Date(order.created_at).toLocaleString() : '';
  const tableNum = order.table_numero || '';

  const rowsHtml = rows
    .map((r, idx) => {
      const qty = Number(r.quantite || 0);
      const pu = Number(r.prix_unitaire || 0);
      const lineTotal = (qty * pu).toFixed(2);
      const cuisson = r.cuisson ? ` (${escapeHtml(r.cuisson)})` : '';
      return `
        <tr>
          <td class="cell-center">${idx + 1}</td>
          <td>${escapeHtml(r.product_nom || `#${r.product_id || ''}`)}${cuisson}</td>
          <td class="cell-center">${qty}</td>
          <td class="cell-right">${pu.toFixed(2)}</td>
          <td class="cell-right">${lineTotal}</td>
        </tr>`;
    })
    .join('');

  const clientBlock = client
    ? `<div class="client"><strong>Client</strong><div>${escapeHtml((client.nom || client.name || '') + (client.prenom ? ' ' + client.prenom : ''))}</div><div>${escapeHtml(client.telephone || client.phone || '')}</div><div>${escapeHtml(client.email || '')}</div></div>`
    : '';

  const notesBlock = order.notes
    ? `<div class="notes" style="margin-top:6px;padding:4px;background:#f9f9f9;border:1px solid #ddd;font-size:11px;"><strong>Notes:</strong> ${escapeHtml(order.notes)}</div>`
    : '';

  const html = `<!doctype html>
  <html>
    <head>
      <meta charset="utf-8">
      <title>Facture #${order.id}</title>
      <style>
        body{font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#000;margin:0;padding:12px}
        .invoice{max-width:380px;margin:0 auto;background:#fff;padding:8px}
        h2{margin:6px 0;font-size:16px;text-align:center}
        .meta{font-size:12px;margin-bottom:6px}
        .client{font-size:12px;margin-bottom:6px}
        table{width:100%;border-collapse:collapse;font-size:12px}
        thead th, tbody td{border:1px solid #000;padding:6px}
        thead th{background:#f0f0f0}
        .cell-right{text-align:right}
        .cell-center{text-align:center}
        .footer{margin-top:8px;font-size:11px;text-align:center;color:#444}
        @media print{body{padding:0} .invoice{box-shadow:none}}
      </style>
    </head>
    <body>
      <div class="invoice">
        <h2>Facture #${order.id}</h2>
        <div class="meta">
          <div>Date: ${date}</div>
          <div>Table: ${tableNum}</div>
        </div>
        ${clientBlock}
        ${notesBlock}
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Article</th>
              <th>Qté</th>
              <th>P.U</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
        <div style="text-align:right;margin-top:8px;font-weight:bold;font-size:14px">
          Total: ${total.toFixed(2)} MGA
        </div>
        <div class="footer">
          Merci de votre visite !
        </div>
      </div>
    </body>
  </html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

async function orderInvoicePdfHandler(req, res) {
  const order = await resto.orderWithItems(req.params.id);
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  if (!canAccessRestaurantOrder(order, req.user)) {
    throw ApiError.forbidden('Cette commande ne fait pas partie de vos commandes.');
  }

  let client = null;
  if (order.client_id) {
    const [[c]] = await pool.query('SELECT * FROM clients WHERE id = ? LIMIT 1', [order.client_id]);
    client = c || null;
  }

  const rows = order.items || [];
  const total = Number(order.montant_total || rows.reduce((s, r) => s + Number(r.quantite) * Number(r.prix_unitaire || 0), 0));

  const date = order.created_at ? new Date(order.created_at).toLocaleString() : '';
  const tableNum = order.table_numero || '';

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=facture_${order.id}.pdf`);

  const doc = new PDFDocument({ margin: 30, size: [200, 300] });
  doc.pipe(res);

  doc.fontSize(12).text(`Facture #${order.id}`, { align: 'center' });
  doc.moveDown();
  doc.fontSize(10).text(`Date: ${date}`);
  doc.text(`Table: ${tableNum}`);
  doc.moveDown();

  if (client) {
    doc.text(`Client: ${client.nom || client.name || ''} ${client.prenom || ''}`);
    doc.text(`Tel: ${client.telephone || client.phone || ''}`);
    doc.moveDown();
  }

  if (order.notes) {
    doc.text(`Notes: ${order.notes}`);
    doc.moveDown();
  }

  doc.fontSize(9);
  const tableTop = doc.y;
  const headers = ['#', 'Article', 'Qté', 'P.U', 'Total'];
  const colWidths = [15, 60, 20, 25, 25];
  let x = 0;
  headers.forEach((header, i) => {
    doc.text(header, x, tableTop, { width: colWidths[i] });
    x += colWidths[i];
  });
  doc.moveDown();

  rows.forEach((r, idx) => {
    const qty = Number(r.quantite || 0);
    const pu = Number(r.prix_unitaire || 0);
    const lineTotal = qty * pu;
    x = 0;
    doc.text(`${idx + 1}`, x, doc.y, { width: colWidths[0] });
    x += colWidths[0];
    doc.text(r.product_nom || `#${r.product_id}`, x, doc.y, { width: colWidths[1] });
    x += colWidths[1];
    doc.text(qty.toString(), x, doc.y, { width: colWidths[2] });
    x += colWidths[2];
    doc.text(pu.toFixed(2), x, doc.y, { width: colWidths[3] });
    x += colWidths[3];
    doc.text(lineTotal.toFixed(2), x, doc.y, { width: colWidths[4] });
    doc.moveDown();
  });

  doc.moveDown();
  doc.fontSize(12).text(`Total: ${total.toFixed(2)} MGA`, { align: 'right' });
  doc.fontSize(9).text('Merci de votre visite !', { align: 'center' });

  doc.end();
}

async function ordersInProgressHandler(req, res) {
  const ownerId = getRestaurantOrderOwnerId(req.user);
  if (ownerId === null) {
    throw ApiError.forbidden('Identifiant utilisateur invalide pour consulter les commandes.');
  }
  const ownerFilter = ownerId === undefined
    ? ''
    : String(req.user?.role || '').toLowerCase() === 'hotesse'
      ? ' AND o.created_by = ?'
      : " AND (o.created_by = ? OR o.statut IN ('EN_COURS', 'PRETE'))";
  const params = ownerId === undefined ? [] : [ownerId];
  const [rows] = await pool.query(
    `SELECT o.*, c.nom as client_nom, c.prenom as client_prenom,
            t.numero as table_numero,
            u.nom as creator_nom, u.prenom as creator_prenom, u.role as creator_role
       FROM orders o
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN tables_restaurant t ON t.id = o.table_id
       LEFT JOIN users u ON u.id_admin = o.created_by
      WHERE o.source_module = 'RESTAURANT' AND o.statut != 'ANNULEE' AND o.statut != 'PAYEE'${ownerFilter}
      ORDER BY o.created_at ASC`,
    params
  );
  return ok(res, rows);
}

async function closeAllRestaurantOrdersHandler(req, res) {
  const { order_ids } = req.body || {};
  if (!Array.isArray(order_ids)) {
    throw ApiError.badRequest('order_ids doit être une liste');
  }
  const result = await resto.closeAllRestaurantOrders(order_ids);
  return ok(res, { message: `${result.closed_orders} commandes clôturées`, ...result });
}

async function restaurantStockHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const locationId = Number(req.query.location_id) || 8;
  if (![8, 9, 12].includes(locationId)) {
    throw ApiError.badRequest('Le stock Restaurant est disponible uniquement pour Cuisine RDC, Cuisine Rooftop et Production.');
  }
  const [rows] = await pool.query(
    `SELECT 'INGREDIENT' AS item_type, i.id AS ingredient_id, NULL AS product_id,
            i.nom AS product_nom, i.unite, s.quantite, s.location_id,
            l.nom AS location_nom, NULL AS type_produit, i.prix_achat
       FROM restaurant_ingredients i
       JOIN restaurant_ingredient_stocks s ON s.ingredient_id = i.id AND s.location_id = ?
       LEFT JOIN stock_locations l ON l.id = s.location_id
      WHERE i.actif = 1
      ORDER BY product_nom`,
    [locationId]
  );
  return ok(res, rows);
}

async function restaurantStockMovementsHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const locationId = Number(req.query.location_id) || 8;
  if (![8, 9, 12].includes(locationId)) {
    throw ApiError.badRequest('L’historique Restaurant est disponible uniquement pour Cuisine RDC, Cuisine Rooftop et Production.');
  }
  const [rows] = await pool.query(
    `SELECT 'INGREDIENT' AS item_type, m.ingredient_id, NULL AS product_id,
            i.nom AS product_nom, m.type_mouvement, m.quantite, m.created_at,
            m.stock_after, m.motif, u.nom AS user_nom
       FROM restaurant_ingredient_stock_movements m
       JOIN restaurant_ingredients i ON i.id = m.ingredient_id
       LEFT JOIN users u ON u.id_admin = m.user_id
      WHERE m.location_id = ?
      UNION ALL
      SELECT 'PRODUCT' AS item_type, NULL AS ingredient_id, m.product_id,
            p.nom AS product_nom, m.type_mouvement, m.quantite, m.created_at,
            m.stock_after, m.motif, u.nom AS user_nom
       FROM stock_movements m
       JOIN products p ON p.id = m.product_id
       LEFT JOIN users u ON u.id_admin = m.user_id
      WHERE m.location_id = ? AND p.source_module = 'RESTAURANT'
      ORDER BY created_at DESC, id DESC
      LIMIT 100`,
    [locationId, locationId]
  );
  return ok(res, rows);
}

async function adjustRestaurantStockHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const { ingredient_id, product_id, location_id, type_mouvement, quantite, source_module, motif } = req.query;
  
  if (!ingredient_id && !product_id) {
    throw ApiError.badRequest('ingredient_id ou product_id requis');
  }
  if (ingredient_id) {
    throw ApiError.badRequest('Modifiez un ingrédient depuis son action « Modifier » dans le stock Restaurant.');
  }
  if (!location_id) throw ApiError.badRequest('location_id requis');
  if (!type_mouvement || !['ENTREE', 'SORTIE', 'AJUSTEMENT'].includes(type_mouvement)) {
    throw ApiError.badRequest('type_mouvement doit être ENTREE, SORTIE ou AJUSTEMENT');
  }
  if (!quantite || Number(quantite) <= 0) throw ApiError.badRequest('quantite doit être positive');

  await stock.recordMovement({
    productId: Number(product_id),
    locationId: Number(location_id),
    type: type_mouvement,
    quantite: Number(quantite),
    sourceModule: source_module || 'MANUEL',
    motif,
    userId: req.user?.id_admin,
    allowNegative: true,
  });

  return ok(res, { message: 'Stock ajusté avec succès' });
}

async function removeRestaurantStockHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const { ingredient_id, product_id, location_id } = req.query;
  
  if (!ingredient_id && !product_id) {
    throw ApiError.badRequest('ingredient_id ou product_id requis');
  }
  const locationId = Number(location_id) || 2; // Restaurant location par défaut

  if (ingredient_id) {
    await withTransaction(async (conn) => {
      // Supprimer les références dans les recettes (cascade)
      await conn.query('DELETE FROM recipe_items WHERE ingredient_id = ?', [ingredient_id]);
      
      // Nettoyer les recettes vides
      await conn.query(
        'DELETE r FROM recipes r LEFT JOIN recipe_items ri ON ri.recipe_id = r.id WHERE ri.id IS NULL'
      );

      const [[stock]] = await conn.query(
        'SELECT quantite FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ?',
        [ingredient_id, locationId]
      );
      if (stock && Number(stock.quantite) > 0) {
        await resto.recordRestaurantIngredientMovement(conn, {
          ingredientId: Number(ingredient_id),
          locationId: locationId,
          type: 'SORTIE',
          quantite: Number(stock.quantite),
          sourceModule: 'MANUEL',
          motif: 'Suppression depuis la page Stock',
          userId: req.user?.id_admin,
        });
      }
      await conn.query(
        'DELETE FROM restaurant_ingredient_stocks WHERE ingredient_id = ? AND location_id = ?',
        [ingredient_id, locationId]
      );
      // Désactiver l'ingrédient au lieu de le supprimer (évite les contraintes legacy_product_id)
      await conn.query(
        'UPDATE restaurant_ingredients SET actif = 0 WHERE id = ?',
        [ingredient_id]
      );
    });
  } else {
    // Gestion directe pour les produits du restaurant
    await withTransaction(async (conn) => {
      const [[stockRow]] = await conn.query(
        'SELECT * FROM stocks WHERE product_id = ? AND location_id = ?',
        [product_id, locationId]
      );
      
      if (stockRow) {
        // Le stock existe, on peut le supprimer
        if (Number(stockRow.quantite) > 0) {
          await stock.recordMovement({
            productId: Number(product_id),
            locationId: locationId,
            type: 'SORTIE',
            quantite: Number(stockRow.quantite),
            sourceModule: 'MANUEL',
            motif: 'Suppression depuis la page Stock',
            userId: req.user?.id_admin,
            allowNegative: true,
            conn,
          });
        }
        await conn.query('DELETE FROM stocks WHERE id = ?', [stockRow.id]);
      }
      
      // Désactiver le produit dans la table products
      await conn.query(
        'UPDATE products SET actif = 0 WHERE id = ? AND source_module = "RESTAURANT"',
        [product_id]
      );
    });
  }

  return ok(res, { message: 'Article supprimé du stock' });
}

async function consumeRestaurantPortionHandler(req, res) {
  const { product_id, location_id, portion_size, portion_unit } = req.body;
  if (!product_id || !location_id || !portion_size) {
    throw ApiError.badRequest('product_id, location_id et portion_size requis');
  }
  const result = await stock.consumePortion({
    productId: Number(product_id),
    locationId: Number(location_id),
    portionSize: Number(portion_size),
    portionUnit: portion_unit || 'g',
  });
  return ok(res, result);
}

async function getRestaurantPurchasesHandler(req, res) {
  const [rows] = await pool.query(
    `SELECT p.id, s.nom AS supplier_nom, p.montant_total, p.statut, p.created_at
       FROM purchases p
       LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE p.statut = 'RECU'
      ORDER BY p.created_at DESC
      LIMIT 50`
  );
  return ok(res, rows);
}

async function getRestaurantPurchaseByIdHandler(req, res) {
  const [[purchase]] = await pool.query(
    `SELECT p.*, s.nom AS supplier_nom
       FROM purchases p
       LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE p.id = ?`,
    [req.params.id]
  );
  if (!purchase) throw ApiError.notFound(`Achat #${req.params.id} introuvable`);

  const [items] = await pool.query(
    `SELECT pi.*, pr.nom AS product_nom, pr.unite
       FROM purchase_items pi
       JOIN products pr ON pr.id = pi.product_id
      WHERE pi.purchase_id = ?`,
    [req.params.id]
  );

  return ok(res, { ...purchase, items });
}

async function createRestaurantPurchaseHandler(req, res) {
  const { supplier_id, location_id, items } = req.body;
  if (!Array.isArray(items) || !items.length) {
    throw ApiError.badRequest('items requis');
  }
  const result = await stock.createPurchaseWithItems({
    supplierId: supplier_id,
    locationId: location_id || 2,
    items,
    sourceModule: 'RESTAURANT',
  });
  return created(res, result);
}

async function menuHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const [rows] = await pool.query(
    `SELECT p.*, c.nom AS category_nom,
            CASE WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour' THEN NULL
            ELSE COALESCE(
              (SELECT service_stock.quantite FROM stocks service_stock
                WHERE service_stock.product_id = p.id
                  AND (
                    service_stock.location_id IN (2, 11)
                    OR (service_stock.location_id = 12 AND LOWER(TRIM(COALESCE(c.nom, ''))) = 'production')
                    OR (service_stock.location_id IN (9, 12) AND LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour')
                  )
                ORDER BY CASE WHEN service_stock.quantite > 0 THEN 0 ELSE 1 END,
                         CASE WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour' AND service_stock.location_id = 9 THEN 0
                              WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour' AND service_stock.location_id = 12 THEN 1
                              WHEN service_stock.location_id = 2 THEN 2
                              WHEN service_stock.location_id = 11 THEN 3
                              ELSE 4 END
                LIMIT 1),
              CASE WHEN LOWER(TRIM(COALESCE(c.nom, ''))) = 'production'
                THEN (SELECT production.quantite FROM stocks production
                       WHERE production.product_id = p.id AND production.location_id = 12 LIMIT 1)
                ELSE NULL END
            ) END AS quantite_stock,
            EXISTS (SELECT 1 FROM recipes r JOIN recipe_items ri ON ri.recipe_id = r.id WHERE r.product_id = p.id) AS stock_suivi_recette
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.actif = 1
        AND (
          (p.source_module = 'RESTAURANT' AND p.type_produit = 'PRODUIT_FINI')
          OR EXISTS (
            SELECT 1
              FROM stocks s
             WHERE s.product_id = p.id
               AND (
                 s.location_id = 11
                 OR (s.location_id = 2 AND p.source_module = 'RESTAURANT' AND p.type_produit = 'PRODUIT_FINI')
                 OR (s.location_id IN (9, 12) AND LOWER(TRIM(COALESCE(c.nom, ''))) = 'plat du jour')
               )
               AND s.quantite > 0
          )
        )
      ORDER BY c.nom, p.nom`
  );
  return ok(res, rows);
}

async function updateOrderStatusHandler(req, res) {
  const { statut } = req.body;
  if (!statut || !['EN_COURS', 'PRETE', 'SERVIE', 'ANNULEE'].includes(statut)) {
    throw ApiError.badRequest('statut invalide');
  }
  if (['PRETE', 'SERVIE'].includes(statut)) {
    throw ApiError.badRequest('Mettez à jour chaque article depuis le détail de la commande.');
  }

  await resto.ensureRestaurantSchema();
  let updatedStatus = statut;
  await withTransaction(async (conn) => {
    const [[order]] = await conn.query(
      'SELECT * FROM orders WHERE id = ? AND source_module = "RESTAURANT" LIMIT 1 FOR UPDATE',
      [req.params.id]
    );
    if (!order) throw ApiError.notFound('Commande introuvable');
    if (String(order.statut || '').toUpperCase() === statut) {
      updatedStatus = statut;
      return;
    }
    if (statut === 'ANNULEE' && !canCancelRestaurantOrder(order, req.user)) {
      throw ApiError.forbidden('Seule l’hôtesse propriétaire peut annuler une commande en attente ; le manager ou l’admin peut annuler toute commande non payée.');
    }
    if (statut === 'EN_COURS' && !canUserStartRestaurantOrder(req.user)) {
      throw ApiError.forbidden('Votre rôle ne permet pas de démarrer une commande.');
    }
    if (statut === 'PRETE' && !['admin', 'manager', 'croupier', 'caisse', 'caissier'].includes(String(req.user?.role || '').toLowerCase())) {
      throw ApiError.forbidden('La caisse, la direction ou l’administrateur peut marquer la commande prête.');
    }
    if (statut === 'SERVIE' && !canUserServeRestaurantOrder(req.user)) {
      throw ApiError.forbidden('Votre rôle ne permet pas de servir une commande.');
    }
    if (statut === 'SERVIE' && !canViewRestaurantOrder(order, req.user)) {
      throw ApiError.forbidden('Cette commande n’est pas visible pour votre rôle.');
    }
    if (statut !== 'ANNULEE' && statut !== 'SERVIE' && !canAccessRestaurantOrder(order, req.user)) {
      throw ApiError.forbidden('Seule l’hôtesse qui a créé cette commande peut modifier son statut.');
    }
    if (!isAllowedRestaurantStatusTransition(order.statut, statut)) {
      throw ApiError.conflict(`La commande a déjà changé d’état (${order.statut}). Actualisez la liste avant de réessayer.`);
    }
    if (canonicalOrderStatus(order.statut) === canonicalOrderStatus(statut)) {
      return;
    }
    if (statut === 'PRETE' || statut === 'SERVIE') {
      const [[pendingKitchenItems]] = await conn.query(
        `SELECT COUNT(*) AS total
           FROM order_items oi
           JOIN products p ON p.id = oi.product_id AND p.envoyer_en_cuisine = 1
          WHERE oi.order_id = ? AND oi.statut_cuisine <> 'PRETE'`,
        [req.params.id]
      );
      const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
      if (statut === 'PRETE' && !isAdmin && Number(pendingKitchenItems.total) > 0) {
        throw ApiError.conflict('La cuisine doit d’abord marquer tous les plats comme prêts.');
      }
      if (statut === 'SERVIE' && !isAdmin && !canServeRestaurantOrder(order.statut, pendingKitchenItems.total)) {
        throw ApiError.conflict('La cuisine doit d’abord marquer tous les plats comme prêts.');
      }
    }

    if (statut === 'EN_COURS') {
      const [[kitchenItems]] = await conn.query(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN oi.statut_cuisine <> 'PRETE' THEN 1 ELSE 0 END), 0) AS pending
           FROM order_items oi
           JOIN products p ON p.id = oi.product_id AND p.envoyer_en_cuisine = 1
          WHERE oi.order_id = ?`,
        [req.params.id]
      );
      updatedStatus = 'EN_COURS';
    }
    
    // Si on annule une commande avec stock déduit, rétablir le stock
    if (statut === 'ANNULEE' && order.stock_deducted_at && order.statut !== 'ANNULEE') {
      await resto.restoreOrderIngredients(conn, Number(req.params.id), `Annulation commande restaurant #${req.params.id}`);
    }
    
    await conn.query(
      statut === 'EN_COURS'
        ? 'UPDATE orders SET statut = ?, started_at = NOW(), started_by = ? WHERE id = ?'
        : 'UPDATE orders SET statut = ? WHERE id = ?',
      statut === 'EN_COURS'
        ? [updatedStatus, Number(req.user?.id_admin ?? req.user?.id) || null, req.params.id]
        : [updatedStatus, req.params.id]
    );
    if (['PAYEE', 'PAYE', 'ANNULEE'].includes(String(updatedStatus).toUpperCase()) && order.table_id) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [order.table_id, req.params.id]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
      }
    }
  });
  
  return ok(res, { message: 'Statut mis à jour', statut: updatedStatus });
}

async function kitchenOrdersHandler(req, res) {
  const [restaurantOrders, barKitchenOrders] = await Promise.all([resto.getKitchenOrders(), barOrders.getBarKitchenOrders()]);
  return ok(res, [...restaurantOrders, ...barKitchenOrders].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)));
}

async function markKitchenOrderItemReadyHandler(req, res) {
  const itemId = Number(req.params.itemId);
  if (!Number.isSafeInteger(itemId) || itemId < 1) {
    throw ApiError.badRequest('Identifiant d’article invalide.');
  }
  const sourceModule = String(req.query?.module || 'RESTAURANT').toUpperCase();
  if (sourceModule === 'BAR') return ok(res, await barOrders.markBarKitchenItemReady(itemId, req.user));
  return ok(res, await resto.markRestaurantKitchenItemReady(itemId, req.user));
}

async function updateRestaurantOrderItemStatusHandler(req, res) {
  const itemId = Number(req.params.itemId);
  if (!Number.isSafeInteger(itemId) || itemId < 1) throw ApiError.badRequest('Identifiant d’article invalide.');
  return ok(res, await resto.updateRestaurantOrderItemStatus(itemId, req.body?.statut, req.user));
}

async function removeOrderHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const [[order]] = await pool.query(
    `SELECT o.statut,
            (SELECT COUNT(*) FROM payments p WHERE p.order_id = o.id) AS payment_count
       FROM orders o
      WHERE o.id = ? AND o.source_module = 'RESTAURANT'
      LIMIT 1`,
    [req.params.id]
  );
  if (!order) throw ApiError.notFound('Commande introuvable');
  if (['PAYE', 'PAYEE'].includes(String(order.statut).toUpperCase()) || Number(order.payment_count) > 0) {
    throw ApiError.conflict('Une commande ayant un paiement doit rester dans l’historique ; annulez-la si nécessaire.');
  }
  const deleted = await resto.Orders.remove(req.params.id);
  if (!deleted) throw ApiError.notFound('Commande introuvable');
  return noContent(res);
}

async function mergeRestaurantOrdersHandler(req, res) {
  const result = await resto.mergeRestaurantOrders(req.body?.source_order_id, req.body?.target_order_id);
  return ok(res, result);
}

async function historyTotalHandler(req, res) {
  await resto.ensureRestaurantSchema();
  await ensureRestaurantSaleHides();
  const { dateFrom, dateTo } = getRestaurantHistoryDateRange(req.query);
  const role = String(req.user?.role || '').trim().toLowerCase();
  const userId = Number(req.user?.id_admin ?? req.user?.id);
  const conditions = [
    "o.source_module = 'RESTAURANT'",
    'NOT EXISTS (SELECT 1 FROM restaurant_sale_hidden_orders hidden WHERE hidden.order_id = o.id)',
  ];
  const params = [];
  if (role !== 'admin') {
    if (!Number.isSafeInteger(userId) || userId < 1) {
      throw ApiError.forbidden('Identifiant utilisateur invalide pour consulter cet historique.');
    }
    if (['caisse', 'caissier'].includes(role)) {
      conditions.push('p.created_by = ?');
      params.push(userId);
    } else if (['hotesse', 'serveur'].includes(role)) {
      conditions.push('o.created_by = ?');
      params.push(userId);
    } else {
      throw ApiError.forbidden('Vous ne pouvez consulter que l’historique de paiement qui vous est attribué.');
    }
  }
  if (dateFrom) {
    conditions.push('COALESCE(p.date_paiement, o.created_at) >= ?');
    params.push(`${dateFrom} 00:00:00`);
  }
  if (dateTo) {
    conditions.push('COALESCE(p.date_paiement, o.created_at) < DATE_ADD(?, INTERVAL 1 DAY)');
    params.push(dateTo);
  }

  const [payments] = await pool.query(
    `SELECT p.id AS payment_id, p.order_id,
            COALESCE(p.date_paiement, o.created_at) AS date_paiement,
            p.montant, p.moyen_paiement, p.credit_person, t.numero AS table_numero, o.location_type,
            p.payment_group_id, p.reversal_of_payment_id, p.correction_of_payment_id, p.correction_reason,
            p.created_by, p.cashier_session_id,
            o.created_by AS order_created_by,
            creator.nom AS creator_nom, creator.prenom AS creator_prenom,
            cashier.nom AS cashier_nom, cashier.prenom AS cashier_prenom,
            EXISTS(SELECT 1 FROM payments reversed WHERE reversed.reversal_of_payment_id = p.id) AS is_reversed
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       LEFT JOIN tables_restaurant t ON t.id = o.table_id
       LEFT JOIN users creator ON creator.id_admin = o.created_by
       LEFT JOIN users cashier ON cashier.id_admin = p.created_by
      WHERE ${conditions.join(' AND ')}
      ORDER BY COALESCE(p.date_paiement, o.created_at) DESC, p.id DESC`,
    params
  );
  let activeSession = null;
  if (['caisse', 'caissier'].includes(String(req.user?.role || '').toLowerCase()) && userId > 0) {
    const [[session]] = await pool.query(
      `SELECT id, user_id, fermeture_at FROM restaurant_sessions
       WHERE user_id = ? AND fermeture_at IS NULL
       ORDER BY ouverture_at DESC LIMIT 1`,
      [userId]
    );
    activeSession = session || null;
  }
  const authorizedPayments = payments.map((payment) => ({
    ...payment,
    can_correct: Number(payment.montant) > 0
      && !Number(payment.is_reversed)
      && !Number(payment.reversal_of_payment_id)
      && canCorrectRestaurantPayment(payment, req.user, activeSession),
  }));
  let items = [];
  if (authorizedPayments.length > 0) {
    const orderIds = [...new Set(authorizedPayments.map((payment) => Number(payment.order_id)))];
    const placeholders = orderIds.map(() => '?').join(', ');
    [items] = await pool.query(
      `SELECT oi.id, oi.order_id, oi.quantite, oi.prix_unitaire,
              COALESCE(oi.product_nom, p.nom, bp.nom) AS product_nom,
              COALESCE(c.nom, bp.categorie) AS category_nom
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
        WHERE oi.order_id IN (${placeholders})
        ORDER BY oi.order_id, oi.id`,
      orderIds
    );
  }

  return ok(res, buildRestaurantHistoryResponse(authorizedPayments, items));
}

async function openCashierHandler(req, res) {
  const { cashier_id, fond_initial } = req.body;
  const [result] = await pool.query(
    `INSERT INTO restaurant_sessions (cashier_id, user_id, ouverture_at, fond_initial)
     VALUES (?, ?, NOW(), ?)`,
    [cashier_id, req.user?.id_admin, fond_initial]
  );
  return created(res, result);
}

async function closeCashierHandler(req, res) {
  const { fond_final } = req.body;
  const [session] = await pool.query(
    'SELECT id FROM restaurant_sessions WHERE id = ? AND fermeture_at IS NULL',
    [req.params.id]
  );
  if (!session.length) throw ApiError.notFound('Session introuvable ou déjà fermée');

  const ecart = Number(fond_final) - Number(session[0].fond_initial);
  await pool.query(
    'UPDATE restaurant_sessions SET fermeture_at = NOW(), fond_final = ?, ecart = ? WHERE id = ?',
    [fond_final, ecart, req.params.id]
  );
  return ok(res, { message: 'Session fermée', ecart });
}

async function cashierStatusHandler(req, res) {
  const [[session]] = await pool.query(
    `SELECT s.*, c.nom AS cashier_nom
       FROM restaurant_sessions s
       LEFT JOIN restaurant_cashiers c ON c.id = s.cashier_id
      WHERE s.fermeture_at IS NULL
      ORDER BY s.ouverture_at DESC
      LIMIT 1`
  );
  return ok(res, session || null);
}

async function processPaymentHandler(req, res) {
  const {
    order_id,
    moyen_paiement,
    montant,
    payments: requestedPayments,
    remise_globale_pourcentage: requestedDiscount,
  } = req.body;
  await resto.ensureRestaurantSchema();
  const actorId = Number(req.user?.id_admin) || null;
  const result = await withTransaction(async (conn) => {
    const [[order]] = await conn.query(
      'SELECT id, table_id, montant_total, remise_globale_pourcentage, statut, location_type, hotel_reservation_id, room_id FROM orders WHERE id = ? AND source_module = "RESTAURANT" FOR UPDATE',
      [order_id]
    );
    if (!order) throw ApiError.notFound('Commande introuvable');
    if (String(order.location_type || '').trim().toUpperCase() === 'CHAMBRE'
        || Number(order.hotel_reservation_id) > 0
        || Number(order.room_id) > 0) {
      throw ApiError.conflict('Les commandes Chambre sont ajoutées au compte Hôtel et ne peuvent pas être encaissées au Restaurant.');
    }

    if (!['SERVIE', 'PAYE', 'PAYEE'].includes(String(order.statut).toUpperCase())) {
      throw ApiError.conflict('La commande doit être servie avant l’encaissement.');
    }

    const [[paymentSummary]] = await conn.query(
      'SELECT COALESCE(SUM(montant), 0) AS montant_paye, COUNT(*) AS payment_count FROM payments WHERE order_id = ?',
      [order_id]
    );
    const montantPaye = Number(paymentSummary.montant_paye || 0);
    if (requestedDiscount !== undefined) {
      if (!canManageOrderDiscount(req.user?.role)) {
        throw ApiError.forbidden('Seuls la caisse et les administrateurs peuvent appliquer une remise.');
      }
      let discountPercent;
      try {
        discountPercent = normalizeOrderDiscountPercent(requestedDiscount);
      } catch (error) {
        throw ApiError.badRequest(error.message);
      }
      if (Number(paymentSummary.payment_count) > 0
          && discountPercent !== Number(order.remise_globale_pourcentage || 0)) {
        throw ApiError.conflict('La remise ne peut plus être modifiée après un premier encaissement.');
      }
      const [[itemsSubtotal]] = await conn.query(
        'SELECT COALESCE(SUM(quantite * prix_unitaire), 0) AS subtotal FROM order_items WHERE order_id = ?',
        [order_id]
      );
      const total = calculateDiscountedOrderTotal(Number(itemsSubtotal.subtotal || 0), discountPercent);
      await conn.query(
        'UPDATE orders SET montant_total = ?, remise_globale_pourcentage = ? WHERE id = ?',
        [total, discountPercent, order_id]
      );
      order.montant_total = total;
      order.remise_globale_pourcentage = discountPercent;
      if (total === 0 && Number(paymentSummary.payment_count) === 0) {
        const nouveauStatut = getRestaurantPaymentStatus(order.statut, 0);
        await conn.query(
          'UPDATE orders SET statut = ?, paid_at = NOW(), paid_by = ? WHERE id = ?',
          [nouveauStatut, actorId, order_id]
        );
        if (order.table_id) {
          const [[activeOrder]] = await conn.query(
            `SELECT COUNT(*) AS total FROM orders
             WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
               AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
            [order.table_id, order_id]
          );
          if (Number(activeOrder.total) === 0) {
            await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
          }
        }
        return {
          payment_ids: [],
          montant_encaisse: 0,
          solde_restant: 0,
          payee: true,
        };
      }
    }
    const soldeRestant = Math.max(0, Number(order.montant_total || 0) - montantPaye);
    if (soldeRestant <= 0) throw ApiError.conflict('Cette commande est déjà entièrement réglée.');

    const paymentItems = Array.isArray(requestedPayments)
      ? requestedPayments
      : [{
        moyen_paiement,
        montant: montant === undefined || montant === null ? soldeRestant : montant,
      }];
    let normalized;
    try {
      normalized = normalizeRestaurantPayments(paymentItems, soldeRestant);
    } catch (error) {
      throw ApiError.badRequest(error.message);
    }

    let activeSessionId = null;
    if (actorId) {
      const [[session]] = await conn.query(
        `SELECT id FROM restaurant_sessions
         WHERE user_id = ? AND fermeture_at IS NULL
         ORDER BY ouverture_at DESC LIMIT 1`,
        [actorId]
      );
      activeSessionId = session?.id || null;
    }
    const paymentIds = [];
    let paymentGroupId = null;
    for (const paymentItem of normalized.payments) {
      const [payment] = await conn.query(
        `INSERT INTO payments
          (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id, payment_group_id)
         VALUES (?, ?, ?, ?, NOW(), ?, ?, ?)`,
        [order_id, paymentItem.moyen_paiement, paymentItem.credit_person, paymentItem.montant, actorId, activeSessionId, paymentGroupId]
      );
      paymentIds.push(payment.insertId);
      if (paymentGroupId === null) {
        paymentGroupId = payment.insertId;
        await conn.query('UPDATE payments SET payment_group_id = ? WHERE id = ?', [paymentGroupId, payment.insertId]);
      }
    }

    const nouveauSolde = Math.max(0, soldeRestant - normalized.total);
    const nouveauStatut = getRestaurantPaymentStatus(order.statut, nouveauSolde);
    if (nouveauSolde === 0) {
      await conn.query('UPDATE orders SET statut = ?, paid_at = NOW(), paid_by = ? WHERE id = ?', [nouveauStatut, actorId, order_id]);
    } else if (nouveauStatut !== String(order.statut).toUpperCase()) {
      await conn.query('UPDATE orders SET statut = ?, paid_at = NOW(), paid_by = ? WHERE id = ?', [nouveauStatut, actorId, order_id]);
    } else {
      await conn.query('UPDATE orders SET paid_at = NOW(), paid_by = ? WHERE id = ?', [actorId, order_id]);
    }
    if (nouveauSolde === 0 && order.table_id) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [order.table_id, order_id]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
      }
    }
    return {
      payment_ids: paymentIds,
      montant_encaisse: normalized.total,
      solde_restant: nouveauSolde,
      payee: nouveauSolde === 0,
    };
  });

  return created(res, result);
}

async function correctPaymentHandler(req, res) {
  await resto.ensureRestaurantSchema();
  const actorId = Number(req.user?.id_admin) || null;
  const role = String(req.user?.role || '').toLowerCase();
  const result = await withTransaction(async (conn) => {
    const [[payment]] = await conn.query(
      `SELECT p.id, p.order_id, p.moyen_paiement, p.credit_person, p.montant, p.created_by, p.cashier_session_id,
              p.reversal_of_payment_id, o.montant_total, o.table_id
         FROM payments p
         JOIN orders o ON o.id = p.order_id
        WHERE p.id = ? AND o.source_module = 'RESTAURANT'
        FOR UPDATE`,
      [req.params.paymentId]
    );
    if (!payment) throw ApiError.notFound('Paiement introuvable');
    if (Number(payment.montant) <= 0 || payment.reversal_of_payment_id) {
      throw ApiError.badRequest('Seul un paiement actif peut être corrigé.');
    }

    const [[existingReversal]] = await conn.query(
      'SELECT id FROM payments WHERE reversal_of_payment_id = ? LIMIT 1 FOR UPDATE',
      [payment.id]
    );
    if (existingReversal) throw ApiError.conflict('Ce paiement a déjà été corrigé.');

    let activeSession = null;
    if (actorId && ['caisse', 'caissier'].includes(role)) {
      const [[session]] = await conn.query(
        `SELECT id, user_id, fermeture_at FROM restaurant_sessions
         WHERE user_id = ? AND fermeture_at IS NULL
         ORDER BY ouverture_at DESC LIMIT 1 FOR UPDATE`,
        [actorId]
      );
      activeSession = session || null;
    }

    let correction;
    try {
      correction = normalizeRestaurantPaymentCorrection({
        payment,
        method: req.body?.moyen_paiement,
        reason: req.body?.motif,
        creditPerson: req.body?.credit_person,
        user: req.user,
        activeSession,
      });
    } catch (error) {
      if (error.message.startsWith('La correction est réservée')) throw ApiError.forbidden(error.message);
      throw ApiError.badRequest(error.message);
    }

    const [reversal] = await conn.query(
      `INSERT INTO payments
        (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id,
         reversal_of_payment_id, correction_reason, payment_group_id)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?, NULL)`,
      [
        payment.order_id,
        payment.moyen_paiement,
        payment.credit_person,
        -Number(payment.montant),
        actorId,
        activeSession?.id || null,
        payment.id,
        correction.motif,
      ]
    );
    const correctionGroupId = reversal.insertId;
    await conn.query('UPDATE payments SET payment_group_id = ? WHERE id = ?', [correctionGroupId, correctionGroupId]);
    const [replacement] = await conn.query(
      `INSERT INTO payments
        (order_id, moyen_paiement, credit_person, montant, date_paiement, created_by, cashier_session_id,
         correction_of_payment_id, correction_reason, payment_group_id)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?)`,
      [
        payment.order_id,
        correction.moyen_paiement,
        correction.credit_person,
        Number(payment.montant),
        actorId,
        activeSession?.id || null,
        payment.id,
        correction.motif,
        correctionGroupId,
      ]
    );
    return { payment_id: replacement.insertId, motif: correction.motif };
  });

  return created(res, result);
}

async function billToRoomHandler(req, res) {
  const { order_id, room_id } = req.body;
  await withTransaction(async (conn) => {
    const [[order]] = await conn.query(
      'SELECT id, table_id, montant_total FROM orders WHERE id = ? AND source_module = "RESTAURANT" FOR UPDATE',
      [order_id]
    );
    if (!order) throw ApiError.notFound('Commande introuvable');

    await conn.query(
      `INSERT INTO financial_transactions (module, type_flux, montant, reference_id, description, statut_sync, created_at)
       VALUES ('HOTEL', 'SORTIE', ?, ?, ?, 'SYNCED', NOW())`,
      [order.montant_total, order_id, `Facture restaurant #${order_id} vers chambre #${room_id}`]
    );
    await conn.query('UPDATE orders SET statut = "PAYEE" WHERE id = ?', [order_id]);
    if (order.table_id) {
      const [[activeOrder]] = await conn.query(
        `SELECT COUNT(*) AS total FROM orders
         WHERE table_id = ? AND id <> ? AND source_module = 'RESTAURANT'
           AND statut NOT IN ('PAYEE', 'PAYE', 'ANNULEE')`,
        [order.table_id, order_id]
      );
      if (Number(activeOrder.total) === 0) {
        await conn.query('UPDATE tables_restaurant SET statut = "LIBRE" WHERE id = ?', [order.table_id]);
      }
    }
  });

  return ok(res, { message: 'Facture transférée à la chambre' });
}

async function statsHandler(req, res) {
  const { dateFrom, dateTo } = req.query;
  let whereSql = "WHERE source_module = 'RESTAURANT'";
  const params = [];
  if (dateFrom) {
    whereSql += ' AND created_at >= ?';
    params.push(dateFrom);
  }
  if (dateTo) {
    whereSql += ' AND created_at <= ?';
    params.push(dateTo);
  }

  const [[stats]] = await pool.query(
    `SELECT 
       COUNT(*) AS total_orders,
       SUM(montant_total) AS total_revenue,
       AVG(montant_total) AS avg_order_value
       FROM orders ${whereSql}`,
    params
  );

  const [[topItems]] = await pool.query(
    `SELECT COALESCE(oi.source_product_id, oi.product_id) AS product_id,
            COALESCE(oi.product_nom, p.nom, bp.nom) AS product_nom,
            SUM(oi.quantite) AS total_quantity
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN bar_products bp ON bp.id = oi.source_product_id AND oi.source_module = 'BAR'
      WHERE o.source_module = 'RESTAURANT' ${dateFrom ? ' AND o.created_at >= ?' : ''} ${dateTo ? ' AND o.created_at <= ?' : ''}
      GROUP BY COALESCE(oi.source_product_id, oi.product_id), COALESCE(oi.product_nom, p.nom, bp.nom)
      ORDER BY total_quantity DESC
      LIMIT 10`,
    dateFrom && dateTo ? [dateFrom, dateTo] : []
  );

  return ok(res, { ...stats, topItems });
}

const listRestaurantPurchasesHandler = getRestaurantPurchasesHandler;
const restaurantPurchaseDetailHandler = getRestaurantPurchaseByIdHandler;

module.exports = {
  getRestaurantReportHandler, getActiveRestaurantReportHandler, saveRestaurantReportHandler,
  getProductHistoryHandler, hideProductHistoryEntryHandler, hideRestaurantOrderHandler, getHiddenRestaurantOrderIdsHandler, getMonthlySalesReportHandler,
  tablesCrud, ordersCrud, orderItemsCrud, cashiersCrud, sessionsCrud, productsCrud,
  createOrderHandler, updateOrderHandler, orderDetailHandler, orderByIdHandler, activeOrderByTableHandler, orderInvoiceHandler, ordersInProgressHandler,
  orderInvoicePdfHandler, closeAllRestaurantOrdersHandler,
  restaurantStockHandler, restaurantStockMovementsHandler,
  restaurantIngredientsHandler, createRestaurantIngredientHandler, updateRestaurantIngredientHandler, listRestaurantRecipesHandler, getRestaurantProductRecipeHandler, saveRestaurantProductRecipeHandler,
  adjustRestaurantStockHandler, removeRestaurantStockHandler, consumeRestaurantPortionHandler,
  getRestaurantPurchasesHandler, getRestaurantPurchaseByIdHandler,
  listRestaurantPurchasesHandler, restaurantPurchaseDetailHandler, createRestaurantPurchaseHandler,
  menuHandler, updateOrderStatusHandler, kitchenOrdersHandler, markKitchenOrderItemReadyHandler, updateRestaurantOrderItemStatusHandler, removeOrderHandler, mergeRestaurantOrdersHandler, historyTotalHandler, openCashierHandler, closeCashierHandler,
  isAllowedRestaurantStatusTransition,
  cashierStatusHandler, processPaymentHandler, correctPaymentHandler, billToRoomHandler, statsHandler,
  saveRestaurantProductRecipe, nextRestaurantProductCode,
};
