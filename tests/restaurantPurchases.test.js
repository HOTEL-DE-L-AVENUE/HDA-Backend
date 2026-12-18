const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ensurePurchaseCreatedAtSchema,
  normalizeHistoricalBarLabels,
  ensureCuisineRoleSchema,
} = require('../services/databaseMigrations');

test('purchase timestamp migration adds the column and restores dates from stock receipts', async () => {
  const statements = [];
  const database = {
    query: async (sql) => {
      statements.push(sql);
      return sql === 'SHOW COLUMNS FROM purchases' ? [[{ Field: 'statut' }]] : [[], []];
    },
  };

  await ensurePurchaseCreatedAtSchema(database);

  assert.match(statements[1], /ADD COLUMN created_at DATETIME NULL DEFAULT NULL/);
  assert.match(statements[2], /source_module = 'ACHAT'/);
  assert.match(statements[2], /MIN\(created_at\)/);
  assert.match(statements[3], /DEFAULT CURRENT_TIMESTAMP/);
});

test('purchase timestamp migration is safe when the column already exists', async () => {
  const statements = [];
  const database = {
    query: async (sql) => {
      statements.push(sql);
      return [[{ Field: 'created_at' }]];
    },
  };

  await ensurePurchaseCreatedAtSchema(database);

  assert.deepEqual(statements, ['SHOW COLUMNS FROM purchases']);
});

test('bar history migration fixes malformed descriptions and product capitalization', async () => {
  const statements = [];
  const database = {
    query: async (sql, values) => {
      statements.push({ sql, values });
      if (sql.startsWith('SHOW TABLES LIKE')) return [[{ name: 'table' }]];
      return [{ affectedRows: 1 }];
    },
  };

  await normalizeHistoricalBarLabels(database);

  assert.deepEqual(statements[1].values, [
    'Sortie de stock â€” commande bar #',
    'Sortie de stock — commande bar #',
    'Sortie de stock â€” commande bar #%'
  ]);
  assert.deepEqual(statements[3].values, ['Gin Harpoon', 'Gin HarpooN']);
});

test('bar history migration skips missing tables', async () => {
  const statements = [];
  const database = {
    query: async (sql) => {
      statements.push(sql);
      return [[]];
    },
  };

  await normalizeHistoricalBarLabels(database);

  assert.deepEqual(statements, [
    "SHOW TABLES LIKE 'financial_transactions'",
    "SHOW TABLES LIKE 'bar_products'",
  ]);
});

test('role schema migration adds cuisine while preserving current and supported roles', async () => {
  const statements = [];
  const database = {
    query: async (sql) => {
      statements.push(sql);
      if (sql.startsWith('SHOW COLUMNS')) return [[{ Type: "enum('admin','manager')" }], []];
      if (sql.startsWith('SELECT DISTINCT role')) return [[{ role: 'admin' }, { role: '' }], []];
      return [{ affectedRows: 1 }, []];
    },
  };

  await ensureCuisineRoleSchema(database);

  const alter = statements.find((sql) => sql.startsWith('ALTER TABLE users'));
  assert.match(alter, /'cuisine'/);
  assert.match(alter, /'admin'/);
  assert.match(alter, /'manager'/);
  assert.match(alter, /'stock_manager'/);
});
