-- Merge Frigo Quintana (12) into the single shared Frigo Rooftop (11).
-- The automated database migration performs table-existence checks for
-- optional module tables before running these same consolidation steps.
START TRANSACTION;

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
WHERE rooftop.location_id = 11;
DELETE quintana FROM stocks quintana
JOIN stocks rooftop ON rooftop.product_id = quintana.product_id AND rooftop.location_id = 11
WHERE quintana.location_id = 12;
UPDATE stocks SET location_id = 11 WHERE location_id = 12;

UPDATE stock_movements SET location_id = 11 WHERE location_id = 12;
UPDATE stock_inventories SET location_id = 11 WHERE location_id = 12;
UPDATE stock_transfers SET source_location_id = 11 WHERE source_location_id = 12;
UPDATE stock_transfers SET destination_location_id = 11 WHERE destination_location_id = 12;
UPDATE stock_transfer_requests
   SET statut = 'REFUSE', reviewed_at = NOW(),
       review_comment = CONCAT(COALESCE(review_comment, ''), ' Emplacement Quintana fusionné avec Rooftop; transfert annulé.')
 WHERE statut = 'EN_ATTENTE'
   AND ((source_location_id = 12 AND destination_location_id = 11)
     OR (source_location_id = 11 AND destination_location_id = 12));
UPDATE stock_transfer_requests SET source_location_id = 11 WHERE source_location_id = 12;
UPDATE stock_transfer_requests SET destination_location_id = 11 WHERE destination_location_id = 12;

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
WHERE rooftop.location_id = 11;
DELETE quintana FROM restaurant_ingredient_stocks quintana
JOIN restaurant_ingredient_stocks rooftop
  ON rooftop.ingredient_id = quintana.ingredient_id AND rooftop.location_id = 11
WHERE quintana.location_id = 12;
UPDATE restaurant_ingredient_stocks SET location_id = 11 WHERE location_id = 12;
UPDATE restaurant_ingredient_stock_movements SET location_id = 11 WHERE location_id = 12;
UPDATE bar_order_items SET fridge_stock_location_id = 11 WHERE fridge_stock_location_id = 12;

INSERT IGNORE INTO stock_central_item_exclusions (item_type, item_id, depot_location_id)
SELECT item_type, item_id, 11 FROM stock_central_item_exclusions WHERE depot_location_id = 12;
DELETE FROM stock_central_item_exclusions WHERE depot_location_id = 12;
UPDATE stock_central_receipts SET depot_location_id = 11 WHERE depot_location_id = 12;

UPDATE stock_locations SET nom = 'Frigo Rooftop' WHERE id = 11;
DELETE FROM stock_locations WHERE id = 12;
COMMIT;
