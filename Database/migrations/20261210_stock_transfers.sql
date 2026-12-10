-- Stock transfers between the main warehouse and service locations.
-- Location 6 is reserved for the main warehouse; existing locations are preserved.
INSERT IGNORE INTO stock_locations (id, nom) VALUES (6, 'Stock principal');

CREATE TABLE IF NOT EXISTS stock_transfers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_id BIGINT UNSIGNED NOT NULL,
  source_location_id BIGINT UNSIGNED NOT NULL,
  destination_location_id BIGINT UNSIGNED NOT NULL,
  quantite DECIMAL(15,3) NOT NULL,
  motif VARCHAR(255) NULL,
  commentaire VARCHAR(500) NULL,
  user_id BIGINT UNSIGNED NULL,
  sortie_movement_id BIGINT UNSIGNED NULL,
  entree_movement_id BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_stock_transfers_date (created_at),
  KEY idx_stock_transfers_product (product_id, created_at),
  KEY idx_stock_transfers_source (source_location_id, created_at),
  KEY idx_stock_transfers_destination (destination_location_id, created_at),
  CONSTRAINT fk_stock_transfers_product FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT fk_stock_transfers_source FOREIGN KEY (source_location_id) REFERENCES stock_locations (id),
  CONSTRAINT fk_stock_transfers_destination FOREIGN KEY (destination_location_id) REFERENCES stock_locations (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
