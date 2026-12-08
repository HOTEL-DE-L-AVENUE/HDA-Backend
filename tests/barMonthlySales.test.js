const assert = require('node:assert/strict');
const test = require('node:test');
const { pool } = require('../config/db');

const originalQuery = pool.query;

test('monthly Bar sales aggregate paid product quantities by year and month', async () => {
  const rows = [{
    product_id: '7',
    produit: 'Jus frais',
    categorie: 'Sans alcool',
    mois: '6',
    quantite_totale: '14',
  }];
  let executedQuery;
  pool.query = async (sql, params) => {
    executedQuery = { sql, params };
    return [rows];
  };

  const modelPath = require.resolve('../models/barProductHistory.model');
  delete require.cache[modelPath];
  const { getMonthlyProductSales } = require(modelPath);

  try {
    const report = await getMonthlyProductSales(2026);

    assert.deepEqual(executedQuery.params, ['2026-01-01 00:00:00', '2027-01-01 00:00:00']);
    assert.match(executedQuery.sql, /bt\.statut = 'PAYEE'/);
    assert.match(executedQuery.sql, /MONTH\(bt\.created_at\)/);
    assert.deepEqual(report, [{
      source_module: 'BAR',
      product_id: 7,
      produit: 'Jus frais',
      categorie: 'Sans alcool',
      mois: 6,
      quantite_totale: 14,
    }]);
  } finally {
    pool.query = originalQuery;
    delete require.cache[modelPath];
  }
});
