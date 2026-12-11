SET @hotel_equipment_price_exists = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'equipments'
    AND COLUMN_NAME = 'prix_achat'
);

SET @hotel_equipment_price_sql = IF(
  @hotel_equipment_price_exists = 0,
  'ALTER TABLE equipments ADD COLUMN prix_achat BIGINT NOT NULL DEFAULT 0 AFTER quantite',
  'SELECT 1'
);

PREPARE hotel_equipment_price_statement FROM @hotel_equipment_price_sql;
EXECUTE hotel_equipment_price_statement;
DEALLOCATE PREPARE hotel_equipment_price_statement;

UPDATE equipments e
JOIN products p ON p.id = e.product_id
SET e.prix_achat = COALESCE(p.prix_achat, 0)
WHERE e.prix_achat = 0;
