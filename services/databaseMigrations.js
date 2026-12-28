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

async function ensureCuisineRoleSchema(database = pool) {
  const [columns] = await database.query("SHOW COLUMNS FROM users LIKE 'role'");
  const roleColumn = columns[0];
  if (!roleColumn) throw new Error('La colonne users.role est introuvable.');

  const existingEnumRoles = String(roleColumn.Type || '').match(/'([^']*)'/g) || [];
  const [storedRoles] = await database.query('SELECT DISTINCT role FROM users WHERE role IS NOT NULL');
  const supportedRoles = [
    'admin', 'manager', 'receptioniste', 'caisse', 'caissier', 'water',
    'barman', 'housekeeping', 'croupier', 'hotesse', 'serveur', 'stock_manager', 'cuisine',
  ];
  const roles = [...new Set([
    ...existingEnumRoles.map((value) => value.slice(1, -1)),
    ...storedRoles.map((row) => String(row.role)),
    ...supportedRoles,
  ])];
  const enumValues = roles.map((role) => `'${role.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`).join(', ');
  if (!String(roleColumn.Type || '').toLowerCase().includes("'cuisine'")) {
    await database.query(`ALTER TABLE users MODIFY COLUMN role ENUM(${enumValues}) NOT NULL DEFAULT 'admin'`);
  }
}

// Add only reviewed, additive migrations here. Historical SQL scripts are not
// replayed automatically because some contain data rewrites or destructive SQL.
const migrations = [
  {
    id: '20261218_add_cuisine_user_role',
    up: () => ensureCuisineRoleSchema(),
  },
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
    id: '20261217_bar_fridge_stock_location',
    up: async () => {
      await pool.query("INSERT IGNORE INTO stock_locations (id, nom) VALUES (10, 'Frigo Bar')");
      await pool.query("UPDATE stock_locations SET nom = 'Frigo Bar' WHERE id = 10");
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
  {
    id: '20261222_restaurant_product_archive_support',
    up: async () => {
      const [columns] = await pool.query("SHOW COLUMNS FROM products LIKE 'archived_at'");
      if (!columns.length) {
        await pool.query('ALTER TABLE products ADD COLUMN archived_at DATETIME NULL DEFAULT NULL');
      }
    },
  },
  {
    id: '20261217_bar_product_archive_support',
    up: async () => {
      const [columns] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
      if (!columns.length) {
        await pool.query('ALTER TABLE bar_products ADD COLUMN archived_at DATETIME NULL DEFAULT NULL');
      }
    },
  },
  {
    id: '20261217_restore_bar_menu_products',
    up: async () => {
      await pool.query("UPDATE bar_products SET archived_at = NULL WHERE type_produit = 'PRODUIT_FINI'");
    },
  },
  {
    id: '20261217_bar_rooftop_fridge_location',
    up: async () => {
      await pool.query("INSERT INTO stock_locations (id, nom) VALUES (11, 'Frigo Rooftop') ON DUPLICATE KEY UPDATE nom = VALUES(nom)");
    },
  },
  {
    id: '20261217_bar_fridge_sales_inventory',
    up: async () => {
      const [tables] = await pool.query("SHOW TABLES LIKE 'bar_order_items'");
      if (!tables.length) return;
      const [columns] = await pool.query("SHOW COLUMNS FROM bar_order_items LIKE 'fridge_stock_location_id'");
      if (!columns.length) {
        await pool.query('ALTER TABLE bar_order_items ADD COLUMN fridge_stock_location_id BIGINT UNSIGNED NULL AFTER source_product_id');
      }
      const [productColumns] = await pool.query("SHOW COLUMNS FROM bar_order_items LIKE 'fridge_stock_product_id'");
      if (!productColumns.length) {
        await pool.query('ALTER TABLE bar_order_items ADD COLUMN fridge_stock_product_id BIGINT UNSIGNED NULL AFTER fridge_stock_location_id');
      }
    },
  },
  {
    id: '20261217_quintana_fridge_location',
    up: async () => {
      await pool.query("INSERT INTO stock_locations (id, nom) VALUES (12, 'Frigo Quintana') ON DUPLICATE KEY UPDATE nom = VALUES(nom)");
    },
  },
  {
    id: '20261217_merge_quintana_fridge_into_rooftop',
    up: async () => {
      const conn = await pool.getConnection();
      const tableExists = async (table) => {
        const [[row]] = await conn.query(
          'SELECT COUNT(*) AS total FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
          [table]
        );
        return Number(row.total) > 0;
      };
      try {
        await conn.beginTransaction();
        // Merge balances first, preserving the existing Rooftop stock row IDs.
        await conn.query(`
          UPDATE stocks rooftop
          JOIN stocks quintana ON quintana.product_id = rooftop.product_id AND quintana.location_id = 12
          SET rooftop.quantite = COALESCE(rooftop.quantite, 0) + COALESCE(quintana.quantite, 0),
              rooftop.seuil_minimum = COALESCE(rooftop.seuil_minimum, 0) + COALESCE(quintana.seuil_minimum, 0),
              rooftop.seuil_maximum = CASE
                WHEN rooftop.seuil_maximum IS NULL AND quintana.seuil_maximum IS NULL THEN NULL
                ELSE COALESCE(rooftop.seuil_maximum, 0) + COALESCE(quintana.seuil_maximum, 0)
              END,
              rooftop.stock_initial = CASE
                WHEN rooftop.stock_initial IS NULL AND quintana.stock_initial IS NULL THEN NULL
                ELSE COALESCE(rooftop.stock_initial, 0) + COALESCE(quintana.stock_initial, 0)
              END,
              rooftop.stock_initial_date = CASE
                WHEN rooftop.stock_initial_date IS NULL THEN quintana.stock_initial_date
                WHEN quintana.stock_initial_date IS NULL THEN rooftop.stock_initial_date
                ELSE LEAST(rooftop.stock_initial_date, quintana.stock_initial_date)
              END
          WHERE rooftop.location_id = 11
        `);
        await conn.query(`
          DELETE quintana FROM stocks quintana
          JOIN stocks rooftop ON rooftop.product_id = quintana.product_id AND rooftop.location_id = 11
          WHERE quintana.location_id = 12
        `);
        await conn.query('UPDATE stocks SET location_id = 11 WHERE location_id = 12');

        if (await tableExists('stock_movements')) {
          await conn.query('UPDATE stock_movements SET location_id = 11 WHERE location_id = 12');
        }
        if (await tableExists('stock_inventories')) {
          await conn.query('UPDATE stock_inventories SET location_id = 11 WHERE location_id = 12');
        }
        if (await tableExists('stock_transfers')) {
          await conn.query('UPDATE stock_transfers SET source_location_id = 11 WHERE source_location_id = 12');
          await conn.query('UPDATE stock_transfers SET destination_location_id = 11 WHERE destination_location_id = 12');
        }
        if (await tableExists('stock_transfer_requests')) {
          await conn.query(`
            UPDATE stock_transfer_requests
               SET statut = 'REFUSE', reviewed_at = NOW(),
                   review_comment = CONCAT(COALESCE(review_comment, ''), ' Emplacement Quintana fusionné avec Rooftop; transfert annulé.')
             WHERE statut = 'EN_ATTENTE'
               AND ((source_location_id = 12 AND destination_location_id = 11)
                 OR (source_location_id = 11 AND destination_location_id = 12))
          `);
          await conn.query('UPDATE stock_transfer_requests SET source_location_id = 11 WHERE source_location_id = 12');
          await conn.query('UPDATE stock_transfer_requests SET destination_location_id = 11 WHERE destination_location_id = 12');
        }
        if (await tableExists('restaurant_ingredient_stocks')) {
          await conn.query(`
            UPDATE restaurant_ingredient_stocks rooftop
            JOIN restaurant_ingredient_stocks quintana
              ON quintana.ingredient_id = rooftop.ingredient_id AND quintana.location_id = 12
            SET rooftop.quantite = rooftop.quantite + quintana.quantite,
                rooftop.seuil_minimum = COALESCE(rooftop.seuil_minimum, 0) + COALESCE(quintana.seuil_minimum, 0),
                rooftop.seuil_maximum = CASE
                  WHEN rooftop.seuil_maximum IS NULL AND quintana.seuil_maximum IS NULL THEN NULL
                  ELSE COALESCE(rooftop.seuil_maximum, 0) + COALESCE(quintana.seuil_maximum, 0)
                END,
                rooftop.stock_initial = CASE
                  WHEN rooftop.stock_initial IS NULL AND quintana.stock_initial IS NULL THEN NULL
                  ELSE COALESCE(rooftop.stock_initial, 0) + COALESCE(quintana.stock_initial, 0)
                END,
                rooftop.stock_initial_date = CASE
                  WHEN rooftop.stock_initial_date IS NULL THEN quintana.stock_initial_date
                  WHEN quintana.stock_initial_date IS NULL THEN rooftop.stock_initial_date
                  ELSE LEAST(rooftop.stock_initial_date, quintana.stock_initial_date)
                END
            WHERE rooftop.location_id = 11
          `);
          await conn.query(`
            DELETE quintana FROM restaurant_ingredient_stocks quintana
            JOIN restaurant_ingredient_stocks rooftop
              ON rooftop.ingredient_id = quintana.ingredient_id AND rooftop.location_id = 11
            WHERE quintana.location_id = 12
          `);
          await conn.query('UPDATE restaurant_ingredient_stocks SET location_id = 11 WHERE location_id = 12');
        }
        if (await tableExists('restaurant_ingredient_stock_movements')) {
          await conn.query('UPDATE restaurant_ingredient_stock_movements SET location_id = 11 WHERE location_id = 12');
        }
        if (await tableExists('bar_order_items')) {
          await conn.query('UPDATE bar_order_items SET fridge_stock_location_id = 11 WHERE fridge_stock_location_id = 12');
        }
        if (await tableExists('stock_central_item_exclusions')) {
          await conn.query(`
            INSERT IGNORE INTO stock_central_item_exclusions (item_type, item_id, depot_location_id)
            SELECT item_type, item_id, 11 FROM stock_central_item_exclusions WHERE depot_location_id = 12
          `);
          await conn.query('DELETE FROM stock_central_item_exclusions WHERE depot_location_id = 12');
        }
        if (await tableExists('stock_central_receipts')) {
          await conn.query('UPDATE stock_central_receipts SET depot_location_id = 11 WHERE depot_location_id = 12');
        }
        await conn.query("UPDATE stock_locations SET nom = 'Frigo Rooftop' WHERE id = 11");
        await conn.query('DELETE FROM stock_locations WHERE id = 12');
        await conn.commit();
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally {
        conn.release();
      }
    },
  },
  {
    id: '20261218_production_stock_location',
    up: async () => {
      await pool.query("INSERT INTO stock_locations (id, nom) VALUES (12, 'Dépôt Production') ON DUPLICATE KEY UPDATE nom = VALUES(nom)");
      await pool.query(`
        INSERT INTO stocks (product_id, location_id, quantite, seuil_minimum, seuil_maximum, stock_initial, stock_initial_date)
        SELECT s.product_id, 12, s.quantite, s.seuil_minimum, s.seuil_maximum, s.stock_initial, s.stock_initial_date
          FROM stocks s
          JOIN products p ON p.id = s.product_id
          JOIN categories c ON c.id = p.category_id
         WHERE s.location_id = 2 AND LOWER(TRIM(c.nom)) = 'production'
        ON DUPLICATE KEY UPDATE
          quantite = COALESCE(stocks.quantite, 0) + COALESCE(VALUES(quantite), 0),
          seuil_minimum = COALESCE(stocks.seuil_minimum, 0) + COALESCE(VALUES(seuil_minimum), 0),
          seuil_maximum = CASE WHEN stocks.seuil_maximum IS NULL AND VALUES(seuil_maximum) IS NULL THEN NULL
                               ELSE COALESCE(stocks.seuil_maximum, 0) + COALESCE(VALUES(seuil_maximum), 0) END,
          stock_initial = CASE WHEN stocks.stock_initial IS NULL AND VALUES(stock_initial) IS NULL THEN NULL
                               ELSE COALESCE(stocks.stock_initial, 0) + COALESCE(VALUES(stock_initial), 0) END,
          stock_initial_date = CASE WHEN stocks.stock_initial_date IS NULL THEN VALUES(stock_initial_date)
                                    WHEN VALUES(stock_initial_date) IS NULL THEN stocks.stock_initial_date
                                    ELSE LEAST(stocks.stock_initial_date, VALUES(stock_initial_date)) END
      `);
      await pool.query(`
        DELETE s FROM stocks s
        JOIN products p ON p.id = s.product_id
        JOIN categories c ON c.id = p.category_id
        WHERE s.location_id = 2 AND LOWER(TRIM(c.nom)) = 'production'
      `);
      await pool.query(`
        UPDATE stock_movements sm
        JOIN products p ON p.id = sm.product_id
        JOIN categories c ON c.id = p.category_id
           SET sm.location_id = 12
         WHERE sm.location_id = 2 AND LOWER(TRIM(c.nom)) = 'production'
      `);
    },
  },
  {
    id: '20261218_rename_quintana_sky_location',
    up: async () => {
      await pool.query("UPDATE stock_locations SET nom = 'Alcool & Rooftop' WHERE id = 2");
    },
  },
  {
    id: '20261226_stock_article_supplier',
    up: async () => {
      const [columns] = await pool.query("SHOW COLUMNS FROM products LIKE 'supplier_id'");
      if (!columns.length) {
        await pool.query('ALTER TABLE products ADD COLUMN supplier_id BIGINT UNSIGNED NULL');
      }
      const [indexes] = await pool.query("SHOW INDEX FROM products WHERE Key_name = 'idx_products_supplier_id'");
      if (!indexes.length) {
        await pool.query('CREATE INDEX idx_products_supplier_id ON products (supplier_id)');
      }
    },
  },
  {
    id: '20261226_central_stock_item_supplier',
    up: async () => {
      for (const table of ['bar_products', 'restaurant_ingredients']) {
        const [tables] = await pool.query(`SHOW TABLES LIKE '${table}'`);
        if (!tables.length) continue;
        const [columns] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE 'supplier_id'`);
        if (!columns.length) {
          await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN supplier_id BIGINT UNSIGNED NULL`);
        }
        const indexName = `idx_${table}_supplier_id`;
        const [indexes] = await pool.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = '${indexName}'`);
        if (!indexes.length) {
          await pool.query(`CREATE INDEX \`${indexName}\` ON \`${table}\` (supplier_id)`);
        }
      }
    },
  },
  {
    id: '20261228_vip_stock_depot',
    up: async () => {
      await pool.query(
        "INSERT INTO stock_locations (id, nom) VALUES (13, 'VIP') ON DUPLICATE KEY UPDATE nom = VALUES(nom)"
      );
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

module.exports = {
  runDatabaseMigrations,
  ensurePurchaseCreatedAtSchema,
  normalizeHistoricalBarLabels,
  ensureCuisineRoleSchema,
};
