const { pool } = require('../config/db');
const { ensureRestaurantSchema } = require('../models/restaurantModel');

const CATEGORY = 'Consommation 8cl';
const PRODUCTS = [
  'ABSOLUT', 'APEROL', 'BAILEYS', 'BLACK', 'CAMPARI', 'CHIVAS', 'DEWARS',
  'DOUBLE', 'GIN GORDONS', 'GOLD LAB', 'JACK', 'JB', 'JP CONSO', 'MACALLAN',
  'MANGOUSTAN', 'MART. ROUGE', 'MART BLANC', 'PASTIS', 'PLATINIUM', 'RED',
  'RHUM', 'RHUM BLANC', 'amarula',
];

const productCode = (name) => `RESTO_8CL_${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`;

async function seedRestaurant8cl() {
  await ensureRestaurantSchema();
  const connection = await pool.getConnection();
  let inserted = 0;
  let updated = 0;

  try {
    await connection.beginTransaction();
    const [categoryRows] = await connection.query(
      'SELECT id FROM categories WHERE nom = ? ORDER BY id ASC LIMIT 1 FOR UPDATE',
      [CATEGORY]
    );
    let categoryId = categoryRows[0]?.id;
    if (!categoryId) {
      const [result] = await connection.query('INSERT INTO categories (nom) VALUES (?)', [CATEGORY]);
      categoryId = result.insertId;
    }

    for (const nom of PRODUCTS) {
      const [existing] = await connection.query(
        'SELECT id FROM products WHERE nom = ? AND source_module = ? ORDER BY id ASC LIMIT 1 FOR UPDATE',
        [nom, 'RESTAURANT']
      );
      if (existing.length) {
        await connection.query(
          `UPDATE products
              SET category_id = ?, unite = '8cl', type_produit = 'PRODUIT_FINI', actif = 1
            WHERE id = ?`,
          [categoryId, existing[0].id]
        );
        updated += 1;
      } else {
        await connection.query(
          `INSERT INTO products
             (category_id, code, nom, unite, prix_achat, prix_vente, actif, type_produit, source_module)
           VALUES (?, ?, ?, '8cl', 0, 0, 1, 'PRODUIT_FINI', 'RESTAURANT')`,
          [categoryId, productCode(nom), nom]
        );
        inserted += 1;
      }
    }

    await connection.commit();
    console.log(`Seed Restaurant 8cl terminé : ${inserted} article(s) ajouté(s), ${updated} article(s) mis à jour.`);
    if (inserted) console.log('Les nouveaux articles ont un prix initial de 0 MGA ; renseignez leurs prix dans le module Restaurant.');
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

if (require.main === module) {
  seedRestaurant8cl()
    .then(() => pool.end())
    .catch(async (error) => {
      console.error('Erreur seed Restaurant 8cl :', error.message);
      await pool.end();
      process.exitCode = 1;
    });
}

module.exports = seedRestaurant8cl;
