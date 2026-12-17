-- Dedicated stock location for the Bar's rooftop fridge.
INSERT INTO stock_locations (id, nom) VALUES (11, 'Frigo Rooftop')
  ON DUPLICATE KEY UPDATE nom = VALUES(nom);
