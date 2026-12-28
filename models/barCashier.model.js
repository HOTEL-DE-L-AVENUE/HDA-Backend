const { createCrudModel } = require('./crudFactory');
const { getFinanceModule } = require('../utils/businessModuleContext');
const { ensureActiveReportStateTable, clearActiveReportState } = require('./activeReportState.model');

const BarCashiers = createCrudModel({
  table: 'bar_cashiers',
  pk: 'id',
  fields: ['nom', 'statut'],
  sortable: ['id', 'nom', 'statut'],
});

async function openCashierSession({ cashier_id, user_id, fond_initial }) {
  const { pool, withTransaction } = require('../config/db');
  return withTransaction(async (conn) => {
    const [result] = await conn.query(
      'INSERT INTO bar_sessions (cashier_id, user_id, ouverture_at, fond_initial) VALUES (?, ?, NOW(), ?)',
      [cashier_id, user_id, fond_initial]
    );
    await conn.query('UPDATE bar_cashiers SET statut = ? WHERE id = ?', ['OUVERTE', cashier_id]);
    return result.insertId;
  });
}

async function closeCashierSession(sessionId, fondFinal) {
  const { pool, withTransaction } = require('../config/db');
  await ensureActiveReportStateTable();
  const [financialColumns] = await pool.query('SHOW COLUMNS FROM financial_transactions');
  const columns = new Set(financialColumns.map((column) => column.Field));
  if (!columns.has('cloturee')) {
    await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloturee TINYINT(1) NOT NULL DEFAULT 0 AFTER statut_sync');
  }
  if (!columns.has('cloture_at')) {
    await pool.query('ALTER TABLE financial_transactions ADD COLUMN cloture_at DATETIME NULL AFTER cloturee');
  }
  return withTransaction(async (conn) => {
    const financeModule = getFinanceModule();
    const [[session]] = await conn.query(
      'SELECT id, cashier_id FROM bar_sessions WHERE id = ? AND fermeture_at IS NULL FOR UPDATE',
      [sessionId]
    );
    if (!session) return false;

    // Archive every paid Bar order and close all of its active ledger rows
    // with the cashier session. The inventory and history retain these orders,
    // while the open Transactions Bar list no longer returns them.
    await conn.query(
      `UPDATE bar_orders
          SET statut = 'CLOTUREE', cloture_at = NOW()
        WHERE UPPER(COALESCE(statut, '')) IN ('ENCAISSEE', 'PAYEE')`
    );
    await conn.query(
      `UPDATE financial_transactions
          SET cloturee = 1, cloture_at = NOW()
        WHERE UPPER(COALESCE(module, '')) = ?
          AND (cloturee = 0 OR cloturee IS NULL)`,
      [financeModule]
    );

    const [result] = await conn.query(
      `UPDATE bar_sessions SET fermeture_at = NOW(), fond_final = ?, ecart = ? - fond_initial WHERE id = ? AND fermeture_at IS NULL`,
      [fondFinal, fondFinal, sessionId]
    );
    if (result.affectedRows > 0) {
      await conn.query('UPDATE bar_cashiers SET statut = ? WHERE id = ?', ['FERMEE', session.cashier_id]);
      await clearActiveReportState(financeModule, conn);
    }
    return result.affectedRows > 0;
  });
}

async function getCurrentSession(cashierId) {
  const { pool } = require('../config/db');
  const [rows] = await pool.query(
    'SELECT * FROM bar_sessions WHERE cashier_id = ? AND fermeture_at IS NULL ORDER BY ouverture_at DESC LIMIT 1',
    [cashierId]
  );
  return rows[0] || null;
}

module.exports = { BarCashiers, openCashierSession, closeCashierSession, getCurrentSession };
