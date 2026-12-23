const assert = require('node:assert/strict');
const test = require('node:test');
const { pool } = require('../config/db');

const originalQuery = pool.query;

test('active report fields persist until the cashier closes the report batch', async () => {
  const states = new Map();
  const statements = [];
  pool.query = async (sql, params = []) => {
    statements.push(sql);
    if (sql.includes('CREATE TABLE IF NOT EXISTS active_report_states')) return [[]];
    if (sql.startsWith('SELECT personnel, manual')) return [[states.get(params[0])].filter(Boolean)];
    if (sql.startsWith('INSERT INTO active_report_states')) {
      states.set(params[0], { personnel: params[1], manual: params[2] });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('DELETE FROM active_report_states')) {
      states.delete(params[0]);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const modelPath = require.resolve('../models/activeReportState.model');
  delete require.cache[modelPath];
  const reportState = require(modelPath);

  try {
    assert.equal(await reportState.getActiveReportState('BAR'), null);
    await reportState.saveActiveReportState('BAR', { gerante: 'Mme A' }, { depense: '1000' });
    await reportState.saveActiveReportState('RESTAURANT', { gerante: 'Mme B' }, { depense: '2000' });
    assert.deepEqual(await reportState.getActiveReportState('BAR'), {
      personnel: { gerante: 'Mme A' },
      manual: { depense: '1000' },
    });

    await reportState.clearActiveReportState('BAR');
    assert.equal(await reportState.getActiveReportState('BAR'), null);
    assert.deepEqual(await reportState.getActiveReportState('RESTAURANT'), {
      personnel: { gerante: 'Mme B' },
      manual: { depense: '2000' },
    });
    assert.ok(statements.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS active_report_states')));
  } finally {
    pool.query = originalQuery;
    delete require.cache[modelPath];
  }
});
