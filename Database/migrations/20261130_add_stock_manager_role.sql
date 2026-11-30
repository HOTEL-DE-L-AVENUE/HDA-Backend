-- Add the stock manager role used by the dedicated Stock module.
ALTER TABLE users
  MODIFY COLUMN role ENUM(
    'admin', 'manager', 'receptioniste', 'caisse', 'water',
    'housekeeping', 'croupier', 'hotesse', 'serveur', 'stock_manager'
  ) NOT NULL DEFAULT 'admin';
