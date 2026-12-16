const { pool } = require('../config/db');

const CATEGORY = 'Consommation 8cl';
const PRODUCTS = [
  'ABSOLUT',
  'APEROL',
  'BAILEYS',
  'BLACK',
  'CAMPARI',
  'CHIVAS',
  'DEWARS',
  'DOUBLE',
  'GIN GORDONS',
  'GOLD LAB',
  'JACK',
  'JB',
  'JP CONSO',
  'MACALLAN',
  'MANGOUSTAN',
  'MART. ROUGE',
  'MART BLANC',
  'PASTIS',
  'PLATINIUM',
  'RED',
  'RHUM',
  'RHUM BLANC',
  'amarula',
];

async function seedBar8cl() {
  const connection = await pool.getConnection();
  let inserted = 0;
  let updated = 0;

  try {
    await connection.beginTransaction();
    for (const nom of PRODUCTS) {
      const [existing] = await connection.query(
        'SELECT id FROM bar_products WHERE nom = ? ORDER BY id ASC LIMIT 1 FOR UPDATE',
        [nom]
      );

      if (existing.length) {
        await connection.query(
          `UPDATE bar_products
              SET categorie = ?, alcool = 1, type_produit = 'PRODUIT_FINI', source_module = 'BAR'
            WHERE id = ?`,
          [CATEGORY, existing[0].id]
        );
        updated += 1;
      } else {
        await connection.query(
          `INSERT INTO bar_products
             (nom, ingredients, prix, categorie, alcool, type_produit, source_module)
           VALUES (?, NULL, 0, ?, 1, 'PRODUIT_FINI', 'BAR')`,
          [nom, CATEGORY]
        );
        inserted += 1;
      }
    }
    await connection.commit();
    console.log(`Seed 8cl terminé : ${inserted} article(s) ajouté(s), ${updated} article(s) mis à jour.`);
    if (inserted) console.log('Les nouveaux articles ont un prix initial de 0 MGA ; renseignez leurs prix dans le module Bar.');
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

if (require.main === module) {
  seedBar8cl()
    .then(() => pool.end())
    .catch(async (error) => {
      console.error('Erreur seed Bar 8cl :', error.message);
      await pool.end();
      process.exitCode = 1;
    });
}

module.exports = seedBar8cl;
