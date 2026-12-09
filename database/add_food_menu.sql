-- Add a Food category with Popcorn Chicken, plus its inventory and recipe.
-- Food items have no size, sweetness, ice, toppings, or cup; the app handles
-- that for any menu item whose category is 'Food'.
-- Safe to rerun: each insert is skipped if the row already exists.
BEGIN;

INSERT INTO inventory_items (inventory_item_id, name, quantity, unit, reorder_level)
SELECT COALESCE(MAX(inventory_item_id), 0) + 1, 'Popcorn Chicken (frozen)', 200, 'lbs', 40
FROM inventory_items
WHERE NOT EXISTS (SELECT 1 FROM inventory_items WHERE name = 'Popcorn Chicken (frozen)');

INSERT INTO menu_items (menu_item_id, name, category, price, is_active)
SELECT COALESCE(MAX(menu_item_id), 0) + 1, 'Popcorn Chicken', 'Food', 5.75, TRUE
FROM menu_items
WHERE NOT EXISTS (SELECT 1 FROM menu_items WHERE name = 'Popcorn Chicken');

-- One serving uses 0.35 lbs of chicken and 2 napkins.
INSERT INTO recipes (recipe_id, menu_item_id, inventory_item_id, quantity_required)
SELECT (SELECT COALESCE(MAX(recipe_id), 0) FROM recipes) + ROW_NUMBER() OVER (ORDER BY i.inventory_item_id),
       m.menu_item_id, i.inventory_item_id, need.quantity
FROM (VALUES ('Popcorn Chicken (frozen)', 0.35), ('Napkins', 2)) AS need(ingredient, quantity)
JOIN inventory_items i ON i.name = need.ingredient
JOIN menu_items m ON m.name = 'Popcorn Chicken'
WHERE NOT EXISTS (SELECT 1 FROM recipes r WHERE r.menu_item_id = m.menu_item_id AND r.inventory_item_id = i.inventory_item_id);

COMMIT;
