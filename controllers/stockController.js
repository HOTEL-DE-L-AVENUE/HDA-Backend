// controllers/stockController.js
const stock = require('../models/stockModel');
const restaurant = require('../models/restaurantModel');
const { pool, withTransaction } = require('../config/db');
const { createCrudController } = require('./controllerFactory');
const ApiError = require('../utils/ApiError');
const { ok, created } = require('../utils/apiResponse');

// CRUD génériques générés par le controllerFactory
const categoriesCrud = createCrudController(stock.Categories, {});
const subcategoriesCrud = createCrudController(stock.Subcategories, { filterable: ['category_id'] });
const productTypesCrud = createCrudController(stock.ProductTypes, { filterable: ['actif'] });
const unitsCrud = createCrudController(stock.Units, {});
const productsCrud = createCrudController(stock.Products, { filterable: ['category_id', 'subcategory_id', 'actif', 'type_produit'] });
const stockLocationsCrud = createCrudController(stock.StockLocations, {});
const stocksCrud = createCrudController(stock.Stocks, { filterable: ['product_id', 'location_id'] });
const stockMovementsCrud = createCrudController(stock.StockMovements, { filterable: ['product_id', 'location_id', 'type_mouvement', 'source_module'] });
const suppliersCrud = createCrudController(stock.Suppliers, {});
const purchasesCrud = createCrudController(stock.Purchases, { filterable: ['supplier_id', 'statut'] });
const purchaseItemsCrud = createCrudController(stock.PurchaseItems, { filterable: ['purchase_id'] });

// Override stocksCrud.remove to use our custom delete handler
const stocksCrudRemove = stocksCrud.remove;
stocksCrud.remove = async function(req, res, next) {
  return await deleteStockHandler(req, res, next);
};

function validateStockPayload(body) {
  if (body.quantite !== undefined && (!Number.isFinite(Number(body.quantite)) || Number(body.quantite) < 0)) {
    throw ApiError.badRequest('La quantité de stock doit être positive ou nulle');
  }
  if (body.seuil_minimum !== undefined && (!Number.isFinite(Number(body.seuil_minimum)) || Number(body.seuil_minimum) < 0)) {
    throw ApiError.badRequest('Le seuil minimum doit être positif ou nul');
  }
  if (body.prix_achat !== undefined && (!Number.isFinite(Number(body.prix_achat)) || Number(body.prix_achat) < 0)) {
    throw ApiError.badRequest('Le prix d’achat doit être positif ou nul');
  }
}

async function createStockHandler(req, res) {
  validateStockPayload(req.body);
  const productId = Number(req.body.product_id);
  const locationId = Number(req.body.location_id);
  const quantity = Number(req.body.quantite || 0);
  if (!productId || !locationId) throw ApiError.badRequest('product_id et location_id sont requis');
  if (locationId === 5 && (!Number.isInteger(quantity) || !Number.isInteger(Number(req.body.seuil_minimum ?? 0)))) {
    throw ApiError.badRequest('La quantité et le seuil du stock hôtel doivent être des nombres entiers');
  }

  const stockRow = await withTransaction(async (conn) => {
    const [existing] = await conn.query(
      'SELECT id FROM stocks WHERE product_id = ? AND location_id = ? FOR UPDATE',
      [productId, locationId]
    );
    if (existing.length) {
      throw ApiError.conflict('Un stock existe déjà pour ce produit à cet emplacement. Utilisez PUT pour le mettre à jour.');
    }

    await conn.query(
      'INSERT INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, ?)',
      [productId, locationId, Number(req.body.seuil_minimum || 0)]
    );
    if (quantity > 0) {
      await stock.recordMovement({
        productId,
        locationId,
        type: 'ENTREE',
        quantite: quantity,
        sourceModule: 'STOCK_MANUEL',
        motif: 'Création stock',
        userId: req.user?.id_admin || req.user?.id,
        conn,
      });
    }
    const [rows] = await conn.query(
      'SELECT * FROM stocks WHERE product_id = ? AND location_id = ? LIMIT 1',
      [productId, locationId]
    );
    return rows[0];
  });
  return created(res, stockRow);
}

async function createProductWithStockHandler(req, res) {
  const { nom, categorie, code, unite, prix_vente, quantite, seuil_minimum, location_id } = req.body;
  const productName = String(nom || '').trim();
  const categoryName = String(categorie || '').trim();
  const quantity = Number(quantite ?? 0);
  const price = Number(prix_vente ?? 0);
  const threshold = Number(seuil_minimum ?? 5);
  const locationId = Number(location_id);
  const sourceModule = locationId === 5 ? 'HOTEL' : locationId === 3 ? 'BAR' : locationId === 2 ? 'RESTAURANT' : 'GENERAL';
  if (!productName || !categoryName || !locationId) {
    throw ApiError.badRequest('nom, categorie et location_id sont requis');
  }
  if (![quantity, price, threshold].every(Number.isFinite) || quantity < 0 || price < 0 || threshold < 0) {
    throw ApiError.badRequest('La quantité, le prix et le seuil doivent être positifs ou nuls');
  }
  if (locationId === 5 && (!Number.isInteger(quantity) || !Number.isInteger(threshold))) {
    throw ApiError.badRequest('La quantité et le seuil du stock hôtel doivent être des nombres entiers');
  }

  const result = await withTransaction(async (conn) => {
    const [categoryRows] = await conn.query(
      'SELECT id FROM categories WHERE nom COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci ORDER BY id LIMIT 1 FOR UPDATE',
      [categoryName]
    );
    let categoryId = categoryRows[0]?.id;
    if (!categoryId) {
      const [categoryResult] = await conn.query('INSERT INTO categories (nom) VALUES (?)', [categoryName]);
      categoryId = categoryResult.insertId;
    }

    const productCode = String(code || `HOTEL-${Date.now()}`).trim();
    const [productResult] = await conn.query(
      `INSERT INTO products (category_id, code, nom, unite, prix_vente, actif, type_produit, source_module)
       VALUES (?, ?, ?, ?, ?, 1, 'CONSOMMABLE', ?)`,
      [categoryId, productCode, productName, unite || 'unités', price, sourceModule]
    );
    const productId = productResult.insertId;
    await conn.query(
      'INSERT INTO stocks (product_id, location_id, quantite, seuil_minimum) VALUES (?, ?, 0, ?)',
      [productId, locationId, threshold]
    );
    if (quantity > 0) {
      await stock.recordMovement({
        productId,
        locationId,
        type: 'ENTREE',
        quantite: quantity,
        sourceModule: 'STOCK_MANUEL',
        motif: 'Création produit et stock hôtel',
        userId: req.user?.id_admin || req.user?.id,
        conn,
      });
    }
    const [rows] = await conn.query(
      `SELECT s.*, p.nom AS product_nom, p.unite AS product_unite, p.prix_vente,
              p.category_id, p.type_produit
       FROM stocks s JOIN products p ON p.id = s.product_id WHERE s.product_id = ? AND s.location_id = ?`,
      [productId, locationId]
    );
    return rows[0];
  });
  return created(res, result);
}

async function updateStockHandler(req, res) {
  validateStockPayload(req.body);
  const updatedStock = await withTransaction(async (conn) => {
    const [rows] = await conn.query('SELECT * FROM stocks WHERE id = ? FOR UPDATE', [req.params.id]);
    const existing = rows[0];
    if (!existing) throw ApiError.notFound(`stocks #${req.params.id} introuvable`);
    if (req.body.quantite !== undefined) {
      if (Number(existing.location_id) === 5 && !Number.isInteger(Number(req.body.quantite))) {
        throw ApiError.badRequest('La quantité du stock hôtel doit être un nombre entier');
      }
      const difference = Number(req.body.quantite) - Number(existing.quantite || 0);
      if (difference !== 0) {
        await stock.recordMovement({
          productId: existing.product_id,
          locationId: existing.location_id,
          type: difference > 0 ? 'ENTREE' : 'SORTIE',
          quantite: Math.abs(difference),
          sourceModule: 'STOCK_MANUEL',
          motif: 'Modification manuelle',
          userId: req.user?.id_admin || req.user?.id,
          conn,
        });
      }
    }
    if (req.body.seuil_minimum !== undefined) {
      if (Number(existing.location_id) === 5 && !Number.isInteger(Number(req.body.seuil_minimum))) {
        throw ApiError.badRequest('Le seuil du stock hôtel doit être un nombre entier');
      }
      await conn.query('UPDATE stocks SET seuil_minimum = ? WHERE id = ?', [Number(req.body.seuil_minimum), req.params.id]);
    }
    const [updated] = await conn.query('SELECT * FROM stocks WHERE id = ?', [req.params.id]);
    return updated[0];
  });
  return ok(res, updatedStock);
}

async function deleteStockHandler(req, res) {
  const id = req.params.id;
  const existing = await stock.Stocks.findById(id);
  if (!existing) throw ApiError.notFound(`stocks #${id} introuvable`);
  
  // Record movement for the remaining quantity before deletion
  const remainingQuantity = Number(existing.quantite || 0);
  if (remainingQuantity > 0) {
    try {
      await stock.recordMovement({
        productId: existing.product_id,
        locationId: existing.location_id,
        type: 'SORTIE',
        quantite: remainingQuantity,
        sourceModule: 'STOCK_MANUEL',
        motif: 'Suppression stock',
        userId: req.user?.id_admin || req.user?.id,
        allowNegative: true
      });
    } catch (err) {
      console.error('Error recording movement for stock deletion:', err);
      // Don't fail the deletion if movement fails
    }
  }
  
  // Delete the stock row
  await stock.Stocks.remove(id);
  return ok(res, { message: 'Stock supprimé avec succès' });
}

async function deleteSupplierHandler(req, res) {
  const deleted = await stock.deleteSupplier(req.params.id);
  return ok(res, deleted);
}

/**
 * Enregistre un mouvement de stock manuel ou provenant d'un module tiers
 */
async function movementHandler(req, res, next) {
  try {
    const { product_id, location_id, type, quantite, source_module, reference_id } = req.body;

    if (!product_id || !location_id || !type || quantite === undefined) {
      throw ApiError.badRequest('product_id, location_id, type et quantite sont requis');
    }

    if (isNaN(quantite) || Number(quantite) <= 0) {
      throw ApiError.badRequest('La quantité doit être un nombre positif supérieur à 0');
    }

    const movement = await stock.recordMovement({
      productId: product_id,
      locationId: location_id,
      type,
      quantite: Number(quantite),
      sourceModule: source_module,
      referenceId: reference_id,
    });

    return created(res, movement);
  } catch (err) {
    next(err);
  }
}

/**
 * Crée un bon d'achat avec ses articles associés
 */
async function createPurchaseHandler(req, res, next) {
  try {
    const { supplier_id, location_id, items, source_module } = req.body;

    if (!supplier_id || !location_id || !Array.isArray(items) || items.length === 0) {
      throw ApiError.badRequest('supplier_id, location_id et un tableau items non vide sont requis');
    }

    const purchase = await stock.createPurchaseWithItems({
      supplierId: supplier_id,
      locationId: location_id,
      items,
      sourceModule: source_module || 'GENERAL',
    });

    return created(res, purchase);
  } catch (err) {
    next(err);
  }
}

/**
 * Récupère les produits sous le seuil de stock minimal
 */
async function lowStockHandler(req, res, next) {
  try {
    const threshold = Math.max(0, Number(req.query.threshold) || 10);
    const rows = await stock.lowStock(threshold);
    return ok(res, rows);
  } catch (err) {
    next(err);
  }
}

/**
 * Vue consolidée : tous les articles de tous les modules avec leur quantité restante
 */
async function stockOverviewHandler(req, res, next) {
  try {
    await restaurant.ensureRestaurantSchema();
    const rows = await stock.stockOverview(req.query.month || null);
    return ok(res, rows, { month: req.query.month || null });
  } catch (err) {
    next(err);
  }
}

// Actions de la page Stock sur une ligne de la vue consolidée (clé BAR-x, STK-x ou ING-x-y)
async function stockItemDetailsHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  return ok(res, await stock.stockItemDetails(req.params.cle, req.query.month || null));
}

async function updateStockItemHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return ok(res, await stock.updateStockItem(req.params.cle, req.body || {}, userId));
}

async function deleteStockItemHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return ok(res, await stock.deleteStockItem(req.params.cle, userId));
}

async function clearDepartmentStocksHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return ok(res, await stock.clearDepartmentStocks(userId));
}

async function createItemMovementHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return created(res, await stock.recordItemMovement(req.params.cle, req.body || {}, userId));
}

async function createInventoryHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return created(res, await stock.createInventory(req.params.cle, req.body || {}, userId));
}

async function dailyFridgeInventoryHandler(req, res) {
  return ok(res, await stock.getDailyFridgeInventory());
}

async function listInventoriesHandler(req, res) {
  const rows = await stock.listInventories({
    month: req.query.month || null,
    cle: req.query.cle || null,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return ok(res, rows);
}

async function listStockTransfersHandler(req, res) {
  return ok(res, await stock.listStockTransfers({ limit: req.query.limit, offset: req.query.offset }));
}

async function createStockTransferHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const userId = req.user?.id_admin || req.user?.id || null;
  return created(res, await stock.createStockTransferRequest(req.body || {}, userId));
}

async function listCentralDepotItemsHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  return ok(res, await stock.listCentralDepotItems());
}

async function produceRestaurantProductHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  await stock.ensureStockMovementsSchema();
  const productId = Number(req.params.productId);
  const quantity = Number(req.body?.quantite);
  if (!Number.isInteger(productId) || productId <= 0) throw ApiError.badRequest('Produit de production invalide.');
  if (!Number.isFinite(quantity) || quantity <= 0) throw ApiError.badRequest('La quantité produite doit être supérieure à zéro.');
  const userId = Number(req.user?.id_admin || req.user?.id) || null;

  const result = await withTransaction(async (conn) => {
    const [[product]] = await conn.query(
      `SELECT p.id, p.nom, p.unite, c.nom AS category_nom
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ? AND p.source_module = 'RESTAURANT' AND p.type_produit = 'PRODUIT_FINI'
        FOR UPDATE`,
      [productId]
    );
    if (!product || String(product.category_nom || '').trim().toLocaleLowerCase() !== 'production') {
      throw ApiError.notFound('Article de production introuvable.');
    }

    await restaurant.syncOrderIngredients(conn, {
      orderId: null,
      fromItems: [],
      toItems: [{ product_id: productId, quantite: quantity }],
      motif: `Fabrication de ${product.nom}`,
      includeProductStock: false,
      includeProductionRecipes: true,
    });
    await stock.recordMovement({
      productId,
      locationId: 12,
      type: 'ENTREE',
      quantite: quantity,
      sourceModule: 'PRODUCTION',
      motif: `Production de ${product.nom}`,
      userId,
      allowNegative: false,
      conn,
    });
    const [[balance]] = await conn.query('SELECT quantite FROM stocks WHERE product_id = ? AND location_id = 12', [productId]);
    return { product_id: productId, nom: product.nom, quantite_produite: quantity, stock_disponible: Number(balance?.quantite || 0), unite: product.unite };
  });
  return created(res, result);
}

async function getPlatDuJourProductsHandler(_req, res) {
  await restaurant.ensureRestaurantSchema();
  const [products] = await pool.query(
    `SELECT p.id, p.code, p.nom, p.unite, p.prix_achat, p.prix_vente, p.category_id, p.type_produit, p.actif,
            p.afficher_dans_bar, p.envoyer_en_cuisine, c.nom AS category_nom
       FROM products p
       JOIN categories c ON c.id = p.category_id
      WHERE p.source_module = 'RESTAURANT'
        AND p.type_produit = 'PRODUIT_FINI'
        AND LOWER(TRIM(c.nom)) = 'plat du jour'
      ORDER BY p.nom, p.id`
  );
  return ok(res, products);
}

async function getPlatDuJourIngredientsHandler(_req, res) {
  await restaurant.ensureRestaurantSchema();
  const rows = await stock.stockOverview();
  return ok(res, rows.filter((item) => (
    Number(item.location_id) === 9
    && String(item.categorie || '').trim().toLocaleLowerCase() !== 'plat du jour'
  )).map((item) => ({
    id: Number(item.ingredient_id || item.product_id || 0),
    stock_key: item.item_type === 'PRODUCT' && item.product_id
      ? `PROD-${Number(item.product_id)}-9`
      : item.cle,
    nom: item.nom,
    code: item.code || null,
    unite: item.unite || 'unités',
    prix_achat: Number(item.prix_achat || 0),
    quantite_stock: Number(item.quantite || 0),
    emplacement: item.emplacement,
    location_id: 9,
    categorie: item.categorie || null,
  })));
}

async function getPlatDuJourUnitsHandler(_req, res) {
  const [units] = await pool.query('SELECT id, code, nom FROM units ORDER BY nom, id');
  return ok(res, units);
}

async function getPlatDuJourNextCodeHandler(_req, res) {
  const restaurantController = require('./restaurantController');
  return ok(res, { code: await restaurantController.nextRestaurantProductCode() });
}

async function getPlatDuJourRecipeHandler(req, res) {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId <= 0) throw ApiError.badRequest('Plat du jour invalide.');
  const [[product]] = await pool.query(
    `SELECT p.id FROM products p JOIN categories c ON c.id = p.category_id
      WHERE p.id = ? AND p.source_module = 'RESTAURANT'
        AND LOWER(TRIM(c.nom)) = 'plat du jour'`,
    [productId]
  );
  if (!product) throw ApiError.notFound('Plat du jour introuvable.');
  const restaurantController = require('./restaurantController');
  return restaurantController.getRestaurantProductRecipeHandler(req, res);
}

async function savePlatDuJourProductHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const productId = Number(req.params.id);
  const name = String(req.body?.nom || '').trim();
  const price = Number(req.body?.prix_vente);
  const ingredients = req.body?.ingredients;
  if (!Number.isInteger(productId) || productId <= 0) throw ApiError.badRequest('Plat du jour invalide.');
  if (!name) throw ApiError.badRequest('Le nom du plat est obligatoire.');
  if (!Number.isFinite(price) || price < 0) throw ApiError.badRequest('Le prix de vente doit être positif ou nul.');
  if (!Array.isArray(ingredients) || ingredients.length === 0) throw ApiError.badRequest('Ajoutez au moins un ingrédient à la recette.');

  const product = await withTransaction(async (conn) => {
    const [[current]] = await conn.query(
      `SELECT p.id FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.id = ? AND p.source_module = 'RESTAURANT'
          AND LOWER(TRIM(c.nom)) = 'plat du jour' FOR UPDATE`,
      [productId]
    );
    if (!current) throw ApiError.notFound('Plat du jour introuvable.');
    await conn.query(
      `UPDATE products SET nom = ?, prix_vente = ?, actif = ?, afficher_dans_bar = 1, envoyer_en_cuisine = 0
        WHERE id = ?`,
      [name, price, req.body?.actif === false || Number(req.body?.actif) === 0 ? 0 : 1, productId]
    );
    const restaurantController = require('./restaurantController');
    await restaurantController.saveRestaurantProductRecipe(conn, productId, name, ingredients, {
      userId: Number(req.user?.id_admin || req.user?.id) || null,
    });
    const [[saved]] = await conn.query(
      `SELECT p.id, p.code, p.nom, p.unite, p.prix_achat, p.prix_vente, p.category_id, p.type_produit, p.actif,
              p.afficher_dans_bar, p.envoyer_en_cuisine, c.nom AS category_nom
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?`,
      [productId]
    );
    return saved;
  });
  return ok(res, product);
}

async function createPlatDuJourProductHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const name = String(req.body?.nom || '').trim();
  const code = String(req.body?.code || '').trim();
  const unit = String(req.body?.unite || '').trim();
  const price = Number(req.body?.prix_vente);
  const ingredients = req.body?.ingredients;
  if (!name || !code || !unit) throw ApiError.badRequest('Le nom, le code et l’unité du plat sont obligatoires.');
  if (!Number.isFinite(price) || price < 0) throw ApiError.badRequest('Le prix de vente doit être positif ou nul.');
  if (!Array.isArray(ingredients) || ingredients.length === 0) throw ApiError.badRequest('Ajoutez au moins un ingrédient à la recette.');

  const product = await withTransaction(async (conn) => {
    const [[existing]] = await conn.query(
      `SELECT p.id FROM products p JOIN categories c ON c.id = p.category_id
        WHERE LOWER(TRIM(p.nom)) = LOWER(TRIM(?)) AND LOWER(TRIM(c.nom)) = 'plat du jour' LIMIT 1 FOR UPDATE`,
      [name]
    );
    if (existing) throw ApiError.conflict(`Un plat du jour nommé « ${name} » existe déjà.`);
    const [[duplicateCode]] = await conn.query('SELECT id FROM products WHERE code = ? LIMIT 1 FOR UPDATE', [code]);
    if (duplicateCode) throw ApiError.conflict(`Le code produit « ${code} » est déjà utilisé.`);

    const [[category]] = await conn.query(
      "SELECT id FROM categories WHERE LOWER(TRIM(nom)) = 'plat du jour' ORDER BY id LIMIT 1 FOR UPDATE"
    );
    let categoryId = Number(category?.id);
    if (!categoryId) {
      const [createdCategory] = await conn.query('INSERT INTO categories (nom) VALUES (?)', ['Plat du jour']);
      categoryId = Number(createdCategory.insertId);
    }

    const [createdProduct] = await conn.query(
      `INSERT INTO products
         (category_id, code, nom, unite, prix_achat, prix_vente, actif, type_produit,
          source_module, afficher_dans_bar, envoyer_en_cuisine)
       VALUES (?, ?, ?, ?, 0, ?, 1, 'PRODUIT_FINI', 'RESTAURANT', 1, 0)`,
      [categoryId, code, name, unit, price]
    );
    const productId = Number(createdProduct.insertId);
    const restaurantController = require('./restaurantController');
    await restaurantController.saveRestaurantProductRecipe(conn, productId, name, ingredients, {
      userId: Number(req.user?.id_admin || req.user?.id) || null,
    });
    const [[saved]] = await conn.query(
      `SELECT p.id, p.code, p.nom, p.unite, p.prix_achat, p.prix_vente, p.category_id, p.type_produit, p.actif,
              p.afficher_dans_bar, p.envoyer_en_cuisine, c.nom AS category_nom
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?`,
      [productId]
    );
    return saved;
  });
  return created(res, product);
}

async function deletePlatDuJourProductHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId <= 0) throw ApiError.badRequest('Plat du jour invalide.');
  const [[product]] = await pool.query(
    `SELECT p.id FROM products p JOIN categories c ON c.id = p.category_id
      WHERE p.id = ? AND p.source_module = 'RESTAURANT'
        AND LOWER(TRIM(c.nom)) = 'plat du jour'`,
    [productId]
  );
  if (!product) throw ApiError.notFound('Plat du jour introuvable.');
  const restaurantController = require('./restaurantController');
  return restaurantController.productsCrud.remove(req, res);
}

async function receiveCentralStockHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const userId = req.user?.id_admin || req.user?.id || null;
  return created(res, await stock.receiveCentralStock(req.body || {}, userId));
}

async function updateCentralDepotItemHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  await stock.ensureBarStockMovementsSchema();
  const userId = req.user?.id_admin || req.user?.id || null;
  return ok(res, await stock.updateCentralDepotItem(
    req.params.itemType, req.params.itemId, req.body?.depot_location_id, req.body?.quantite, userId, req.body || {}
  ));
}

async function deleteCentralDepotItemHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  await stock.ensureBarStockMovementsSchema();
  const userId = req.user?.id_admin || req.user?.id || null;
  return ok(res, await stock.deleteCentralDepotItem(
    req.params.itemType, req.params.itemId, req.query.depot_location_id, userId
  ));
}

async function listStockTransferRequestsHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  return ok(res, await stock.listStockTransferRequests({ limit: req.query.limit }));
}

async function reviewStockTransferRequestHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  const reviewerId = req.user?.id_admin || req.user?.id || null;
  const approve = req.body?.decision === 'APPROUVE';
  if (!approve && req.body?.decision !== 'REFUSE') throw ApiError.badRequest('La décision doit être APPROUVE ou REFUSE');
  return ok(res, await stock.reviewStockTransferRequest(req.params.id, approve, reviewerId, req.body?.commentaire));
}

async function updateStockTransferRequestHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  return ok(res, await stock.updateStockTransferRequest(req.params.id, req.body || {}));
}

async function deleteStockTransferRequestHandler(req, res) {
  await restaurant.ensureRestaurantSchema();
  return ok(res, await stock.deleteStockTransferRequest(req.params.id));
}

async function listHistoryHandler(req, res) {
  const rows = await stock.listStockHistory({
    month: req.query.month || null,
    cle: req.query.cle || null,
    module: req.query.module || null,
    type: req.query.type || null,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  return ok(res, rows);
}

async function createArticleHandler(req, res) {
  const userId = req.user?.id_admin || req.user?.id || null;
  return created(res, await stock.createArticle(req.body || {}, userId));
}

/**
 * Récupère l'état des stocks d'un produit spécifique
 */
async function stockByProductHandler(req, res, next) {
  try {
    const { id } = req.params;
    if (!id) {
      throw ApiError.badRequest('L\'ID du produit est requis');
    }
    const rows = await stock.stockByProduct(id);
    return ok(res, rows);
  } catch (err) {
    next(err);
  }
}

/**
 * Récupère les stocks avec informations produits
 */
async function getProductsWithStockHandler(req, res, next) {
  try {
    const location_id = req.query.location_id ? Number(req.query.location_id) : null;
    const rows = await stock.getProductsWithStock(location_id);
    return ok(res, rows);
  } catch (err) {
    next(err);
  }
}

/**
 * Consomme une portion d'un produit (stock basé sur les portions)
 */
async function consumePortionHandler(req, res, next) {
  try {
    const { product_id, location_id, portion_size, portion_unit, reference_id, source_module } = req.body;

    if (!product_id || !location_id || portion_size === undefined) {
      throw ApiError.badRequest('product_id, location_id et portion_size sont requis');
    }

    if (isNaN(portion_size) || Number(portion_size) <= 0) {
      throw ApiError.badRequest('La portion doit être un nombre positif');
    }

    const result = await stock.consumePortion({
      productId: product_id,
      locationId: location_id,
      portionSize: portion_size,
      portionUnit: portion_unit,
      referenceId: reference_id,
      sourceModule: source_module,
    });

    return ok(res, result);
  } catch (err) {
    next(err);
  }
}

/**
 * Récupère l'historique des mouvements de stock d'un produit avec solde courant
 */
async function productMovementHistoryHandler(req, res, next) {
  try {
    const { pool } = require('../config/db');
    const { product_id, q, location_id, start_date, end_date, date, type, limit = 200, offset = 0 } = req.query;

    // Validate and parse parameters
    const productId = product_id ? Number(product_id) : null;
    const locationFilter = location_id ? 'AND m.location_id = ?' : '';
    const locationValue = location_id ? Number(location_id) : null;
    
    const params = [];
    
    // Build query dynamically based on filters
    let sql = `
      SELECT 
        m.id,
        m.product_id,
        m.location_id,
        m.type_mouvement,
        m.quantite,
        m.source_module,
        m.reference_id,
        m.created_at,
        m.stock_after,
        m.motif,
        m.user_id,
        p.nom AS product_nom,
        p.unite AS product_unite,
        sl.nom AS location_nom,
        u.nom AS user_nom,
        CASE 
          WHEN m.type_mouvement = 'ENTREE' THEN m.quantite
          ELSE 0
        END AS entree,
        CASE 
          WHEN m.type_mouvement = 'SORTIE' THEN m.quantite
          ELSE 0
        END AS sortie
      FROM stock_movements m
      JOIN products p ON p.id = m.product_id
      LEFT JOIN stock_locations sl ON sl.id = m.location_id
      LEFT JOIN users u ON u.id_admin = m.user_id
      WHERE 1=1
    `;
    
    if (productId) {
      sql += ' AND m.product_id = ?';
      params.push(productId);
    } else if (q) {
      sql += ' AND p.nom LIKE ?';
      params.push(`%${q}%`);
    }
    
    if (start_date && end_date) {
      sql += ' AND DATE(m.created_at) BETWEEN ? AND ?';
      params.push(start_date, end_date);
    } else if (date) {
      sql += ' AND DATE(m.created_at) = ?';
      params.push(date);
    }
    
    if (type && (type === 'ENTREE' || type === 'SORTIE')) {
      sql += ' AND m.type_mouvement = ?';
      params.push(type);
    }
    
    if (locationValue) {
      sql += ' AND m.location_id = ?';
      params.push(locationValue);
    }
    
    const limitNum = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const offsetNum = Math.max(Number(offset) || 0, 0);
    sql += ' ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?';
    params.push(limitNum, offsetNum);
    
    const [movements] = await pool.query(sql, params);

    // Calculate stock_after for rows where it's NULL
    // Get current stock for the product/location
    let currentStock = 0;
    if (productId && locationValue) {
      const [stockRows] = await pool.query(
        'SELECT quantite FROM stocks WHERE product_id = ? AND location_id = ?',
        [productId, locationValue]
      );
      currentStock = stockRows[0] ? Number(stockRows[0].quantite) : 0;
    }

    // For each movement, calculate stock_after if NULL
    // Stock after = current stock - sum of signed quantities of movements AFTER this one
    const movementsWithBalance = movements.map((movement, index) => {
      if (movement.stock_after !== null) {
        return movement;
      }

      // Calculate stock after by summing movements that are newer
      const signedQty = movement.type_mouvement === 'SORTIE' ? -Number(movement.quantite) : Number(movement.quantite);
      let newerMovementsSum = 0;
      
      for (let i = 0; i < index; i++) {
        const m = movements[i];
        const qty = m.type_mouvement === 'SORTIE' ? -Number(m.quantite) : Number(m.quantite);
        newerMovementsSum += qty;
      }

      const calculatedStockAfter = currentStock - newerMovementsSum;
      return {
        ...movement,
        stock_after: calculatedStockAfter
      };
    });

    // Add reference labels when resolvable
    const movementsWithLabels = movementsWithBalance.map(movement => {
      let referenceLabel = null;
      if (movement.reference_id && movement.source_module) {
        switch (movement.source_module) {
          case 'EQUIPEMENT':
            referenceLabel = `Équipement #${movement.reference_id}`;
            break;
          case 'EQUIPEMENT_CHAMBRE':
            referenceLabel = `Affectation équipement chambre #${movement.reference_id}`;
            break;
          case 'MAINTENANCE':
            referenceLabel = `Maintenance #${movement.reference_id}`;
            break;
          case 'MENAGE':
            referenceLabel = `Ménage #${movement.reference_id}`;
            break;
          default:
            referenceLabel = null;
        }
      }
      return {
        ...movement,
        reference_label: referenceLabel
      };
    });

    // Calculate summary statistics from the movements themselves
    let totalEntrees = 0;
    let totalSorties = 0;
    
    movementsWithLabels.forEach(m => {
      totalEntrees += Number(m.entree || 0);
      totalSorties += Number(m.sortie || 0);
    });

    // Get current stock for the filtered product/location if specified
    let stockActuel = 0;
    if (productId && locationValue) {
      const [stockRows] = await pool.query(
        'SELECT quantite FROM stocks WHERE product_id = ? AND location_id = ?',
        [productId, locationValue]
      );
      stockActuel = stockRows[0] ? Number(stockRows[0].quantite) : 0;
    }

    // Calculate stock_debut_periode and stock_fin_periode
    // stock_debut_periode = stock at the start of the period (before the oldest movement in results)
    // stock_fin_periode = stock at the end of the period (after the newest movement in results)
    let stockDebutPeriode = 0;
    let stockFinPeriode = 0;

    if (movementsWithLabels.length > 0 && productId && locationValue) {
      // stock_fin_periode is just the current stock
      stockFinPeriode = stockActuel;

      // stock_debut_periode = current stock - sum of all movements in the period
      const periodNetChange = totalEntrees - totalSorties;
      stockDebutPeriode = stockActuel - periodNetChange;
    }

    return ok(res, {
      data: movementsWithLabels,
      meta: {
        total_entrees: totalEntrees,
        total_sorties: totalSorties,
        stock_actuel: stockActuel,
        stock_debut_periode: stockDebutPeriode,
        stock_fin_periode: stockFinPeriode,
        limit: limitNum,
        offset: offsetNum
      }
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  categoriesCrud,
  subcategoriesCrud,
  productTypesCrud,
  unitsCrud,
  productsCrud,
  stockLocationsCrud,
  stocksCrud,
  stockMovementsCrud,
  suppliersCrud,
  deleteSupplierHandler,
  purchasesCrud,
  purchaseItemsCrud,
  movementHandler,
  createPurchaseHandler,
  lowStockHandler,
  stockOverviewHandler,
  stockItemDetailsHandler,
  updateStockItemHandler,
  deleteStockItemHandler,
  clearDepartmentStocksHandler,
  createItemMovementHandler,
  createInventoryHandler,
  dailyFridgeInventoryHandler,
  listInventoriesHandler,
  listStockTransfersHandler,
  createStockTransferHandler,
  listCentralDepotItemsHandler,
  produceRestaurantProductHandler,
  getPlatDuJourProductsHandler,
  getPlatDuJourIngredientsHandler,
  getPlatDuJourUnitsHandler,
  getPlatDuJourNextCodeHandler,
  getPlatDuJourRecipeHandler,
  createPlatDuJourProductHandler,
  savePlatDuJourProductHandler,
  deletePlatDuJourProductHandler,
  updateCentralDepotItemHandler,
  deleteCentralDepotItemHandler,
  receiveCentralStockHandler,
  listStockTransferRequestsHandler,
  reviewStockTransferRequestHandler,
  updateStockTransferRequestHandler,
  deleteStockTransferRequestHandler,
  listHistoryHandler,
  createArticleHandler,
  stockByProductHandler,
  getProductsWithStockHandler,
  createStockHandler,
  createProductWithStockHandler,
  updateStockHandler,
  deleteStockHandler,
  consumePortionHandler,
  productMovementHistoryHandler,
};
