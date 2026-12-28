// routes/stockRoutes.js
const express = require('express');
const ctrl = require('../controllers/stockController');
const { createCrudRouter } = require('./routeFactory');
const { requireAuth, requireRole } = require('../middlewares/auth');
const { ensureVipOperationalTables } = require('../config/db');
const { runWithBusinessModule } = require('../utils/businessModuleContext');

const router = express.Router();
router.use(requireAuth);
router.use(async (req, res, next) => {
  const requestedModule = String(req.query?.business_module || req.body?.business_module || '').trim().toLowerCase();
  if (requestedModule !== 'vip') return next();

  let assigned = req.user?.module;
  if (typeof assigned === 'string') {
    try { assigned = JSON.parse(assigned); } catch { assigned = assigned.split(',').map((item) => item.trim()); }
  }
  if (!Array.isArray(assigned)) assigned = [];
  assigned = assigned.map((item) => typeof item === 'string' ? item : item?.id ?? item?.name)
    .filter(Boolean).map((item) => String(item).trim().toLowerCase());
  const role = String(req.user?.role || '').trim().toLowerCase();
  const elevated = ['admin', 'super_admin', 'superadmin', 'super admin', 'manager', 'stock_manager'].includes(role);
  if (!elevated && !assigned.includes('vip')) {
    return next(require('../utils/ApiError').forbidden('Le module VIP doit être attribué à ce compte.'));
  }

  try {
    await ensureVipOperationalTables();
    return runWithBusinessModule('vip', next);
  } catch (error) {
    return next(error);
  }
});
router.use((req, res, next) => {
  const role = String(req.user?.role || '').trim().toLowerCase();
  if (role === 'receptioniste') {
    const ApiError = require('../utils/ApiError');
    return next(ApiError.forbidden('Le rôle réceptionniste ne peut pas accéder au Stock'));
  }
  return next();
});
const managementRoles = requireRole('admin', 'super_admin', 'superadmin', 'super admin', 'manager', 'stock_manager');

router.delete('/stocks/:id', managementRoles, ctrl.stocksCrud.remove);  // DELETE /api/stock/stocks/:id
router.use('/categories', managementRoles, createCrudRouter(ctrl.categoriesCrud));
router.use('/subcategories', managementRoles, createCrudRouter(ctrl.subcategoriesCrud));
router.use('/product-types', managementRoles, createCrudRouter(ctrl.productTypesCrud));
router.use('/units', managementRoles, createCrudRouter(ctrl.unitsCrud));
router.use('/products', managementRoles, createCrudRouter(ctrl.productsCrud));
router.use('/locations', createCrudRouter(ctrl.stockLocationsCrud)); // Read-only access to locations for all authenticated users

router.get('/overview', managementRoles, ctrl.stockOverviewHandler);  // GET /api/stock/overview?month=AAAA-MM
router.get('/fridge-inventory/daily', managementRoles, ctrl.dailyFridgeInventoryHandler);
router.delete('/overview/department-stocks', managementRoles, ctrl.clearDepartmentStocksHandler);
router.post('/overview/articles', managementRoles, ctrl.createArticleHandler);   // nouvel article
router.get('/overview/:cle', managementRoles, ctrl.stockItemDetailsHandler);     // détail + historique
router.put('/overview/:cle', managementRoles, ctrl.updateStockItemHandler);      // quantité / seuils / fiche
router.delete('/overview/:cle', managementRoles, ctrl.deleteStockItemHandler);
router.post('/overview/:cle/movements', managementRoles, ctrl.createItemMovementHandler); // entrée / sortie manuelle
router.post('/overview/:cle/inventories', managementRoles, ctrl.createInventoryHandler);  // inventaire physique
router.get('/inventories', managementRoles, ctrl.listInventoriesHandler);        // GET /api/stock/inventories
router.get('/central-depots/items', ctrl.listCentralDepotItemsHandler);
router.post('/production/:productId/batches', managementRoles, ctrl.produceRestaurantProductHandler);
const platDuJourRoles = requireRole('admin', 'super_admin', 'superadmin', 'super admin', 'cuisine');
router.get('/plat-du-jour/products', platDuJourRoles, ctrl.getPlatDuJourProductsHandler);
router.get('/plat-du-jour/ingredients', platDuJourRoles, ctrl.getPlatDuJourIngredientsHandler);
router.get('/plat-du-jour/units', platDuJourRoles, ctrl.getPlatDuJourUnitsHandler);
router.get('/plat-du-jour/next-code', platDuJourRoles, ctrl.getPlatDuJourNextCodeHandler);
router.post('/plat-du-jour/products', platDuJourRoles, ctrl.createPlatDuJourProductHandler);
router.get('/plat-du-jour/products/:id/recipe', platDuJourRoles, ctrl.getPlatDuJourRecipeHandler);
router.put('/plat-du-jour/products/:id', platDuJourRoles, ctrl.savePlatDuJourProductHandler);
router.delete('/plat-du-jour/products/:id', platDuJourRoles, ctrl.deletePlatDuJourProductHandler);
router.put('/central-depots/items/:itemType/:itemId', managementRoles, ctrl.updateCentralDepotItemHandler);
router.delete('/central-depots/items/:itemType/:itemId', managementRoles, ctrl.deleteCentralDepotItemHandler);
router.post('/central-depots/receipts', managementRoles, ctrl.receiveCentralStockHandler);
router.get('/transfers', ctrl.listStockTransferRequestsHandler);
router.post('/transfers', ctrl.createStockTransferHandler);
router.put('/transfers/:id', requireRole('admin', 'super_admin', 'superadmin', 'super admin'), ctrl.updateStockTransferRequestHandler);
router.put('/transfers/:id/review', managementRoles, ctrl.reviewStockTransferRequestHandler);
router.delete('/transfers/:id', requireRole('admin', 'super_admin', 'superadmin', 'super admin'), ctrl.deleteStockTransferRequestHandler);
router.get('/history', managementRoles, ctrl.listHistoryHandler);                // GET /api/stock/history
router.get('/alerts/low-stock', ctrl.lowStockHandler);           // GET /api/stock/alerts/low-stock?threshold=
router.get('/products/:id/stock', ctrl.stockByProductHandler);    // GET /api/stock/products/:id/stock
router.get('/stocks/with-products', ctrl.getProductsWithStockHandler); // GET /api/stock/stocks/with-products?location_id=
router.post('/products-with-stock', managementRoles, ctrl.createProductWithStockHandler);
router.delete('/stocks/:id', managementRoles, ctrl.deleteStockHandler);  // DELETE /api/stock/stocks/:id (custom handler for movement recording)
router.post('/stocks', managementRoles, ctrl.createStockHandler);
router.put('/stocks/:id', managementRoles, ctrl.updateStockHandler);
router.use('/stocks', createCrudRouter(ctrl.stocksCrud));

router.post('/movements', managementRoles, ctrl.movementHandler);                  // POST /api/stock/movements
// Product movement history endpoint (must be before generic movements router)
router.get('/movements/history', ctrl.productMovementHistoryHandler);       // GET /api/stock/movements/history?product_id=&location_id=
router.use('/movements', managementRoles, createCrudRouter(ctrl.stockMovementsCrud)); // Generic CRUD for movements

router.post('/consume-portion', managementRoles, ctrl.consumePortionHandler);       // POST /api/stock/consume-portion

router.delete('/suppliers/:id', managementRoles, ctrl.deleteSupplierHandler);
router.use('/suppliers', managementRoles, createCrudRouter(ctrl.suppliersCrud));

router.post('/purchases', managementRoles, ctrl.createPurchaseHandler);            // POST /api/stock/purchases (avec lignes + réception auto)
router.use('/purchases', managementRoles, createCrudRouter(ctrl.purchasesCrud));
router.use('/purchase-items', managementRoles, createCrudRouter(ctrl.purchaseItemsCrud));

module.exports = router;
