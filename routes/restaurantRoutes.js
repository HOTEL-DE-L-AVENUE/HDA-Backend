// routes/restaurantRoutes.js
const express = require('express');
const ctrl = require('../controllers/restaurantController');
const { createCrudRouter } = require('./routeFactory');
const stockCtrl = require('../controllers/stockController');
const { requireAuth, requireRole } = require('../middlewares/auth');
const ApiError = require('../utils/ApiError');

const router = express.Router();
const adminOnly = requireRole('admin');
const assignedModules = (raw) => {
  if (Array.isArray(raw)) return raw.map((item) => typeof item === 'string' ? item : item?.id).filter(Boolean);
  if (typeof raw !== 'string') return [];
  try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed.map((item) => typeof item === 'string' ? item : item?.id).filter(Boolean) : []; }
  catch { return raw.split(',').map((item) => item.trim()).filter(Boolean); }
};
// Restaurant scope for the two restricted roles. Admin and the existing roles
// keep their current route policies; these checks also protect direct API calls.
router.use(requireAuth, (req, res, next) => {
  const role = String(req.user?.role || '').trim().toLowerCase();
  const path = req.path;
  const method = req.method;
  const assigned = assignedModules(req.user?.module).map((module) => String(module).trim().toLowerCase());
  const hasBar = assigned.includes('bar') || assigned.includes('vip');
  if (role === 'receptioniste') {
    return next(ApiError.forbidden('Le rôle réceptionniste ne peut pas accéder au module Restaurant'));
  }
  // Bar and VIP share the catalogue; assigned users may read Restaurant dishes
  // marked for display in Bar/VIP, including cashiers and service staff.
  if (hasBar && method === 'GET' && path === '/products') return next();
  if (role === 'cuisine') {
    if (method === 'GET' && path === '/kitchen/orders') return next();
    if (method === 'PUT' && /^\/kitchen\/items\/\d+\/ready$/.test(path)) return next();
    return next(ApiError.forbidden('Le rôle cuisine est limité à la file de préparation Bar et Restaurant'));
  }
  if (role === 'caisse' || role === 'caissier') {
    const canReadBarProducts = hasBar && method === 'GET' && path === '/products';
    if (canReadBarProducts) return next();
    const canMarkRestaurantKitchenItemsReady = method === 'PUT'
      && /^\/kitchen\/items\/\d+\/ready$/.test(path)
      && String(req.query?.module || 'RESTAURANT').toUpperCase() !== 'BAR';
    if (canMarkRestaurantKitchenItemsReady) return next();
    if (method === 'GET' && /^\/products\/\d+\/recipe$/.test(path)) return next();
    if (method === 'GET' && ['/orders', '/orders/history-total', '/history/exclusions', '/stats', '/menu', '/products', '/categories', '/tables'].includes(path)) return next();
    if (method === 'GET' && /^\/reports\/\d{4}-\d{2}-\d{2}$/.test(path)) return next();
    if (method === 'GET' && /^\/sales-report\/\d{4}$/.test(path)) return next();
    if (method === 'POST' && path === '/orders') return next();
    if (method === 'GET' && (/^\/orders\/[^/]+\/(?:detail|invoice(?:\.pdf)?)$/.test(path) || /^\/orders\/active-by-table\/\d+$/.test(path))) return next();
    if (method === 'PUT' && (/^\/orders\/items\/\d+\/status$/.test(path) || /^\/orders\/[^/]+$/.test(path) || /^\/orders\/[^/]+\/status$/.test(path))) return next();
    if (method === 'POST' && ['/payments', '/reports', '/orders/close-all', '/orders/merge', '/cashier/open', '/cashier/close'].includes(path)) return next();
    if (method === 'POST' && /^\/payments\/\d+\/correct$/.test(path)) return next();
    return next(ApiError.forbidden('Le rôle caisse est limité aux chiffres et aux opérations d’encaissement du restaurant'));
  }
  if (role === 'serveur' || role === 'hotesse') {
    const canReadProducts = method === 'GET' && (
      path === '/products' || path === '/menu' || path === '/categories' || path === '/tables'
      || /^\/products\/\d+\/recipe$/.test(path)
    );
    const isOrderPath = /^\/orders(?:\/[^/]+(?:\/(?:status|detail|invoice(?:\.pdf)?))?)?$/.test(path)
      || /^\/orders\/active-by-table\/\d+$/.test(path);
    const canHandleOrders = isOrderPath && (
      (method === 'GET') ||
      (method === 'POST' && path === '/orders') ||
      (method === 'PUT' && (/^\/orders\/[^/]+$/.test(path) || /^\/orders\/[^/]+\/status$/.test(path)))
    );
    if (canReadProducts || canHandleOrders) return next();
    return next(ApiError.forbidden('Le rôle serveur est limité aux produits et aux commandes'));
  }
  return next();
});
router.get('/sales-report/:year', requireAuth, requireRole('admin', 'manager', 'caisse', 'caissier'), ctrl.getMonthlySalesReportHandler);
router.get('/reports/current', requireAuth, ctrl.getActiveRestaurantReportHandler);
router.get('/reports/:date', requireAuth, ctrl.getRestaurantReportHandler);
router.post('/reports', requireAuth, requireRole('admin', 'manager', 'caisse', 'caissier'), ctrl.saveRestaurantReportHandler);
router.get('/product-history', requireAuth, requireRole('admin'), ctrl.getProductHistoryHandler);
router.delete('/product-history', requireAuth, requireRole('admin', 'manager'), ctrl.hideProductHistoryEntryHandler);
router.get('/history/exclusions', requireAuth, ctrl.getHiddenRestaurantOrderIdsHandler);
router.delete('/history/orders/:orderId', requireAuth, requireRole('admin'), ctrl.hideRestaurantOrderHandler);
// Stock restaurant - same data as stock module, with labels needed for the interface.
router.get('/stock', ctrl.restaurantStockHandler);
router.get('/stock/movements', ctrl.restaurantStockMovementsHandler);
router.post('/stock/adjust', ctrl.adjustRestaurantStockHandler);
router.post('/stock/consume-portion', ctrl.consumeRestaurantPortionHandler);
// DELETE /api/restaurant/stock?id=... or ?product_id=...&location_id=...
router.delete('/stock', ctrl.removeRestaurantStockHandler);
router.use('/stock/locations', createCrudRouter(stockCtrl.stockLocationsCrud));
router.get('/ingredients', ctrl.restaurantIngredientsHandler);
router.post('/ingredients', ctrl.createRestaurantIngredientHandler);
router.put('/ingredients/:id', ctrl.updateRestaurantIngredientHandler);
router.get('/recipes', ctrl.listRestaurantRecipesHandler);
router.get('/products/next-code', ctrl.productsCrud.nextCode);
router.get('/products/:id/recipe', ctrl.getRestaurantProductRecipeHandler);
router.put('/products/:id/recipe', ctrl.saveRestaurantProductRecipeHandler);
router.use('/products', createCrudRouter(ctrl.productsCrud));
router.use('/units', createCrudRouter(stockCtrl.unitsCrud));
router.use('/product-types', createCrudRouter(stockCtrl.productTypesCrud));
router.use('/categories', createCrudRouter(stockCtrl.categoriesCrud));
router.use('/subcategories', createCrudRouter(stockCtrl.subcategoriesCrud));
router.use('/suppliers', createCrudRouter(stockCtrl.suppliersCrud));
router.get('/purchases', ctrl.listRestaurantPurchasesHandler);
router.post('/purchases', ctrl.createRestaurantPurchaseHandler);
router.get('/purchases/:id', ctrl.restaurantPurchaseDetailHandler);

// Tables
router.post('/tables', adminOnly, ctrl.tablesCrud.create);
router.use('/tables', createCrudRouter(ctrl.tablesCrud));

// Menu
router.get('/menu', ctrl.menuHandler);

// Orders - specific routes BEFORE CRUD
router.post('/orders', ctrl.createOrderHandler);
router.post('/orders/merge', requireRole('admin', 'caisse', 'caissier', 'croupier'), ctrl.mergeRestaurantOrdersHandler);
router.post('/orders/close-all', ctrl.closeAllRestaurantOrdersHandler);
router.get('/orders', ctrl.ordersCrud.list);
router.get('/orders/in-progress', ctrl.ordersInProgressHandler);
router.get('/orders/active-by-table/:tableId', ctrl.activeOrderByTableHandler);
router.get('/orders/history-total', requireRole('admin', 'caisse', 'caissier', 'hotesse', 'serveur'), ctrl.historyTotalHandler);
router.get('/kitchen/orders', requireRole('admin', 'cuisine'), ctrl.kitchenOrdersHandler);
router.put('/kitchen/items/:itemId/ready', requireRole('admin', 'cuisine', 'croupier', 'caisse', 'caissier'), ctrl.markKitchenOrderItemReadyHandler);
router.put('/orders/items/:itemId/status', requireRole('admin', 'croupier', 'caisse', 'caissier'), ctrl.updateRestaurantOrderItemStatusHandler);
router.get('/orders/:id/invoice', requireRole('admin', 'manager', 'croupier', 'caisse', 'caissier'), ctrl.orderInvoiceHandler);
router.get('/orders/:id/invoice.pdf', requireRole('admin', 'manager', 'croupier', 'caisse', 'caissier'), ctrl.orderInvoicePdfHandler);
router.get('/orders/:id/detail', ctrl.orderDetailHandler);
router.get('/orders/:id(\\d+)', ctrl.orderByIdHandler);
router.put('/orders/:id', ctrl.updateOrderHandler);
router.put('/orders/:id/status', requireRole('admin', 'manager', 'receptioniste', 'croupier', 'caisse', 'caissier', 'hotesse', 'serveur'), ctrl.updateOrderStatusHandler);
router.delete('/orders/:id', requireRole('admin', 'manager', 'croupier'), ctrl.removeOrderHandler);
router.use('/orders', createCrudRouter(ctrl.ordersCrud));
router.use('/order-items', createCrudRouter(ctrl.orderItemsCrud));

// Recipes routes removed

// Cashiers & Sessions
router.post('/cashier/open', ctrl.openCashierHandler);
router.post('/cashier/close', ctrl.closeCashierHandler);
router.get('/cashier/status', ctrl.cashierStatusHandler);
router.use('/cashiers', createCrudRouter(ctrl.cashiersCrud));
router.use('/sessions', createCrudRouter(ctrl.sessionsCrud));

// Payments
router.post('/payments', ctrl.processPaymentHandler);
router.post('/payments/:paymentId/correct', requireRole('admin', 'croupier', 'caisse', 'caissier'), ctrl.correctPaymentHandler);
router.post('/bill-to-room', ctrl.billToRoomHandler);

// Stats
router.get('/stats', ctrl.statsHandler);

module.exports = router;
