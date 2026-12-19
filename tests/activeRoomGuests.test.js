const test = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../config/db');
const { activeRoomGuestsHandler } = require('../controllers/hebergementController');

test('renvoie les clients et chambres des séjours actifs sans filtrer par utilisateur', async () => {
  const rows = [{
    reservation_id: 18,
    client_id: 6,
    room_id: 2,
    room_numero: '101',
    client_nom: 'Rabe',
    client_prenom: 'Aina',
    guest_nom: 'Rakoto',
    guest_prenom: 'Miora',
  }];
  const originalQuery = pool.query;
  let queryText = '';
  pool.query = async (sql) => {
    queryText = sql;
    return [rows];
  };
  const response = {
    status(status) { this.statusCode = status; return this; },
    json(body) { this.body = body; return body; },
  };

  try {
    await activeRoomGuestsHandler({ user: { role: 'hotesse', id_admin: 42 } }, response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.data, rows);
    assert.match(queryText, /'EN_COURS', 'CHECKED_IN'/);
    assert.match(queryText, /reservation_guests/);
    assert.doesNotMatch(queryText, /created_by|modified_by/);
  } finally {
    pool.query = originalQuery;
  }
});
