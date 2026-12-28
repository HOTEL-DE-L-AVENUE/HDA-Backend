// routes/financeRoutes.js
const express = require('express');
const ctrl = require('../controllers/financeController');
const reportingCtrl = require('../controllers/financeReportingController');
const { createCrudRouter } = require('./routeFactory');
const { requireAuth, requireRole } = require('../middlewares/auth');

const router = express.Router();
const managementRoles = requireRole('admin', 'manager');
const cashierRoles = requireRole('admin', 'manager', 'caisse', 'caissier');
router.use(requireAuth);
router.use((req, res, next) => {
  const requestedModule = String(req.query?.module || req.body?.module || '').trim().toLowerCase();
  if (requestedModule !== 'vip') return next();

  let assigned = req.user?.module;
  if (typeof assigned === 'string') {
    try { assigned = JSON.parse(assigned); } catch { assigned = assigned.split(',').map((item) => item.trim()); }
  }
  if (!Array.isArray(assigned)) assigned = [];
  assigned = assigned.map((item) => typeof item === 'string' ? item : item?.id ?? item?.name)
    .filter(Boolean).map((item) => String(item).trim().toLowerCase());
  const role = String(req.user?.role || '').trim().toLowerCase();
  if (!['admin', 'manager'].includes(role) && !assigned.includes('vip')) {
    return next(require('../utils/ApiError').forbidden('Le module VIP doit être attribué à ce compte.'));
  }
  return next();
});

router.post('/invoices', managementRoles, ctrl.createInvoiceHandler);                 // POST /api/finance/invoices (avec lignes)
router.get('/invoices/:id/detail', ctrl.invoiceDetailHandler);       // GET  /api/finance/invoices/:id/detail
router.use('/invoices', managementRoles, createCrudRouter(ctrl.invoicesCrud));
router.use('/invoice-items', managementRoles, createCrudRouter(ctrl.invoiceItemsCrud));

router.post('/payments', cashierRoles, ctrl.recordPaymentHandler);                 // POST /api/finance/payments
router.use('/payments', managementRoles, createCrudRouter(ctrl.paymentsCrud));

router.get('/clients/:clientId/statement', ctrl.clientStatementHandler); // GET /api/finance/clients/:clientId/statement
router.get('/summary', ctrl.financialSummaryHandler);                   // GET /api/finance/summary
router.get('/reports/monthly', reportingCtrl.monthlyBreakdownHandler);  // GET /api/finance/reports/monthly?department=hotel&year=2026
router.get('/reports/monthly/:department/:year/:month', reportingCtrl.departmentMonthHandler); // GET /api/finance/reports/monthly/hotel/2026/11
router.get('/reports/period', reportingCtrl.periodBreakdownHandler);
router.post('/transactions', cashierRoles, ctrl.createFinancialTransactionHandler);   // POST /api/finance/transactions
router.post('/transactions/close', cashierRoles, ctrl.closeFinancialTransactionsHandler); // POST /api/finance/transactions/close (clôture de caisse)
router.get('/transactions', ctrl.listFinancialTransactionsHandler);
router.use('/transactions', managementRoles, createCrudRouter(ctrl.financialTransactionsCrud));

module.exports = router;
