ALTER TABLE users
  MODIFY COLUMN role ENUM(
    'admin',
    'manager',
    'receptioniste',
    'caisse',
    'caissier',
    'water',
    'barman',
    'housekeeping',
    'croupier',
    'hotesse',
    'serveur',
    'stock_manager',
    'cuisine'
  ) NOT NULL DEFAULT 'admin';

ALTER TABLE products
  ADD COLUMN envoyer_en_cuisine TINYINT(1) NOT NULL DEFAULT 0;

ALTER TABLE order_items
  ADD COLUMN statut_cuisine VARCHAR(20) NOT NULL DEFAULT 'EN_ATTENTE';
