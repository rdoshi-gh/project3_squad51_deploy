-- Make plain water available in both cashier and kiosk menus.
-- Safe to rerun; existing menu items and prices are preserved.
BEGIN;
SELECT pg_advisory_xact_lock(51, 331);

INSERT INTO menu_items (menu_item_id, name, category, price, is_active)
SELECT COALESCE(MAX(menu_item_id), 0) + 1, 'Water', 'Water', 0.00, TRUE
FROM menu_items
HAVING NOT EXISTS (
    SELECT 1 FROM menu_items
    WHERE LOWER(TRIM(name)) IN ('water', 'bottled water')
       OR LOWER(TRIM(category)) = 'water'
);

COMMIT;
