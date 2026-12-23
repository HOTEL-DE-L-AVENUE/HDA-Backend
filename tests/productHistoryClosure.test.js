const assert = require('node:assert/strict');
const test = require('node:test');
const { pool } = require('../config/db');

const originalQuery = pool.query;

test('Restaurant product history includes closed orders and excludes cancelled orders', async () => {
  const rows = [{
    date_vente: '2026-03-12',
    product_id: '14',
    produit: 'Plat du jour',
    categorie: 'Plats',
    modes_paiement: null,
    credit_details: null,
    quantite_totale: '2',
    montant_total: '24000',
    nb_commandes: '1',
  }];
  let salesQuery = '';
  pool.query = async (sql) => {
    if (sql.includes('CREATE TABLE IF NOT EXISTS restaurant_sale_hidden_orders')) return [[]];
    salesQuery = sql;
    return [rows];
  };

  const modelPath = require.resolve('../models/restaurantProductHistory.model');
  delete require.cache[modelPath];

  try {
    const { getProductHistory } = require(modelPath);
    const history = await getProductHistory();

    assert.match(salesQuery, /UPPER\(COALESCE\(o\.statut, ''\)\) <> 'ANNULEE'/);
    assert.match(salesQuery, /IN \('PAYEE', 'PAYE', 'CLOTUREE'\)/);
    assert.match(salesQuery, /OR o\.cloture_at IS NOT NULL/);
    assert.match(salesQuery, /hidden\.order_id IS NULL\s+OR UPPER\(COALESCE\(o\.statut, ''\)\) = 'CLOTUREE'/);
    assert.deepEqual(history, [{
      date_vente: '2026-03-12',
      product_id: 14,
      produit: 'Plat du jour',
      categorie: 'Plats',
      modes_paiement: 'INCONNU',
      credit_details: null,
      quantite_totale: 2,
      montant_total: 24000,
      nb_commandes: 1,
    }]);
  } finally {
    pool.query = originalQuery;
    delete require.cache[modelPath];
  }
});

test('Bar product history includes orders closed by timestamp and excludes cancelled orders', async () => {
  const barOrderModel = require('../models/barOrder.model');
  const barTransactionModel = require('../models/barTransaction.model');
  const barOrderPaymentModel = require('../models/barOrderPayment.model');
  const originalEnsureBarOrderTables = barOrderModel.ensureBarOrderTables;
  const originalEnsureBarTransactionsSchema = barTransactionModel.ensureBarTransactionsSchema;
  const originalEnsureBarOrderPaymentSchema = barOrderPaymentModel.ensureBarOrderPaymentSchema;
  const rows = [{
    date_vente: '2026-03-12',
    product_id: '8',
    produit: 'Jus',
    categorie: 'Boissons',
    modes_paiement: 'INCONNU',
    credit_details: null,
    quantite_totale: '1',
    montant_total: '5000',
    nb_commandes: '1',
  }];
  let salesQuery = '';
  pool.query = async (sql) => {
    if (sql.includes('CREATE TABLE IF NOT EXISTS bar_product_history_exclusions')
      || sql.includes('CREATE TABLE IF NOT EXISTS bar_history_exclusions')) return [[]];
    if (sql.includes('COUNT(DISTINCT s.order_id) AS nb_commandes_jour')) {
      return [[{ date_vente: '2026-03-12', nb_commandes_jour: '1' }]];
    }
    salesQuery = sql;
    return [rows];
  };
  barOrderModel.ensureBarOrderTables = async () => {};
  barTransactionModel.ensureBarTransactionsSchema = async () => {};
  barOrderPaymentModel.ensureBarOrderPaymentSchema = async () => {};

  const modelPath = require.resolve('../models/barProductHistory.model');
  delete require.cache[modelPath];

  try {
    const { getProductHistory } = require(modelPath);
    const history = await getProductHistory();

    assert.match(salesQuery, /UPPER\(COALESCE\(bo\.statut, ''\)\) <> 'ANNULEE'/);
    assert.match(salesQuery, /OR bo\.cloture_at IS NOT NULL/);
    assert.match(salesQuery, /s\.is_closed = 1 OR NOT EXISTS/);
    assert.match(salesQuery, /s\.order_id IS NULL OR s\.is_closed = 1 OR NOT EXISTS/);
    assert.deepEqual(history, [{
      date_vente: '2026-03-12',
      product_id: 8,
      produit: 'Jus',
      categorie: 'Boissons',
      modes_paiement: 'INCONNU',
      credit_details: null,
      quantite_totale: 1,
      montant_total: 5000,
      nb_commandes: 1,
      nb_commandes_jour: 1,
    }]);
  } finally {
    pool.query = originalQuery;
    barOrderModel.ensureBarOrderTables = originalEnsureBarOrderTables;
    barTransactionModel.ensureBarTransactionsSchema = originalEnsureBarTransactionsSchema;
    barOrderPaymentModel.ensureBarOrderPaymentSchema = originalEnsureBarOrderPaymentSchema;
    delete require.cache[modelPath];
  }
});
