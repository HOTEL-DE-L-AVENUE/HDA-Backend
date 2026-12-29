// routes/barRoutes.js
const express = require('express');
const ctrl = require('../controllers/barController');
const { createCrudRouter } = require('./routeFactory');
const { requireAuth, requireRole } = require('../middlewares/auth');
const ApiError = require('../utils/ApiError');
const { pool, ensureVipOperationalTables } = require('../config/db');
const { runWithBusinessModule } = require('../utils/businessModuleContext');

const router = express.Router();
const managementRoles = requireRole('admin', 'manager');
const adminOnly = requireRole('admin');
const cashierRoles = requireRole('admin', 'manager', 'croupier', 'caisse', 'caissier');
const barHistoryRoles = requireRole('admin', 'manager', 'caisse', 'caissier', 'croupier', 'hotesse', 'serveur', 'barman', 'water');
const paymentCorrectionRoles = requireRole('admin', 'croupier', 'caisse', 'caissier');

const mergeOrderRoles = (req, res, next) => {
	const role = String(req.user?.role || '').trim().toLowerCase();
	if (['caisse', 'caissier', 'croupier', 'admin', 'super_admin', 'superadmin', 'super admin'].includes(role)) return next();
	return next(ApiError.forbidden('Seuls la caisse et le super administrateur peuvent fusionner deux factures.'));
};
	const orderRoles = requireRole('admin', 'manager', 'receptioniste', 'croupier', 'caisse', 'caissier', 'water', 'barman', 'hotesse');
	const createOrderRoles = requireRole('admin', 'manager', 'receptioniste', 'croupier', 'caisse', 'caissier', 'water', 'barman', 'hotesse');

const orderStatusRoles = (req, res, next) => {
	const rawStatut = String(req.body?.statut ?? req.body?.status ?? '').trim()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toUpperCase()
		.replace(/[\s-]+/g, '_');
	const statusAliases = {
		EN_ATTENTE: 'EN_ATTENTE',
		EN_PREPARATION: 'EN_PREPARATION',
		EN_COURS: 'EN_PREPARATION',
		ENCOURS: 'EN_PREPARATION',
		DEMARRER: 'EN_PREPARATION',
		DEMARRAGE: 'EN_PREPARATION',
		DEMARREE: 'EN_PREPARATION',
		COMMENCEE: 'EN_PREPARATION',
		PRETE: 'PRETE',
		READY: 'PRETE',
		SERVIE: 'SERVIE',
		SERVED: 'SERVIE',
		ENCAISSEE: 'ENCAISSEE',
		PAYEE: 'ENCAISSEE',
		PAID: 'ENCAISSEE',
		ANNULEE: 'ANNULEE',
		CANCELLED: 'ANNULEE',
	};
	const statut = statusAliases[rawStatut];
	if (statut && req.body) {
		req.body.statut = statut;
		delete req.body.status;
	}
	const rolesByStatus = {
		ENCAISSEE: ['admin', 'manager', 'croupier', 'caisse', 'caissier'],
		EN_PREPARATION: ['admin', 'manager', 'receptioniste', 'croupier', 'barman', 'water', 'hotesse', 'caisse', 'caissier'],
		PRETE: ['admin', 'manager', 'croupier', 'caisse', 'caissier'],
		SERVIE: ['admin', 'manager', 'croupier', 'barman', 'water', 'caisse', 'caissier'],
		ANNULEE: ['admin', 'manager', 'croupier'],
	};
	// Unknown values are rejected by the controller's status validation. Keep
	// operational roles from receiving a misleading admin/manager 403 before
	// that validation runs; recognized statuses still use their specific matrix.
	const middleware = requireRole(...(rolesByStatus[statut] || [
		'admin', 'manager', 'croupier', 'barman', 'water', 'hotesse', 'caisse', 'caissier',
	]));
	return middleware(req, res, next);
};

router.use(requireAuth, (req, res, next) => {
	const role = String(req.user?.role || '').trim().toLowerCase();
	if (role === 'receptioniste') {
		return next(require('../utils/ApiError').forbidden('Le rôle réceptionniste est limité au PAF dans le module Bar'));
	}
	if (!['serveur', 'hotesse', 'caisse', 'caissier', 'barman', 'water', 'croupier'].includes(role)) return next();
	let modules = req.user?.module;
	if (typeof modules === 'string') {
		try { modules = JSON.parse(modules); } catch { modules = modules.split(',').map((item) => item.trim()); }
	}
	if (!Array.isArray(modules)) modules = [];
	modules = modules
		.map((item) => typeof item === 'string' ? item : item?.id ?? item?.name)
		.filter(Boolean)
		.map((item) => String(item).trim().toLowerCase());
 const isVipRoute = /(?:^|\/)vip(?:\/|$)/i.test(String(req.baseUrl || ''));
 const requiredModule = isVipRoute ? 'vip' : 'bar';
 if (!modules.includes(requiredModule)) {
  return next(require('../utils/ApiError').forbidden(`Accès refusé. Le module ${isVipRoute ? 'VIP' : 'Bar'} doit être attribué à ce compte.`));
	}
	const method = req.method;
	const path = req.path;
	if (role === 'caisse' || role === 'caissier') {
		if (method === 'GET' && ['/products', '/stock', '/tables', '/orders', '/history', '/transactions', '/sessions/open', '/cashier-status'].includes(path)) return next();
		if (method === 'GET' && /^\/orders\/active-by-table\/\d+$/.test(path)) return next();
		if (method === 'GET' && /^\/orders\/\d+\/payments$/.test(path)) return next();
		if (method === 'GET' && /^\/reports\/\d{4}-\d{2}-\d{2}$/.test(path)) return next();
		if (method === 'GET' && /^\/sales-report\/\d{4}$/.test(path)) return next();
		if (method === 'POST' && path === '/orders') return next();
		if (method === 'POST' && /^\/orders\/active-table\/\d+\/items$/.test(path)) return next();
		if (method === 'POST' && path === '/reports') return next();
		if (method === 'POST' && /^\/orders\/\d+\/payments$/.test(path)) return next();
		if (method === 'POST' && /^\/orders\/\d+\/payments\/\d+\/correct$/.test(path)) return next();
		if (method === 'PUT' && /^\/orders\/\d+$/.test(path)) return next();
		if (method === 'POST' && path === '/orders/merge') return next();
		if (method === 'PUT' && /^\/orders\/items\/\d+\/status$/.test(path)) return next();
		if (method === 'PUT' && /^\/orders\/\d+\/status$/.test(path)) return next();
		if (method === 'POST' && ['/orders/close-all', '/sessions/open', '/sessions/close'].includes(path)) return next();
		return next(require('../utils/ApiError').forbidden('Le rÃ´le caisse est limitÃ© aux chiffres et aux opÃ©rations dâ€™encaissement du Bar'));
	}
	const canViewProducts = method === 'GET' && (/^\/products(?:\/\d+)?$/.test(path) || path === '/stock' || path === '/tables');
	const canReadOwnPaidOrderHistory = method === 'GET' && path === '/history';
	const canManageOrders = /^\/orders(?:\/\d+)?(?:\/status)?$/.test(path) && (
		method === 'GET' || method === 'POST' && path === '/orders' || method === 'PUT'
	) || method === 'GET' && /^\/orders\/active-by-table\/\d+$/.test(path)
		|| method === 'POST' && /^\/orders\/active-table\/\d+\/items$/.test(path);
	if (canViewProducts || canManageOrders || canReadOwnPaidOrderHistory) return next();
	return next(require('../utils/ApiError').forbidden('Le rÃ´le serveur est limitÃ© aux produits et aux commandes'));
});

router.use(async (req, res, next) => {
 const isVipRoute = /(?:^|\/)vip(?:\/|$)/i.test(String(req.baseUrl || ''));
 if (isVipRoute) {
  try {
   await ensureVipOperationalTables();
   return runWithBusinessModule('vip', next);
  } catch (error) {
   return next(error);
  }
 }
 return runWithBusinessModule('bar', next);
});

router.use(async (req, res, next) => {
 if (req.method !== 'GET' || !/^\/(?:products(?:\/\d+)?|stock)$/.test(req.path)) return next();
 try {
  await pool.query(
   "INSERT IGNORE INTO bar_stock (product_id, quantite, seuil_minimum, unite) SELECT id, 0, 5, 'unitÃ©s' FROM bar_products"
  );
  return next();
 } catch (error) {
  return next(error);
 }
});

// Stock bar
router.get('/stock', ctrl.getBarStockHandler);
router.post('/stock', managementRoles, ctrl.addBarStockHandler);
router.put('/stock/:id', managementRoles, ctrl.updateBarStockHandler);
router.delete('/stock/:id', managementRoles, ctrl.deleteBarStockHandler);

// Products / Cocktails
router.get('/products', ctrl.productsCrud.list);
router.get('/products/:id', ctrl.productsCrud.getOne);
router.post('/products/:id/archive', managementRoles, ctrl.productsCrud.archive);
router.use('/products', managementRoles, createCrudRouter(ctrl.productsCrud));

// Ã‰quipements propres au Bar â€” accÃ¨s rÃ©servÃ© Ã  l'administrateur.
router.use('/equipments', adminOnly, createCrudRouter(ctrl.barEquipmentsCrud));

// Tables â€” stats route BEFORE CRUD so it doesn't get caught by/:id wildcard
router.get('/tables/stats', ctrl.tablesStatsHandler);
router.get('/tables', ctrl.tablesCrud.list);
router.get('/tables/:id', ctrl.tablesCrud.getOne);
router.post('/tables', adminOnly, ctrl.tablesCrud.create);
router.put('/tables/:id', managementRoles, ctrl.tablesCrud.update);
router.delete('/tables/:id', managementRoles, ctrl.tablesCrud.remove);

// Cashiers
router.get('/cashier-status', ctrl.cashierStatusHandler);
router.get('/cashiers', ctrl.cashiersCrud.list);
router.get('/cashiers/:id', ctrl.cashiersCrud.getOne);
router.use('/cashiers', managementRoles, createCrudRouter(ctrl.cashiersCrud));

// Sessions â€” all specific routes BEFORE CRUD middleware
router.post('/sessions/open', cashierRoles, ctrl.openCashierHandler);
router.post('/sessions/close', cashierRoles, ctrl.closeCashierHandler);
router.get('/sessions/open', ctrl.openSessionsHandler);
router.get('/sessions/stats', ctrl.sessionStatsHandler);
router.get('/sessions', ctrl.sessionsCrud.list);
router.get('/sessions/:id', ctrl.currentSessionHandler);
router.use('/sessions', managementRoles, createCrudRouter(ctrl.sessionsCrud));

// Commandes bar
router.get('/sales-report/:year', cashierRoles, ctrl.getMonthlySalesReportHandler);
router.get('/history', barHistoryRoles, ctrl.listBarHistoryHandler);
// Operational Bar roles need the exclusion list to render their scoped history;
// only managers/admins can modify exclusions.
router.get('/history/exclusions', barHistoryRoles, ctrl.listBarHistoryExclusionsHandler);
router.delete('/history/exclusions', managementRoles, ctrl.hideBarHistoryEntryHandler);
router.get('/reports/current', cashierRoles, ctrl.getActiveBarReportHandler);
router.get('/reports/:date', cashierRoles, ctrl.getBarReportHandler);
router.post('/reports', cashierRoles, ctrl.saveBarReportHandler);

// Historique produits (admin et manager)
router.get('/product-history', barHistoryRoles, ctrl.getProductHistoryHandler);
router.delete('/product-history', managementRoles, ctrl.deleteProductHistoryEntryHandler);

router.get('/orders', ctrl.listBarOrdersHandler);
router.get('/orders/active-by-table/:tableId', ctrl.activeOrderByTableHandler);
router.post('/orders', createOrderRoles, ctrl.createBarOrderHandler);
router.post('/orders/merge', mergeOrderRoles, ctrl.mergeBarOrdersHandler);
router.post('/orders/active-table/:tableId/items', createOrderRoles, ctrl.appendActiveTableItemsHandler);
router.put('/orders/:id', orderRoles, ctrl.updateBarOrderHandler);
router.delete('/orders/:id/items/:itemId', requireRole('admin', 'manager'), ctrl.deleteBarOrderItemHandler);
router.put('/orders/items/:itemId/status', requireRole('admin', 'croupier', 'caisse', 'caissier', 'barman'), ctrl.updateBarOrderItemStatusHandler);
router.put('/orders/:id/status', orderStatusRoles, ctrl.updateBarOrderStatusHandler);
router.get('/orders/:id/payments', cashierRoles, ctrl.getBarOrderPaymentsHandler);
router.post('/orders/:id/payments', cashierRoles, ctrl.recordBarOrderPaymentsHandler);
router.post('/orders/:id/payments/:paymentId/correct', paymentCorrectionRoles, ctrl.correctBarOrderPaymentHandler);
router.post('/orders/close-all', cashierRoles, ctrl.closeAllBarOrdersHandler);
router.delete('/orders/:id', requireRole('admin', 'manager', 'croupier'), ctrl.deleteBarOrderHandler);

// Transactions â€” commandes caisse
router.get('/transactions', ctrl.listTransactionsHandler);
router.post('/transactions', cashierRoles, ctrl.addTransactionHandler);
router.get('/transactions/latest', ctrl.latestTransactionsByProductHandler);

module.exports = router;
