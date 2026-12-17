-- Link Bar order lines to the fridge stock consumed by their sale.
ALTER TABLE bar_order_items
  ADD COLUMN fridge_stock_location_id BIGINT UNSIGNED NULL AFTER source_product_id,
  ADD COLUMN fridge_stock_product_id BIGINT UNSIGNED NULL AFTER fridge_stock_location_id;
