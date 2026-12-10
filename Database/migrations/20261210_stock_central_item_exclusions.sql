-- Hide an article from the central depot without removing it from its service catalogue.
CREATE TABLE IF NOT EXISTS stock_central_item_exclusions (
  item_type ENUM('PRODUCT','BAR_PRODUCT','INGREDIENT') NOT NULL,
  item_id BIGINT UNSIGNED NOT NULL,
  depot_location_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (item_type, item_id, depot_location_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
