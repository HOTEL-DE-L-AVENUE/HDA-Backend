const { createCrudModel } = require('./crudFactory');

const BarTables = createCrudModel({
  table: 'bar_tables',
  pk: 'id',
  fields: ['numero', 'capacite', 'statut'],
  sortable: ['id', 'numero', 'statut'],
});

let defaultBarTablesPromise;

function getMissingStandardBarTableNumbers(existingTables) {
  const existingNumbers = new Set(existingTables
    .map((table) => String(table.numero ?? '').trim().toUpperCase().replace(/^TB?\s*/, ''))
    .filter((numero) => /^\d+$/.test(numero))
    .map(Number));
  return Array.from({ length: 16 }, (_, index) => index + 1)
    .filter((number) => !existingNumbers.has(number));
}

async function ensureDefaultBarTables() {
  const { pool } = require('../config/db');
  if (!defaultBarTablesPromise) {
    defaultBarTablesPromise = (async () => {
      const [existingTables] = await pool.query('SELECT id, numero FROM bar_tables');
      const missingTables = getMissingStandardBarTableNumbers(existingTables)
        .map((number) => [`T${number}`, number % 2 === 1 ? 4 : 2, 'LIBRE']);
      if (missingTables.length) {
        await pool.query(
          'INSERT INTO bar_tables (numero, capacite, statut) VALUES ?',
          [missingTables]
        );
      }
    })().catch((error) => {
      defaultBarTablesPromise = undefined;
      throw error;
    });
  }
  const pending = defaultBarTablesPromise;
  try {
    await pending;
  } finally {
    if (defaultBarTablesPromise === pending) defaultBarTablesPromise = undefined;
  }
}

async function tablesStats() {
  const [rows] = await require('../config/db').pool.query(`
    SELECT 
      COUNT(*) as total_tables,
      SUM(capacite) as capacite_totale,
      SUM(CASE WHEN statut = 'LIBRE' THEN 1 ELSE 0 END) as libres,
      SUM(CASE WHEN statut = 'OCCUPEE' THEN 1 ELSE 0 END) as occupees,
      SUM(CASE WHEN statut = 'RESERVEE' THEN 1 ELSE 0 END) as reservees,
      SUM(CASE WHEN statut = 'EN_COURS' THEN 1 ELSE 0 END) as en_cours
    FROM bar_tables
  `);
  return rows[0];
}

async function reconcileBarTableStatuses() {
  await require('../config/db').pool.query(`
    UPDATE bar_tables bt
       SET bt.statut = CASE
         WHEN EXISTS (
           SELECT 1 FROM bar_orders bo
            WHERE bo.table_id = bt.id
              AND bo.statut NOT IN ('ENCAISSEE', 'CLOTUREE', 'ANNULEE')
         ) THEN 'OCCUPEE'
         ELSE 'LIBRE'
       END
  `);
}

module.exports = {
  BarTables,
  tablesStats,
  ensureDefaultBarTables,
  reconcileBarTableStatuses,
  getMissingStandardBarTableNumbers,
};