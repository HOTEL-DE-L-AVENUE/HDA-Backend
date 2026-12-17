const { createCrudModel } = require('./crudFactory');
const { withTransaction } = require('../config/db');
const stockModel = require('./stockModel');

let consumptionUnitSchemaReady;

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

async function getBarProductsWithStock() {
  const pool = require('../config/db').pool;
  await ensureConsumptionUnitColumn();
  // Keep the menu readable on deployments where the archive migration has not
  // been applied yet. The archive filter is only available after that column
  // exists; without this check the whole list request fails with SQL error 1054.
  const [archiveColumn] = await pool.query("SHOW COLUMNS FROM bar_products LIKE 'archived_at'");
  const filters = [
    // The Bar sees products only after stock has actually been transferred
    // to the Bar counter or one of its fridges. Central depot quantities are
    // kept out of this module.
    '(COALESCE(bs.quantite, 0) > 0 OR COALESCE(fridge.fridge_quantite, 0) > 0)',
  ];
  if (archiveColumn.length) filters.unshift('bp.archived_at IS NULL');
  const archiveFilter = `WHERE ${filters.join(' AND ')}`;
  const [rows] = await pool.query(`
    SELECT bp.*, bp.id AS product_id,
           GREATEST(COALESCE(bs.quantite, 0), COALESCE(fridge.fridge_quantite, 0)) AS quantite,
           bs.quantite AS stock_bar_quantite, COALESCE(fridge.fridge_quantite, 0) AS stock_frigo_quantite,
           bs.seuil_minimum, bs.unite
    FROM bar_products bp
    LEFT JOIN bar_stock bs ON bs.product_id = bp.id
    LEFT JOIN (
      SELECT bp2.id AS bar_product_id, MAX(s.quantite) AS fridge_quantite
        FROM bar_products bp2
        LEFT JOIN bar_stock bs2 ON bs2.product_id = bp2.id
        JOIN products p ON LOWER(TRIM(p.nom)) = LOWER(TRIM(bp2.nom))
          AND COALESCE(p.unite, '') = COALESCE(bs2.unite, 'unités') AND p.actif = 1
        JOIN stocks s ON s.product_id = p.id AND s.location_id IN (10, 11)
       GROUP BY bp2.id
    ) fridge ON fridge.bar_product_id = bp.id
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

    const [[sales]] = await conn.query(
      'SELECT COUNT(*) AS total FROM bar_transactions WHERE product_id = ?',
      [id]
    );
    if (Number(sales.total) > 0) {
      throw new Error(
        `« ${products[0].nom} » a déjà été vendu : mettez sa quantité à 0 au lieu de le supprimer, pour conserver l'historique des ventes.`
      );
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
};
