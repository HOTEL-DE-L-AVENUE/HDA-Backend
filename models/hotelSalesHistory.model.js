const { pool } = require('../config/db');
const ApiError = require('../utils/ApiError');

async function ensureHotelHiddenSales() {
  await pool.query(`CREATE TABLE IF NOT EXISTS hotel_hidden_sales (
    entity_type ENUM('RESERVATION', 'MINIBAR') NOT NULL,
    entity_id BIGINT UNSIGNED NOT NULL,
    deleted_by BIGINT UNSIGNED NULL,
    deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (entity_type, entity_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

async function hideHotelSale({ type, id, userId } = {}) {
  const entityType = String(type || '').toUpperCase();
  const entityId = Number(id);
  if (!['RESERVATION', 'MINIBAR'].includes(entityType) || !Number.isInteger(entityId) || entityId <= 0) {
    throw ApiError.badRequest('Vente Hôtel invalide.');
  }
  await ensureHotelHiddenSales();
  const table = entityType === 'RESERVATION' ? 'reservations' : 'minibar_consumptions';
  const [[exists]] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [entityId]);
  if (!exists) throw ApiError.notFound('Vente Hôtel introuvable.');
  await pool.query(
    `INSERT IGNORE INTO hotel_hidden_sales (entity_type, entity_id, deleted_by) VALUES (?, ?, ?)`,
    [entityType, entityId, userId || null]
  );
  return { type: entityType, id: entityId, hidden: true };
}

async function getHiddenHotelSales() {
  await ensureHotelHiddenSales();
  const [rows] = await pool.query('SELECT entity_type, entity_id FROM hotel_hidden_sales');
  return {
    reservationIds: rows.filter((row) => row.entity_type === 'RESERVATION').map((row) => Number(row.entity_id)),
    minibarIds: rows.filter((row) => row.entity_type === 'MINIBAR').map((row) => Number(row.entity_id)),
  };
}

module.exports = { ensureHotelHiddenSales, hideHotelSale, getHiddenHotelSales };
