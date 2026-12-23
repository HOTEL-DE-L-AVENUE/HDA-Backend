const { pool } = require('../config/db');

let schemaReady;

async function ensureActiveReportStateTable() {
  if (!schemaReady) {
    schemaReady = pool.query(`
      CREATE TABLE IF NOT EXISTS active_report_states (
        module VARCHAR(20) NOT NULL,
        personnel JSON NOT NULL,
        manual JSON NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (module)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `).catch((error) => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

function parseJson(value) {
  if (typeof value === 'object' && value !== null) return value;
  try {
    return JSON.parse(value || '{}');
  } catch {
    return {};
  }
}

async function getActiveReportState(module) {
  await ensureActiveReportStateTable();
  const [rows] = await pool.query(
    'SELECT personnel, manual FROM active_report_states WHERE module = ? LIMIT 1',
    [module]
  );
  if (!rows[0]) return null;
  return {
    personnel: parseJson(rows[0].personnel),
    manual: parseJson(rows[0].manual),
  };
}

async function saveActiveReportState(module, personnel, manual) {
  await ensureActiveReportStateTable();
  await pool.query(
    `INSERT INTO active_report_states (module, personnel, manual)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE personnel = VALUES(personnel), manual = VALUES(manual)`,
    [module, JSON.stringify(personnel), JSON.stringify(manual)]
  );
}

async function clearActiveReportState(module, connection = pool) {
  await ensureActiveReportStateTable();
  const [result] = await connection.query(
    'DELETE FROM active_report_states WHERE module = ?',
    [module]
  );
  return result.affectedRows;
}

module.exports = {
  ensureActiveReportStateTable,
  getActiveReportState,
  saveActiveReportState,
  clearActiveReportState,
};
