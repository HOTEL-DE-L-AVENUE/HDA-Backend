const test = require('node:test');
const assert = require('node:assert/strict');
const { errorHandler } = require('../middlewares/errorHandler');

test('database column errors are logged server-side but not returned to the browser', () => {
  const sqlMessage = "Unknown column 'p.created_at' in 'field list'";
  const logs = [];
  let responseStatus;
  let responseBody;
  const originalConsoleError = console.error;
  console.error = (...args) => logs.push(args);

  try {
    errorHandler(
      { code: 'ER_BAD_FIELD_ERROR', sqlMessage },
      { method: 'GET', originalUrl: '/api/restaurant/purchases' },
      {
        status(status) {
          responseStatus = status;
          return this;
        },
        json(body) {
          responseBody = body;
          return this;
        },
      },
      () => {}
    );
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(responseStatus, 500);
  assert.equal(responseBody.error.message, 'Erreur interne du serveur.');
  assert.equal(JSON.stringify(responseBody).includes(sqlMessage), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].message, sqlMessage);
});
