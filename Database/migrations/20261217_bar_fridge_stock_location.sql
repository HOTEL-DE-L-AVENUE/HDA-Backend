-- Dedicated location for the Bar's daily physical fridge inventory.
INSERT IGNORE INTO stock_locations (id, nom) VALUES (10, 'Frigo Bar');
UPDATE stock_locations SET nom = 'Frigo Bar' WHERE id = 10;
