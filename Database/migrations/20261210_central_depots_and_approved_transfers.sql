  -- Central receiving depots and approval-based transfers to service stock.
  INSERT IGNORE INTO stock_locations (id, nom)
  VALUES (6, 'Dépôt central Bar'), (7, 'Dépôt central Cuisine');

  UPDATE stock_locations
    SET nom = 'Dépôt central Bar'
  WHERE id = 6 AND nom = 'Stock principal';

  CREATE TABLE IF NOT EXISTS bar_central_stock (
    product_id BIGINT UNSIGNED NOT NULL,
    quantite DECIMAL(15,3) NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (product_id),
    CONSTRAINT fk_bar_central_stock_product FOREIGN KEY (product_id)
      REFERENCES bar_products (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  CREATE TABLE IF NOT EXISTS stock_central_receipts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    item_type ENUM('PRODUCT','BAR_PRODUCT','INGREDIENT') NOT NULL,
    item_id BIGINT UNSIGNED NOT NULL,
    depot_location_id BIGINT UNSIGNED NOT NULL,
    quantite DECIMAL(15,3) NOT NULL,
    supplier_id BIGINT UNSIGNED NULL,
    reference_externe VARCHAR(120) NULL,
    commentaire VARCHAR(500) NULL,
    user_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_stock_central_receipts_item (item_type, item_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_central_item_links (
  product_id BIGINT UNSIGNED NOT NULL,
  destination_module ENUM('BAR','RESTAURANT') NOT NULL,
  destination_item_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id, destination_module),
  CONSTRAINT fk_stock_central_item_link_product FOREIGN KEY (product_id)
    REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  CREATE TABLE IF NOT EXISTS stock_transfer_requests (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    item_type ENUM('PRODUCT','BAR_PRODUCT','INGREDIENT') NOT NULL,
    item_id BIGINT UNSIGNED NOT NULL,
    source_location_id BIGINT UNSIGNED NOT NULL,
    destination_location_id BIGINT UNSIGNED NOT NULL,
    quantite DECIMAL(15,3) NOT NULL,
    motif VARCHAR(255) NULL,
    commentaire VARCHAR(500) NULL,
    statut ENUM('EN_ATTENTE','APPROUVE','REFUSE') NOT NULL DEFAULT 'EN_ATTENTE',
    requested_by BIGINT UNSIGNED NULL,
    reviewed_by BIGINT UNSIGNED NULL,
    reviewed_at DATETIME NULL,
    review_comment VARCHAR(500) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_stock_transfer_requests_status_date (statut, created_at),
    KEY idx_stock_transfer_requests_item (item_type, item_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
