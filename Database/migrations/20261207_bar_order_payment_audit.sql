CREATE TABLE IF NOT EXISTS bar_order_payments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  moyen_paiement VARCHAR(30) NOT NULL,
  montant DECIMAL(10,2) NOT NULL,
  date_paiement DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by BIGINT UNSIGNED NULL,
  cashier_session_id BIGINT UNSIGNED NULL,
  payment_group_id BIGINT UNSIGNED NULL,
  reversal_of_payment_id BIGINT UNSIGNED NULL,
  correction_of_payment_id BIGINT UNSIGNED NULL,
  correction_reason VARCHAR(500) NULL,
  PRIMARY KEY (id),
  KEY idx_bar_order_payments_order (order_id, date_paiement),
  KEY idx_bar_order_payments_group (payment_group_id),
  KEY idx_bar_order_payments_reversal (reversal_of_payment_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO bar_order_payments (order_id, moyen_paiement, montant, date_paiement, created_by)
SELECT bo.id, COALESCE(NULLIF(bo.moyen_paiement, ''), 'ESPECES'), bo.montant_total,
       COALESCE(bo.cloture_at, bo.created_at, NOW()), bo.created_by
  FROM bar_orders bo
 WHERE bo.statut IN ('ENCAISSEE', 'CLOTUREE')
   AND bo.montant_total > 0
   AND NOT EXISTS (
     SELECT 1
       FROM bar_order_payments payment
      WHERE payment.order_id = bo.id
   );
