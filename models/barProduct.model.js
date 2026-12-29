const { createCrudModel } = require('./crudFactory');
const { withTransaction } = require('../config/db');
const stockModel = require('./stockModel');
const ApiError = require('../utils/ApiError');

const FORMAT_REGEX = /(\d+(?:[.,]\d+)?)\s*(cl|ml|l)\b|\b(pm|gm)\b/g;

function getNameParts(value) {
  const normalized = String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(\d)[.,](\d)/g, '$1§$2')
    .replace(/[&'’`´.\-_/()[\]]/g, ' ')
    .replace(/§/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  const formats = new Set();
  const base = normalized.replace(FORMAT_REGEX, (_match, qty, unit, size) => {
    formats.add(size || `${String(qty).replace(',', '.')}${unit}`);
    return ' ';
  }).replace(/\s+/g, '');
  return { base, formats };
}

function isSimilarBarProductName(firstName, secondName) {
  const first = getNameParts(firstName);
  const second = getNameParts(secondName);
  if (!first.base || first.base !== second.base) return false;
  if (first.formats.size === 0 || second.formats.size === 0) return true;
  return [...first.formats].some((format) => second.formats.has(format));
}

async function rejectSimilarProductName(conn, name, excludedId = null) {
  const [archiveColumn] = await conn.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
  const [products] = await conn.query(
    `SELECT id, nom FROM bar_products${archiveColumn.length ? ' WHERE archived_at IS NULL' : ''}`
  );
  const duplicate = products.find((product) => (
    Number(product.id) !== Number(excludedId) && isSimilarBarProductName(product.nom, name)
  ));
  if (duplicate) {
    throw ApiError.conflict(`Un article similaire (« ${duplicate.nom} ») est déjà enregistré.`);
  }
}

let consumptionUnitSchemaReady;
let serviceMenuSyncPromise;

async function ensureConsumptionUnitColumn() {
  if (!consumptionUnitSchemaReady) {
    consumptionUnitSchemaReady = (async () => {
      const pool = require('../config/db').pool;
      const [columns] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'unite_consommation'");
      if (!columns.length) await pool.query('ALTER TABLE bar_products ADD COLUMN unite_consommation VARCHAR(50) NULL AFTER categorie');
    })().catch((error) => {
      consumptionUnitSchemaReady = undefined;
      throw error;
    });
  }
  return consumptionUnitSchemaReady;
}

const barProducts = createCrudModel({
  table: 'bar_products',
  pk: 'id',
  fields: ['nom', 'ingredients', 'prix', 'categorie', 'alcool', 'type_produit', 'source_module'],
  sortable: ['id', 'nom', 'categorie'],
});

// La carte Bar peut reprendre les articles des stocks Alcool & Rooftop (2),
// Bar (3) et Frigo Bar (10). Le dépôt principal Bar (6) reste exclu.
async function ensureServiceProductsInBarMenu() {
  if (!serviceMenuSyncPromise) {
    serviceMenuSyncPromise = withTransaction(async (conn) => {
      const [archiveColumns] = await conn.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
      const hasArchiveColumn = archiveColumns.length > 0;
      const [barVisibilityColumns] = await conn.query("SHOW COLUMNS FROM products LIKE 'afficher_dans_bar'");
      const hasBarVisibilityColumn = barVisibilityColumns.length > 0;
      const [serviceProducts] = await conn.query(`
        SELECT p.id, p.nom, p.unite, p.prix_vente, p.source_module, c.nom AS categorie
          FROM products p
          JOIN stocks s ON s.product_id = p.id AND s.location_id IN (2, 3, 10)
          LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.actif = 1
         ORDER BY p.id
      `);

      for (const product of serviceProducts) {
        const unit = String(product.unite || 'unités').trim() || 'unités';
        const [[existing]] = await conn.query(`
          SELECT bp.id${hasArchiveColumn ? ', bp.archived_at' : ''}
            FROM bar_products bp
            LEFT JOIN bar_stock bs ON bs.product_id = bp.id
           WHERE LOWER(TRIM(bp.nom)) = LOWER(TRIM(?))
             AND COALESCE(NULLIF(TRIM(bs.unite), ''), 'unités') = ?
            ORDER BY ${hasArchiveColumn ? '(bp.archived_at IS NULL) DESC, ' : ''}bp.id
           LIMIT 1 FOR UPDATE
        `, [product.nom, unit]);

        if (existing) {
          if (hasArchiveColumn && existing.archived_at && hasBarVisibilityColumn
              && product.source_module === 'RESTAURANT') {
            await conn.query(
              "UPDATE products SET afficher_dans_bar = 0 WHERE id = ? AND source_module = 'RESTAURANT'",
              [product.id]
            );
          }
          continue;
        }

        const [created] = await conn.query(
          `INSERT INTO bar_products (nom, ingredients, prix, categorie, alcool, type_produit, source_module)
           VALUES (?, '', ?, ?, 0, 'PRODUIT_FINI', 'BAR')`,
          [product.nom, Number(product.prix_vente || 0), product.categorie || 'Frigo Bar']
        );
        await conn.query(
          'INSERT INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, 0, 5, ?)',
          [created.insertId, unit]
        );
      }
    }).finally(() => {
      serviceMenuSyncPromise = undefined;
    });
  }
  return serviceMenuSyncPromise;
}

async function getBarProductsWithStock() {
  const pool = require('../config/db').pool;
  await ensureConsumptionUnitColumn();
  await ensureServiceProductsInBarMenu();
  // Keep the menu readable on deployments where the archive migration has not
  // been applied yet. The archive filter is only available after that column
  // exists; without this check the whole list request fails with SQL error 1054.
  const [archiveColumn] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
  // Keep active products in the menu even when stock reaches zero so the UI
  // can show them in red instead of making them disappear.
  const archiveFilter = archiveColumn.length ? 'WHERE bp.archived_at IS NULL' : '';
  const [rows] = await pool.query(`
    SELECT bp.*, bp.id AS product_id,
           GREATEST(COALESCE(bs.quantite, 0), COALESCE(service_stock.stock_bar_quantite, 0),
                    COALESCE(service_stock.stock_alcool_quantite, 0), COALESCE(service_stock.stock_frigo_quantite, 0)) AS quantite,
           bs.quantite AS stock_bar_quantite,
           COALESCE(service_stock.stock_frigo_quantite, 0) AS stock_frigo_quantite,
           service_stock.stock_frigo_product_id AS fridge_product_id,
           service_stock.stock_bar_product_id, service_stock.stock_alcool_product_id,
           service_stock.stock_frigo_product_id,
           bs.seuil_minimum, bs.unite
    FROM bar_products bp
    LEFT JOIN bar_stock bs ON bs.product_id = bp.id
    LEFT JOIN (
      SELECT bp2.id AS bar_product_id,
             MAX(CASE WHEN s.location_id = 3 THEN s.quantite END) AS stock_bar_quantite,
             MAX(CASE WHEN s.location_id = 2 THEN s.quantite END) AS stock_alcool_quantite,
             MAX(CASE WHEN s.location_id = 10 THEN s.quantite END) AS stock_frigo_quantite,
             MAX(CASE WHEN s.location_id = 3 THEN p.id END) AS stock_bar_product_id,
             MAX(CASE WHEN s.location_id = 2 THEN p.id END) AS stock_alcool_product_id,
             MAX(CASE WHEN s.location_id = 10 THEN p.id END) AS stock_frigo_product_id
        FROM bar_products bp2
        LEFT JOIN bar_stock bs2 ON bs2.product_id = bp2.id
        JOIN products p ON LOWER(TRIM(p.nom)) = LOWER(TRIM(bp2.nom))
          AND COALESCE(NULLIF(TRIM(p.unite), ''), 'unités') = COALESCE(NULLIF(TRIM(bs2.unite), ''), 'unités') AND p.actif = 1
        JOIN stocks s ON s.product_id = p.id AND s.location_id IN (2, 3, 10)
       GROUP BY bp2.id
    ) service_stock ON service_stock.bar_product_id = bp.id
    ${archiveFilter}
    ORDER BY bp.id DESC
  `);
  return rows;
}

async function addBarProductWithStock(data) {
  await ensureConsumptionUnitColumn();
  await stockModel.ensureBarStockMovementsSchema();
  const nom = String(data.nom || '').trim();
  const categorie = String(data.categorie ?? data.category ?? 'Bar').trim();
  const prix = Number(data.prix ?? data.prixUnitaire ?? data.prix_unitaire ?? data.price ?? 0);
  const alcool = data.alcool === false || data.alcool === 0 ? 0 : 1;
  const unite = String(data.unite ?? 'unités').trim();
  const quantite = Number(data.quantite ?? 0);
  const seuil_minimum = Number(data.seuil_minimum ?? data.seuilMinimum ?? 5);
  const ingredients = String(data.ingredients || '').trim();

  if (!nom) throw new Error('Le nom du produit est requis');
  if (![prix, quantite, seuil_minimum].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error('Le prix, la quantité et le seuil doivent être des nombres positifs');
  }
  if (!Number.isInteger(quantite)) {
    throw new Error('Le stock initial du Bar doit être un nombre entier');
  }

  return withTransaction(async (conn) => {
    await rejectSimilarProductName(conn, nom);
    const [result] = await conn.query(
      'INSERT INTO bar_products (nom, ingredients, prix, categorie, alcool, type_produit, source_module) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [nom, ingredients, Number.isFinite(prix) ? prix : 0, categorie, alcool, 'PRODUIT_FINI', 'BAR']
    );
    const productId = result.insertId;
    await conn.query(
      'INSERT INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, 0, ?, ?)',
      [productId, Number.isFinite(seuil_minimum) ? seuil_minimum : 5, unite]
    );
    await conn.query(
      'INSERT INTO bar_central_stock (product_id, quantite) VALUES (?, ?)',
      [productId, quantite]
    );
    if (quantite > 0) {
      await conn.query(
        `INSERT INTO bar_stock_movements
          (product_id, location_id, type_mouvement, quantite, source_module, date_operation, stock_after, motif)
         VALUES (?, 6, 'ENTREE', ?, 'STOCK_MANUEL', CURDATE(), ?, 'Stock initial au depot principal Bar')`,
        [productId, quantite, quantite]
      );
    }
    return { id: productId, nom, categorie, prix: Number.isFinite(prix) ? prix : 0, quantite: 0, seuil_minimum: Number.isFinite(seuil_minimum) ? seuil_minimum : 5, unite, ingredients, alcool };
  });
}

async function updateBarProductWithStock(id, data) {
  await ensureConsumptionUnitColumn();
  const nom = String(data.nom || '').trim();
  const categorie = String(data.categorie ?? data.category ?? 'Bar').trim();
  const prix = Number(data.prix ?? data.prixUnitaire ?? data.prix_unitaire ?? data.price ?? 0);
  const alcool = data.alcool === false || data.alcool === 0 ? 0 : 1;
  const unite = String(data.unite ?? 'unités').trim();
  const quantite = Number(data.quantite ?? 0);
  const seuil_minimum = Number(data.seuil_minimum ?? data.seuilMinimum ?? 5);
  const ingredients = String(data.ingredients || '').trim();

  if (!nom) throw new Error('Le nom du produit est requis');
  if (![prix, quantite, seuil_minimum].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error('Le prix, la quantité et le seuil doivent être des nombres positifs');
  }

  return withTransaction(async (conn) => {
    const [products] = await conn.query('SELECT id FROM bar_products WHERE id = ? FOR UPDATE', [id]);
    if (!products.length) throw new Error(`Produit bar #${id} introuvable`);
    await rejectSimilarProductName(conn, nom, id);

    const uniteConsommation = String(data.unite_consommation ?? '').trim();
    await conn.query(
      'UPDATE bar_products SET nom=?, ingredients=?, prix=?, categorie=?, unite_consommation=?, alcool=?, type_produit=?, source_module=? WHERE id=?',
      [nom, ingredients, Number.isFinite(prix) ? prix : 0, categorie, uniteConsommation, alcool, 'PRODUIT_FINI', 'BAR', id]
    );
    const [[currentStock]] = await conn.query(
      'SELECT quantite FROM bar_stock WHERE product_id = ? FOR UPDATE',
      [id]
    );
    const currentQuantity = Number(currentStock?.quantite || 0);
    await conn.query(
      'INSERT INTO bar_stock (product_id, quantite, seuil_minimum, unite) VALUES (?, 0, ?, ?) ON DUPLICATE KEY UPDATE seuil_minimum=VALUES(seuil_minimum), unite=VALUES(unite)',
      [id, Number.isFinite(seuil_minimum) ? seuil_minimum : 5, unite]
    );
    if (quantite !== currentQuantity) {
      const difference = quantite - currentQuantity;
      await stockModel.recordBarMovement({
        productId: id,
        locationId: 3,
        type: difference > 0 ? 'ENTREE' : 'SORTIE',
        quantite: Math.abs(difference),
        sourceModule: 'STOCK_MANUEL',
        motif: 'Modification depuis la fiche produit Bar',
        allowNegative: false,
        conn,
      });
    }
    return { id, nom, categorie, prix: Number.isFinite(prix) ? prix : 0, quantite: Number.isFinite(quantite) ? quantite : 0, seuil_minimum: Number.isFinite(seuil_minimum) ? seuil_minimum : 5, unite, unite_consommation: uniteConsommation, ingredients, alcool };
  });
}

async function deleteBarProductWithStock(id) {
  return withTransaction(async (conn) => {
    const [products] = await conn.query('SELECT id, nom FROM bar_products WHERE id = ? FOR UPDATE', [id]);
    if (!products.length) throw new Error(`Produit bar #${id} introuvable`);

    const [archiveColumns] = await conn.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
    const [stockRows] = await conn.query(
      "SELECT COALESCE(NULLIF(TRIM(unite), ''), 'unités') AS unite FROM bar_stock WHERE product_id = ? LIMIT 1",
      [id]
    );
    const productUnit = stockRows[0]?.unite || 'unités';
    const [serviceStockProducts] = archiveColumns.length ? await conn.query(
      `SELECT p.id, p.source_module
         FROM products p
         JOIN stocks s ON s.product_id = p.id AND s.location_id IN (2, 3, 10)
        WHERE p.actif = 1
          AND LOWER(TRIM(p.nom)) = LOWER(TRIM(?))
          AND COALESCE(NULLIF(TRIM(p.unite), ''), 'unités') = ?`,
      [products[0].nom, productUnit]
    ) : [[]];
    const [[sales]] = await conn.query(
      'SELECT COUNT(*) AS total FROM bar_transactions WHERE product_id = ?',
      [id]
    );
    if (Number(sales.total) > 0 || serviceStockProducts.length > 0) {
      if (Number(sales.total) === 0) {
        await conn.query('DELETE FROM bar_stock_movements WHERE product_id = ?', [id]);
      }
      await conn.query(
        'UPDATE bar_stock SET quantite = 0 WHERE product_id = ?',
        [id]
      );
      await conn.query(
        'UPDATE bar_products SET archived_at = COALESCE(archived_at, NOW()) WHERE id = ?',
        [id]
      );
      const restaurantProductIds = [...new Set(serviceStockProducts
        .filter((product) => product.source_module === 'RESTAURANT')
        .map((product) => Number(product.id))
        .filter((productId) => Number.isSafeInteger(productId) && productId > 0))];
      if (restaurantProductIds.length > 0) {
        const [barVisibilityColumns] = await conn.query("SHOW COLUMNS FROM products LIKE 'afficher_dans_bar'");
        if (barVisibilityColumns.length > 0) {
          await conn.query(
            `UPDATE products SET afficher_dans_bar = 0
              WHERE source_module = 'RESTAURANT'
                AND id IN (${restaurantProductIds.map(() => '?').join(', ')})`,
            restaurantProductIds
          );
        }
      }
      return { id, archived: true };
    }

    await conn.query('DELETE FROM bar_stock_movements WHERE product_id = ?', [id]);
    await conn.query('DELETE FROM bar_stock WHERE product_id = ?', [id]);
    await conn.query('DELETE FROM bar_products WHERE id = ?', [id]);
    return { id };
  });
}

async function archiveBarProduct(id) {
  const pool = require('../config/db').pool;
  const [result] = await pool.query(
    'UPDATE bar_products SET archived_at = COALESCE(archived_at, NOW()) WHERE id = ?',
    [id]
  );
  if (!result.affectedRows) throw new Error(`Produit bar #${id} introuvable`);
  return { id: Number(id), archived: true };
}

module.exports = {
  barProducts,
  getBarProductsWithStock,
  addBarProductWithStock,
  updateBarProductWithStock,
  deleteBarProductWithStock,
  archiveBarProduct,
  isSimilarBarProductName,
};
