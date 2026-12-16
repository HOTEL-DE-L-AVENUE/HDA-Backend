const { pool } = require('../config/db');

const RESTAURANT_LOCATION_ID = 2;
const ITEMS = [
  'Frites',
  'Légumes',
  'Pâte ail',
  'Pommes',
  'Potatoes',
  'Salade du',
  'Supplément',
];

async function seedRestaurantAccompaniments() {
  const [[category]] = await pool.query(
    'SELECT id FROM categories WHERE LOWER(TRIM(nom)) = LOWER(?) LIMIT 1',
    ['Accompagnements']
  );
  const categoryId = category?.id || (await pool.query(
    'INSERT INTO categories (nom) VALUES (?)', ['Accompagnements']
  ))[0].insertId;

  let created = 0;
  for (const name of ITEMS) {
    const code = `ACCOMP_${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
    const [[existing]] = await pool.query(
      'SELECT id FROM products WHERE code = ? OR (category_id = ? AND LOWER(TRIM(nom)) = LOWER(?)) LIMIT 1',
      [code, categoryId, name]
    );
    let productId = existing?.id;
    if (productId) {
      await pool.query(
        `UPDATE products
         SET category_id = ?, code = COALESCE(NULLIF(code, ''), ?),
             unite = COALESCE(NULLIF(unite, ''), 'portion'),
             actif = 1, afficher_dans_bar = 1, envoyer_en_cuisine = 1,
             type_produit = 'PRODUIT_FINI', source_module = 'RESTAURANT'
         WHERE id = ?`,
        [categoryId, code, productId]
      );
    } else {
      const [result] = await pool.query(
        `INSERT INTO products
          (category_id, code, nom, unite, prix_achat, prix_vente, actif, afficher_dans_bar, envoyer_en_cuisine, type_produit, source_module)
         VALUES (?, ?, ?, 'portion', 0, 0, 1, 1, 1, 'PRODUIT_FINI', 'RESTAURANT')`,
        [categoryId, code, name]
      );
      productId = result.insertId;
      created++;
    }
    await pool.query(
      `INSERT INTO stocks (product_id, location_id, quantite)
       SELECT ?, ?, 0 FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM stocks WHERE product_id = ? AND location_id = ?)`,
      [productId, RESTAURANT_LOCATION_ID, productId, RESTAURANT_LOCATION_ID]
    );
  }
  console.log(`Accompagnements : ${created} article(s) créé(s), articles activés pour le restaurant et le bar.`);
}

if (require.main === module) {
  seedRestaurantAccompaniments()
    .then(() => pool.end())
    .catch(async (error) => {
      console.error('Échec du seed des accompagnements :', error.message);
      await pool.end();
      process.exitCode = 1;
    });
}

module.exports = seedRestaurantAccompaniments;
