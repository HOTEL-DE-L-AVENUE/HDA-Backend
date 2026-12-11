CREATE TABLE IF NOT EXISTS hotel_equipment_assignment_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  room_equipment_id BIGINT NULL,
  room_id BIGINT NOT NULL,
  equipment_id BIGINT NOT NULL,
  room_number VARCHAR(100) NOT NULL,
  equipment_name VARCHAR(255) NOT NULL,
  zone ENUM('CHAMBRE', 'SALLE_DE_BAIN') NOT NULL DEFAULT 'CHAMBRE',
  action ENUM('AFFECTATION', 'MODIFICATION', 'RETOUR') NOT NULL,
  quantite INT UNSIGNED NOT NULL,
  statut VARCHAR(40) NULL,
  user_id BIGINT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_hotel_equipment_assignment_history_created_at (created_at),
  KEY idx_hotel_equipment_assignment_history_equipment (equipment_id),
  KEY idx_hotel_equipment_assignment_history_room (room_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO hotel_equipment_assignment_history
  (room_equipment_id, room_id, equipment_id, room_number, equipment_name, zone, action, quantite, statut, created_at)
SELECT re.id, re.room_id, re.equipment_id, CAST(r.numero AS CHAR), e.nom,
       COALESCE(re.zone, 'CHAMBRE'), 'AFFECTATION', re.quantite, re.statut,
       COALESCE(re.created_at, CURRENT_TIMESTAMP)
  FROM room_equipments re
  JOIN rooms r ON r.id = re.room_id
  JOIN equipments e ON e.id = re.equipment_id
 WHERE NOT EXISTS (
   SELECT 1
     FROM hotel_equipment_assignment_history h
    WHERE h.room_equipment_id = re.id AND h.action = 'AFFECTATION'
 );
