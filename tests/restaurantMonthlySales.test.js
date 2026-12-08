const assert = require('node:assert/strict');
const test = require('node:test');
const { pool } = require('../config/db');

const originalQuery = pool.query;

test('monthly restaurant sales aggregate paid product quantities by year and month', async () => {
  const rows = [{
    source_module: 'RESTAURANT',
    product_id: '12',
    produit: 'Pizza',
    categorie: 'Plats',
    mois: '8',
    quantite_totale: '21',
  }];
  let executedQuery;
  pool.query = async (sql, params) => {
    executedQuery = { sql, params };
    return [rows];
  };

  const modelPath = require.resolve('../models/restaurantProductHistory.model');
  delete require.cache[modelPath];
  const { getMonthlyProductSales } = require(modelPath);

  try {
    const report = await getMonthlyProductSales(2026);

    assert.deepEqual(executedQuery.params, ['2026-01-01 00:00:00', '2027-01-01 00:00:00']);
    assert.match(executedQuery.sql, /o\.statut IN \('PAYEE', 'PAYE'\)/);
    assert.match(executedQuery.sql, /MONTH\(o\.created_at\)/);
    assert.deepEqual(report, [{
      source_module: 'RESTAURANT',
      product_id: 12,
      produit: 'Pizza',
      categorie: 'Plats',
      mois: 8,
      quantite_totale: 21,
    }]);
  } finally {
    pool.query = originalQuery;
    delete require.cache[modelPath];
  }
});
