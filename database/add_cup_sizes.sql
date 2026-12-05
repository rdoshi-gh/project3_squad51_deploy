-- Add the missing 12oz cup inventory item so all three drink sizes have
-- a physical cup to deduct. Existing 16oz and 24oz stock is preserved.
-- Run once against the existing Project 3 database.
BEGIN;

INSERT INTO inventory_items (inventory_item_id, name, quantity, unit, reorder_level)
SELECT COALESCE(MAX(inventory_item_id), 0) + 1, '12oz Plastic Cups', 0, 'each', 0
FROM inventory_items
WHERE NOT EXISTS (
    SELECT 1 FROM inventory_items
    WHERE name ~* '(^|[^0-9])12[[:space:]]*oz.*cup'
);

COMMIT;
