-- Send existing restaurant food menu items to the kitchen by default.
-- Beverage products remain excluded; Bar beverages are stored separately in bar_products.
UPDATE products p
LEFT JOIN categories c ON c.id = p.category_id
   SET p.envoyer_en_cuisine = 1
 WHERE p.source_module = 'RESTAURANT'
   AND p.type_produit = 'PRODUIT_FINI'
   AND LOWER(COALESCE(c.nom, '')) NOT LIKE '%boisson%';

UPDATE products p
JOIN categories c ON c.id = p.category_id
   SET p.envoyer_en_cuisine = 0
 WHERE p.source_module = 'RESTAURANT'
   AND p.type_produit = 'PRODUIT_FINI'
   AND LOWER(c.nom) LIKE '%boisson%';
