// config/db.js
// Pool de connexions MySQL basé sur mysql2/promise.
// Toutes les requêtes de l'application passent par ce pool.

require('dotenv').config();
const mysql = require('mysql2/promise');
const { rewriteVipSql } = require('../utils/businessModuleContext');

const rawPool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'hda',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
  queueLimit: 0,
  dateStrings: true,
});

// Les requêtes NOW() / CURDATE() doivent toujours utiliser l'heure de Madagascar,
// quel que soit le fuseau du serveur ou de la base de données.
const MADAGASCAR_TIMEZONE = '+03:00';
rawPool.pool.on('connection', (connection) => {
  connection.query('SET time_zone = ?', [MADAGASCAR_TIMEZONE], (err) => {
    if (err) {
      console.error('[db] Impossible de régler le fuseau horaire MySQL sur UTC+3 :', err.message);
      connection.destroy();
    }
  });
});

function wrapConnection(connection) {
  return new Proxy(connection, {
    get(target, property) {
      if (property === 'query' || property === 'execute') {
        return (sql, ...args) => target[property](rewriteVipSql(sql), ...args);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// All model SQL runs through this proxy so a request scoped to VIP can use
// parallel operational tables without changing the shared Bar product catalog.
const pool = new Proxy(rawPool, {
  get(target, property) {
    if (property === 'query' || property === 'execute') {
      return (sql, ...args) => target[property](rewriteVipSql(sql), ...args);
    }
    if (property === 'getConnection') {
      return async (...args) => wrapConnection(await target.getConnection(...args));
    }
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

let vipStorageReady;

async function ensureVipOperationalTables() {
  if (!vipStorageReady) {
    vipStorageReady = (async () => {
      const [rows] = await rawPool.query(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
      );
      const sourceNames = new Set(rows.map((row) => String(row.TABLE_NAME)));
      const sourceTables = [
        ...[...sourceNames].filter((name) => name.startsWith('bar_') && name !== 'bar_products'),
        'stocks',
        'stock_movements',
        'restaurant_ingredient_stocks',
        'restaurant_ingredient_stock_movements',
      ].filter((name, index, values) => sourceNames.has(name) && values.indexOf(name) === index);

      const existingVipTables = new Set([...sourceNames].filter((name) => name.startsWith('vip_')));
      const newlyCreated = new Set();
      for (const source of sourceTables) {
        const target = `vip_${source}`;
        if (!/^[a-zA-Z0-9_]+$/.test(source)) continue;
        if (!existingVipTables.has(target)) newlyCreated.add(target);
        await rawPool.query(`CREATE TABLE IF NOT EXISTS \`${target}\` LIKE \`${source}\``);
      }

      // Start the VIP register with its own table and cashier setup. Copy the
      // current stock balances once; subsequent movements are recorded apart.
      const copyOnFirstCreate = [
        ['bar_tables', 'bar_tables'],
        ['bar_cashiers', 'bar_cashiers'],
        ['bar_equipments', 'bar_equipments'],
        ['bar_stock', 'bar_stock'],
        ['bar_central_stock', 'bar_central_stock'],
        ['stocks', 'stocks'],
        ['restaurant_ingredient_stocks', 'restaurant_ingredient_stocks'],
      ];
      for (const [targetSuffix, source] of copyOnFirstCreate) {
        const target = `vip_${targetSuffix}`;
        if (newlyCreated.has(target) && sourceNames.has(source)) {
          await rawPool.query(`INSERT INTO \`${target}\` SELECT * FROM \`${source}\``);
        }
      }
      if (newlyCreated.has('vip_bar_tables')) {
        await rawPool.query("UPDATE vip_bar_tables SET statut = 'LIBRE'");
      }
      if (newlyCreated.has('vip_bar_cashiers')) {
        await rawPool.query("UPDATE vip_bar_cashiers SET statut = 'FERMEE'");
      }

      // Articles added from either module share the catalogue. Give new
      // catalogue entries an independent, zeroed VIP stock row.
      if (sourceNames.has('bar_stock') && sourceNames.has('bar_products')) {
        await rawPool.query(
          "INSERT IGNORE INTO vip_bar_stock (product_id, quantite, seuil_minimum, unite) SELECT id, 0, 5, 'unités' FROM bar_products"
        );
      }
    })().catch((error) => {
      vipStorageReady = undefined;
      throw error;
    });
  }
  await vipStorageReady;
  // Keep the shared catalog and cashier roster available to VIP as either is
  // changed in the Bar setup; only the VIP quantities and sessions stay local.
  await rawPool.query(
    "INSERT IGNORE INTO vip_bar_stock (product_id, quantite, seuil_minimum, unite) SELECT id, 0, 5, 'unitÃ©s' FROM bar_products"
  );
  await rawPool.query(
    "INSERT IGNORE INTO vip_bar_cashiers (id, nom, statut) SELECT id, nom, 'FERMEE' FROM bar_cashiers"
  );
  return true;
}

// Vérification de la connexion au démarrage
async function checkConnection() {
  const conn = await pool.getConnection();
  try {
    await conn.query('SELECT 1');
    console.log('[db] Connexion MySQL établie sur', process.env.DB_NAME);
  } finally {
    conn.release();
  }
}

// Helper pour exécuter une transaction proprement
async function withTransaction(callback) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await callback(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { pool, checkConnection, withTransaction, ensureVipOperationalTables };
