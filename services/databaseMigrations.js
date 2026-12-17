const { pool } = require('../config/db');
const stockModel = require('../models/stockModel');

async function ensurePurchaseCreatedAtSchema(database = pool) {
  const [columns] = await database.query('SHOW COLUMNS FROM purchases');
  if (columns.some((column) => column.Field === 'created_at')) return;

  await database.query('ALTER TABLE purchases ADD COLUMN created_at DATETIME NULL DEFAULT NULL AFTER statut');
  await database.query(`
    UPDATE purchases p
    JOIN (
      SELECT reference_id, MIN(created_at) AS created_at
        FROM stock_movements
       WHERE source_module = 'ACHAT' AND reference_id IS NOT NULL
       GROUP BY reference_id
    ) movements ON movements.reference_id = p.id
       SET p.created_at = movements.created_at
     WHERE p.created_at IS NULL
  `);
  await database.query('ALTER TABLE purchases MODIFY COLUMN created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP');
}

async function normalizeHistoricalBarLabels(database = pool) {
  const [financialTables] = await database.query("SHOW TABLES LIKE 'financial_transactions'");
  if (financialTables.length) {
    const malformedDescription = 'Sortie de stock â€” commande bar #';
    const correctedDescription = 'Sortie de stock — commande bar #';
    await database.query(
      'UPDATE financial_transactions SET description = REPLACE(description, ?, ?) WHERE description LIKE ?',
      [malformedDescription, correctedDescription, `${malformedDescription}%`]
    );
  }

  const [barTables] = await database.query("SHOW TABLES LIKE 'bar_products'");
  if (barTables.length) {
    await database.query(
      'UPDATE bar_products SET nom = ? WHERE BINARY TRIM(nom) = BINARY ?',
      ['Gin Harpoon', 'Gin HarpooN']
    );
  }
}

// Add only reviewed, additive migrations here. Historical SQL scripts are not
// replayed automatically because some contain data rewrites or destructive SQL.
const migrations = [
  {
    id: '20261216_bar_restaurant_action_timestamps',
    up: async () => {
      const addColumns = async (table, definitions) => {
        const [columns] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const existing = new Set(columns.map((column) => column.Field));
        for (const [name, definition] of definitions) {
          if (!existing.has(name)) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        }
      };
      await addColumns('orders', [
        ['started_at', 'DATETIME NULL'], ['started_by', 'BIGINT UNSIGNED NULL'],
        ['paid_at', 'DATETIME NULL'], ['paid_by', 'BIGINT UNSIGNED NULL'],
      ]);
      await addColumns('order_items', [
        ['ready_at', 'DATETIME NULL'], ['ready_by', 'BIGINT UNSIGNED NULL'],
        ['served_at', 'DATETIME NULL'], ['served_by', 'BIGINT UNSIGNED NULL'],
      ]);
      const [barOrderTables] = await pool.query("SHOW TABLES LIKE 'bar_orders'");
      if (barOrderTables.length) {
        await addColumns('bar_orders', [
          ['started_at', 'DATETIME NULL'], ['started_by', 'BIGINT UNSIGNED NULL'],
          ['paid_at', 'DATETIME NULL'], ['paid_by', 'BIGINT UNSIGNED NULL'],
        ]);
      }
      const [barItemTables] = await pool.query("SHOW TABLES LIKE 'bar_order_items'");
      if (barItemTables.length) {
        await addColumns('bar_order_items', [
          ['ready_at', 'DATETIME NULL'], ['ready_by', 'BIGINT UNSIGNED NULL'],
          ['served_at', 'DATETIME NULL'], ['served_by', 'BIGINT UNSIGNED NULL'],
        ]);
      }
    },
  },
  {
    id: '20261213_restaurant_kitchen_default_for_food',
    up: async () => {
      const [productColumns] = await pool.query('SHOW COLUMNS FROM products');
      if (!productColumns.some((column) => column.Field === 'envoyer_en_cuisine')) {
        await pool.query('ALTER TABLE products ADD COLUMN envoyer_en_cuisine TINYINT(1) NOT NULL DEFAULT 0');
      }
      await pool.query(`
        UPDATE products p
        LEFT JOIN categories c ON c.id = p.category_id
           SET p.envoyer_en_cuisine = 1
         WHERE p.source_module = 'RESTAURANT'
           AND p.type_produit = 'PRODUIT_FINI'
           AND LOWER(COALESCE(c.nom, '')) NOT LIKE '%boisson%'
      `);
      await pool.query(`
        UPDATE products p
        JOIN categories c ON c.id = p.category_id
           SET p.envoyer_en_cuisine = 0
         WHERE p.source_module = 'RESTAURANT'
           AND p.type_produit = 'PRODUIT_FINI'
           AND LOWER(c.nom) LIKE '%boisson%'
      `);
    },
  },
  {
    id: '20261210_stock_transfers',
    up: async () => {
      await pool.query("INSERT IGNORE INTO stock_locations (id, nom) VALUES (6, 'Stock principal')");
      await pool.query(`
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
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    id: '20261210_central_depots_and_approved_transfers',
    up: async () => {
      await pool.query("INSERT IGNORE INTO stock_locations (id, nom) VALUES (6, 'Dépôt central Bar'), (7, 'Dépôt central Cuisine')");
      await pool.query("UPDATE stock_locations SET nom = 'Dépôt central Bar' WHERE id = 6 AND nom = 'Stock principal'");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS bar_central_stock (
          product_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
          quantite DECIMAL(15,3) NOT NULL DEFAULT 0,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT fk_bar_central_stock_product FOREIGN KEY (product_id) REFERENCES bar_products (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await pool.query(`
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
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS stock_central_item_links (
          product_id BIGINT UNSIGNED NOT NULL,
          destination_module ENUM('BAR','RESTAURANT') NOT NULL,
          destination_item_id BIGINT UNSIGNED NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (product_id, destination_module),
          CONSTRAINT fk_stock_central_item_link_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await pool.query(`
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
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    id: '20261210_stock_central_item_links',
    up: async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS stock_central_item_links (
          product_id BIGINT UNSIGNED NOT NULL,
          destination_module ENUM('BAR','RESTAURANT') NOT NULL,
          destination_item_id BIGINT UNSIGNED NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (product_id, destination_module),
          CONSTRAINT fk_stock_central_item_link_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    id: '20261210_stock_central_item_exclusions',
    up: async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS stock_central_item_exclusions (
          item_type ENUM('PRODUCT','BAR_PRODUCT','INGREDIENT') NOT NULL,
          item_id BIGINT UNSIGNED NOT NULL,
          depot_location_id BIGINT UNSIGNED NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (item_type, item_id, depot_location_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    id: '20261123_stock_movement_schema_compat',
    up: async () => {
      await stockModel.ensureStockMovementsSchema();
      await stockModel.ensureBarStockMovementsSchema();
    },
  },
  {
    id: '20261126_order_creator_tracking',
    up: async () => {
      const [restaurantColumns] = await pool.query('SHOW COLUMNS FROM orders');
      if (!restaurantColumns.some((column) => column.Field === 'created_by')) {
        await pool.query('ALTER TABLE orders ADD COLUMN created_by BIGINT UNSIGNED NULL AFTER montant_total');
        await pool.query('ALTER TABLE orders ADD KEY idx_orders_created_by (created_by)');
      }
      if (!restaurantColumns.some((column) => column.Field === 'moyen_paiement_prevu')) {
        await pool.query('ALTER TABLE orders ADD COLUMN moyen_paiement_prevu VARCHAR(30) NULL AFTER montant_total');
      }

      const [barTables] = await pool.query("SHOW TABLES LIKE 'bar_orders'");
      if (barTables.length) {
        const [barColumns] = await pool.query('SHOW COLUMNS FROM bar_orders');
        if (!barColumns.some((column) => column.Field === 'created_by')) {
          await pool.query('ALTER TABLE bar_orders ADD COLUMN created_by BIGINT UNSIGNED NULL AFTER montant_total');
          await pool.query('ALTER TABLE bar_orders ADD KEY idx_bar_orders_created_by (created_by)');
        }
      }
    },
  },
  {
    id: '20261210_restaurant_purchase_created_at',
    up: () => ensurePurchaseCreatedAtSchema(),
  },
  {
    id: '20261210_normalize_bar_history_labels',
    up: () => normalizeHistoricalBarLabels(),
  },
  {
    id: '20261216_restore_hidden_bar_inventory',
    up: async () => {
      // Restore inventory visibility only. Transaction history exclusions are
      // intentionally left unchanged.
      const [productHistoryTables] = await pool.query("SHOW TABLES LIKE 'bar_product_history_exclusions'");
      if (productHistoryTables.length) await pool.query('DELETE FROM bar_product_history_exclusions');
    },
  },
  {
    id: '20261216_restore_hidden_bar_cash_history',
    up: async () => {
      // Restore archived Bar sales in cashier transactions and history. Keep
      // room-charge exclusions, which are managed independently.
      const [historyTables] = await pool.query("SHOW TABLES LIKE 'bar_history_exclusions'");
      if (historyTables.length) {
        await pool.query("DELETE FROM bar_history_exclusions WHERE entry_type = 'cash_order'");
      }
    },
  },
  {
    id: '20261217_decouple_bar_inventory_from_cash_history',
    up: async () => {
      const [historyTables] = await pool.query("SHOW TABLES LIKE 'bar_history_exclusions'");
      if (historyTables.length) {
        await pool.query("DELETE FROM bar_history_exclusions WHERE entry_type = 'cash_order'");
      }
    },
  },
  {
    id: '20261217_stock_kitchen_service_locations',
    up: async () => {
      await pool.query("UPDATE stock_locations SET nom = 'Quintana SKY' WHERE id = 2");
      await pool.query(`
        INSERT INTO stock_locations (id, nom) VALUES
          (8, 'Cuisine RDC'),
          (9, 'Cuisine rooftop')
        ON DUPLICATE KEY UPDATE nom = VALUES(nom)
      `);
    },
  },
];

async function runDatabaseMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id VARCHAR(190) NOT NULL PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const [[lock]] = await pool.query("SELECT GET_LOCK('hda:database-migrations', 30) AS acquired");
  if (Number(lock?.acquired) !== 1) throw new Error('Impossible d’obtenir le verrou des migrations de base de données.');

  try {
    for (const migration of migrations) {
      const [[applied]] = await pool.query('SELECT id FROM schema_migrations WHERE id = ? LIMIT 1', [migration.id]);
      if (applied) continue;

      console.log(`[migrations] Application de ${migration.id}`);
      await migration.up();
      await pool.query('INSERT INTO schema_migrations (id) VALUES (?)', [migration.id]);
      console.log(`[migrations] ${migration.id} appliquée`);
    }
  } finally {
    await pool.query("SELECT RELEASE_LOCK('hda:database-migrations')");
  }
}

module.exports = { runDatabaseMigrations, ensurePurchaseCreatedAtSchema, normalizeHistoricalBarLabels };
