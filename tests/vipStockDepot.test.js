const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { runWithBusinessModule, getBusinessModule, rewriteVipSql } = require('../utils/businessModuleContext');

const dbPath = require.resolve('../config/db');
const stockModelPath = require.resolve('../models/stockModel');
const crudFactoryPath = require.resolve('../models/crudFactory');
const originalDbModule = require.cache[dbPath];
const queryCalls = [];
let currentVipQuantity = 3;
let vipProductCategory = 'Tapas';
let pendingTransfer = null;

const connection = {
  async query(sql, params = []) {
    queryCalls.push({ sql, params, module: getBusinessModule() });
    if (sql.includes('SELECT COALESCE(SUM(quantite), 0) AS total')) return [[{ total: 0 }], []];
    if (sql.includes('SELECT id FROM bar_products')) return [[{ id: 42 }], []];
    if (sql.includes('SELECT * FROM stock_transfer_requests')) return [[pendingTransfer], []];
    if (sql.includes('SELECT bp.id, bp.nom')) {
      return [[{ id: 42, nom: 'Burger Zebu', prix_achat: 0, prix_vente: 0, categorie: vipProductCategory, unite: 'unités' }], []];
    }
    if (sql.includes('SELECT id, categorie FROM bar_products')) return [[{ id: 42, categorie: vipProductCategory }], []];
    if (sql.includes('SELECT id, nom FROM bar_products')) return [[{ id: 42, nom: 'Burger Zebu' }], []];
    if (sql.includes('SELECT quantite FROM bar_central_stock')) return [[{ quantite: currentVipQuantity }], []];
    if (sql.includes('SELECT id, quantite FROM bar_stock') || sql.includes('SELECT quantite FROM bar_stock')) {
      return [[{ id: 8, quantite: currentVipQuantity }], []];
    }
    if (sql.includes('SELECT * FROM bar_stock_movements')) return [[{ id: 10 }], []];
    return [{ insertId: 10 }, []];
  },
};

const pool = {
  async query(sql) {
    queryCalls.push({ sql, params: [] });
    if (sql.includes("CONCAT('VIP-', p.id)")) {
      return [[{
        cle: 'VIP-42',
        module: 'VIP',
        emplacement: 'VIP',
        product_id: 42,
        item_type: 'BAR_PRODUCT',
        location_id: 13,
        nom: 'Burger Zebu',
        categorie: vipProductCategory,
        quantite: currentVipQuantity,
        unite: 'unités',
        seuil_minimum: 0,
      }], []];
    }
    if (sql.includes('13 AS depot_location_id')) {
      return [[{
        item_type: 'BAR_PRODUCT',
        item_id: 42,
        categorie: vipProductCategory,
        depot_location_id: 13,
        depot_nom: 'VIP',
        quantite: currentVipQuantity,
      }], []];
    }
    if (sql.includes("NOT IN ('pizza', 'billard')")) {
      return [[{
        item_type: 'BAR_PRODUCT',
        item_id: 42,
        categorie: vipProductCategory,
        depot_location_id: 6,
        depot_nom: 'Dépôt principal Bar',
        quantite: currentVipQuantity,
      }], []];
    }
    return [[], []];
  },
};

const mockDbModule = new Module(dbPath);
mockDbModule.filename = dbPath;
mockDbModule.loaded = true;
mockDbModule.exports = { pool, withTransaction: (callback) => callback(connection) };
require.cache[dbPath] = mockDbModule;

const stockModel = require('../models/stockModel');

test.after(() => {
  delete require.cache[stockModelPath];
  delete require.cache[crudFactoryPath];
  if (originalDbModule) require.cache[dbPath] = originalDbModule;
  else delete require.cache[dbPath];
});

test('the VIP depot exposes Bar inventory in the VIP context', async () => {
  queryCalls.length = 0;
  vipProductCategory = 'Cocktails';
  const regularItems = await runWithBusinessModule('bar', () => stockModel.listCentralDepotItems());
  assert.equal(regularItems.some((item) => Number(item.depot_location_id) === 13), false);

  const vipItems = await runWithBusinessModule('vip', () => stockModel.listCentralDepotItems());
  assert.equal(vipItems.some((item) => item.depot_location_id === 13 && item.categorie === 'Cocktails'), true);
  assert.equal(queryCalls.some(({ sql }) => sql.includes("= 'tapas'") && sql.includes('depot_location_id = 13')), false);
  vipProductCategory = 'Tapas';
});

test('the consolidated stock overview exposes VIP as its own service location', async () => {
  queryCalls.length = 0;
  const items = await runWithBusinessModule('vip', () => stockModel.stockOverview());

  assert.equal(items.some((item) => item.cle === 'VIP-42'
    && item.module === 'VIP' && item.location_id === 13), true);
});

test('the consolidated overview keeps exhausted Bar and Frigo Bar items visible', async () => {
  queryCalls.length = 0;
  await runWithBusinessModule('bar', () => stockModel.stockOverview());

  const overviewSql = queryCalls.find(({ sql }) => sql.includes("CONCAT('BAR-', p.id)"))?.sql;
  assert.ok(overviewSql);
  assert.match(overviewSql, /COALESCE\(s\.quantite, 0\) > 0\s+OR EXISTS\s+\(\s+SELECT 1 FROM bar_stock_movements bsm\s+WHERE bsm\.product_id = p\.id AND bsm\.location_id = 3\s+\)/);

  const fridgeSql = overviewSql.slice(
    overviewSql.indexOf("SELECT CONCAT('STK-'"),
    overviewSql.indexOf("SELECT CONCAT('ING-'")
  );
  assert.match(fridgeSql, /s\.location_id NOT IN \(6, 7\)/);
  assert.doesNotMatch(fridgeSql, /s\.quantite\s*>\s*0/i);
});

test('VIP stock history filters by the VIP location instead of treating the key as a regular stock row', async () => {
  queryCalls.length = 0;
  await runWithBusinessModule('vip', () => stockModel.listStockHistory({ cle: 'VIP-42' }));

  assert.equal(queryCalls.some(({ sql }) =>
    sql.includes('AND m.product_id = ? AND m.location_id = 13')), true);
});

test('the central Bar depot lists Tapas for transfer to VIP', async () => {
  queryCalls.length = 0;
  const items = await runWithBusinessModule('bar', () => stockModel.listCentralDepotItems());

  assert.equal(items.some((item) => item.depot_location_id === 6 && item.categorie === 'Tapas'), true);
  assert.equal(queryCalls.some(({ sql }) => sql.includes("NOT IN ('pizza', 'billard')")), true);
});

test('VIP depot quantity changes update VIP bar stock and record movement at location 13', async () => {
  queryCalls.length = 0;
  const result = await runWithBusinessModule('vip', () =>
    stockModel.updateCentralDepotItem('BAR_PRODUCT', 42, 13, 8, 7)
  );

  assert.equal(result.quantite, 8);
  assert.equal(queryCalls.some(({ sql, params }) =>
    sql.includes('UPDATE bar_stock SET quantite = ?') && params[0] === 8
  ), true);
  const movement = queryCalls.find(({ sql }) => sql.includes('INSERT INTO bar_stock_movements'));
  assert.ok(movement);
  assert.equal(movement.params[1], 13);
  assert.equal(movement.params[3], 5);
  assert.equal(runWithBusinessModule('vip', () =>
    rewriteVipSql('UPDATE bar_stock SET quantite = ?')
  ), 'UPDATE vip_bar_stock SET quantite = ?');
});

test('the VIP depot accepts all Bar categories but still requires the VIP context', async () => {
  await assert.rejects(
    runWithBusinessModule('bar', () => stockModel.receiveCentralStock({
      item_type: 'BAR_PRODUCT', item_id: 42, depot_location_id: 13, quantite: 1,
    })),
    /dépôt VIP/
  );

  vipProductCategory = 'Cocktails';
  const updated = await runWithBusinessModule('vip', () => stockModel.updateCentralDepotItem('BAR_PRODUCT', 42, 13, 4));
  assert.equal(updated.quantite, 4);
  vipProductCategory = 'Tapas';
});

test('Bar products from the central Bar depot can transfer to VIP', async () => {
  queryCalls.length = 0;
  vipProductCategory = 'Cocktails';
  const transfer = await runWithBusinessModule('vip', () => stockModel.createStockTransferRequest({
    item_type: 'BAR_PRODUCT',
    item_id: 42,
    quantite: 1,
    depot_location_id: 6,
    destination_location_id: 13,
  }, 7));

  assert.equal(transfer.source_location_id, 6);
  assert.equal(transfer.destination_location_id, 13);
  assert.equal(queryCalls.some(({ sql }) => sql.includes('INSERT INTO stock_transfer_requests')), true);

  await assert.rejects(
    runWithBusinessModule('bar', () => stockModel.createStockTransferRequest({
      item_type: 'BAR_PRODUCT',
      item_id: 42,
      quantite: 1,
      depot_location_id: 13,
      destination_location_id: 3,
    }, 7)),
    /emplacements différents/
  );
  vipProductCategory = 'Tapas';
});

test('approving a central Bar-to-VIP transfer moves any Bar category in each context', async () => {
  queryCalls.length = 0;
  vipProductCategory = 'Cocktails';
  pendingTransfer = {
    id: 91,
    statut: 'EN_ATTENTE',
    item_type: 'BAR_PRODUCT',
    item_id: 42,
    source_location_id: 6,
    destination_location_id: 13,
    quantite: 1,
    motif: 'VIP',
    commentaire: null,
  };

  await runWithBusinessModule('vip', () => stockModel.reviewStockTransferRequest(91, true, 7));

  const movements = queryCalls.filter(({ sql }) => sql.includes('INSERT INTO bar_stock_movements'));
  assert.deepEqual(movements.map(({ module }) => module), ['bar', 'vip']);
  assert.match(movements[0].sql, /VALUES \(\?, 6, 'SORTIE'/);
  assert.equal(movements[1].params[1], 13);
  vipProductCategory = 'Tapas';
  pendingTransfer = null;
});

test('approving a VIP-to-Bar transfer debits VIP and credits Bar', async () => {
  queryCalls.length = 0;
  pendingTransfer = {
    id: 92,
    statut: 'EN_ATTENTE',
    item_type: 'BAR_PRODUCT',
    item_id: 42,
    source_location_id: 13,
    destination_location_id: 3,
    quantite: 1,
    motif: 'Bar',
    commentaire: null,
  };

  await runWithBusinessModule('vip', () => stockModel.reviewStockTransferRequest(92, true, 7));

  const movements = queryCalls.filter(({ sql }) => sql.includes('INSERT INTO bar_stock_movements'));
  assert.deepEqual(movements.map(({ module, params }) => [module, params[1]]), [
    ['vip', 13],
    ['bar', 3],
  ]);
  pendingTransfer = null;
});
