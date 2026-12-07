const test = require('node:test');
const assert = require('node:assert/strict');
const { getMissingStandardBarTableNumbers } = require('../models/barTables.model');

test('ne recrée pas une table Bar existante sous un alias avec un ID non séquentiel', () => {
  const missing = getMissingStandardBarTableNumbers([
    { id: 21, numero: 'TB1' },
    { id: 37, numero: 'T3' },
  ]);
  assert.deepEqual(missing, [2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
});
