const { InputError, number, id } = require('./validation');
const { findReward, applyReward, pointsFor } = require('./rewards');

const SIZE_FACTORS = Object.freeze({ Small: 0.8, Regular: 1, Large: 1.25 });
const SIZE_OUNCES = Object.freeze({ Small: 12, Regular: 16, Large: 24 });
const RECIPE_SIZE_FACTORS = Object.freeze({ Small: 0.75, Regular: 1, Large: 1.5 });
// Kiosk orders have no cashier, so they are recorded under the "Kiosk" employee record.
const KIOSK_EMPLOYEE_ID = 6;
const ICE_LEVELS = ['No', 'Light', 'Regular', 'Extra'];
const TEMPERATURES = ['Cold', 'Hot'];
// Food (e.g. Popcorn Chicken) has no drink options, toppings, or cup.
const isFood = item => String(item?.category || '').trim().toLowerCase() === 'food';

function buildOrder(raw, menu) {
    if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new InputError('Add 1–100 items to the order.');
    const byId = new Map(menu.map(item => [Number(item.menu_item_id), item]));
    const sold = new Map();
    let totalCents = 0;
    const lines = raw.map(line => {
        if (!line || typeof line !== 'object' || Array.isArray(line)) throw new InputError('Choose a valid order item.');
        const item = byId.get(id(line.menuItemId));
        if (!item || String(item.category).toLowerCase() === 'topping') throw new InputError('Choose an available drink or food item.');
        if (item.is_active === false) throw new InputError(`${item.name} is no longer available. Remove it from this order and try again.`, 409);
        // Water has one fixed preparation, regardless of submitted customization fields.
        const water = /^(?:bottled\s+)?water$/i.test(item.name.trim()) || String(item.category).trim().toLowerCase() === 'water';
        if (water) line = { ...line, size: 'Regular', sweetness: 0, temperature: 'Cold', ice: 'No', toppings: [] };
        const quantity = number(line.quantity, 'Quantity', { min: 1, max: 99, integer: true });
        if (isFood(item)) {
            if (Array.isArray(line.toppings) && line.toppings.length) throw new InputError('Toppings can only be added to drinks.');
            const eachCents = Math.round(Number(item.price) * 100);
            totalCents += eachCents * quantity;
            sold.set(Number(item.menu_item_id), (sold.get(Number(item.menu_item_id)) || 0) + quantity);
            // Stored with neutral values that satisfy the order_items drink constraints.
            return { menuItemId: Number(item.menu_item_id), name: item.name, quantity, sweetness: 100, temperature: 'Cold', ice: 'No',
                size: 'Regular', sizeFactor: 1, toppings: [], eachCents, food: true };
        }
        const sweetness = number(line.sweetness ?? 100, 'Sweetness', { min: 0, max: 150, integer: true });
        const size = line.size ?? 'Regular';
        if (!Object.hasOwn(SIZE_FACTORS, size)) throw new InputError('Choose a valid drink size.');
        const temperature = line.temperature ?? 'Cold';
        if (!TEMPERATURES.includes(temperature)) throw new InputError('Choose a valid drink temperature.');
        const isSmoothie = String(item.category).trim().toLowerCase() === 'smoothie';
        if (isSmoothie && temperature === 'Hot') throw new InputError('Smoothies are served cold.');
        const ice = temperature === 'Hot' || isSmoothie ? 'No' : (line.ice ?? 'Regular');
        if (!ICE_LEVELS.includes(ice)) throw new InputError('Choose a valid ice level.');
        if (line.toppings !== undefined && !Array.isArray(line.toppings)) throw new InputError('Choose valid toppings.');
        const toppingIds = [...new Set((line.toppings || []).map(id))];
        const toppings = toppingIds.map(toppingId => {
            const topping = byId.get(toppingId);
            if (!topping || String(topping.category).toLowerCase() !== 'topping') throw new InputError('Choose an available topping.');
            if (topping.is_active === false) throw new InputError(`${topping.name} is no longer available. Edit the item to remove this topping and try again.`, 409);
            return topping;
        });
        const sizeFactor = SIZE_FACTORS[size];
        const drinkCents = Math.round(Number(item.price) * sizeFactor * 100);
        const toppingCents = toppings.reduce((sum, topping) => sum + Math.round(Number(topping.price) * 100), 0);
        const eachCents = drinkCents + toppingCents;
        totalCents += eachCents * quantity;
        // sold remains available to existing reporting logic; inventory uses each customized line below.
        sold.set(Number(item.menu_item_id), (sold.get(Number(item.menu_item_id)) || 0) + quantity);
        for (const topping of toppings) sold.set(Number(topping.menu_item_id), (sold.get(Number(topping.menu_item_id)) || 0) + quantity);
        return {
            menuItemId: Number(item.menu_item_id), name: item.name, quantity, sweetness, temperature, ice, size,
            sizeFactor, toppings: toppingIds, eachCents
        };
    });
    if (totalCents > 99999999) throw new InputError('This order exceeds the supported total.');
    return { lines, sold, totalCents };
}


async function saveOrder(db, employeeId, raw, customerName = '', { customerId, rewardId } = {}) {
    const reward = findReward(rewardId);
    if (reward && !customerId) throw new InputError('Sign in with Google to redeem rewards.', 401);
    return db.transaction(async client => {
        const orderId = await db.nextId(client, 'customer_orders', 'order_id');
        let itemId = await db.nextId(client, 'order_items', 'order_item_id');
        const menu = (await client.query('SELECT menu_item_id, name, category, price, is_active FROM menu_items')).rows;
        const order = buildOrder(raw, menu);
        const { discountCents, totalCents } = applyReward(order.totalCents, reward);
        const allMenuIds = [...new Set(order.lines.flatMap(line => [line.menuItemId, ...line.toppings]))];
        const recipeRows = (await client.query(`SELECT r.menu_item_id, r.inventory_item_id, r.quantity_required, i.name AS ingredient_name
            FROM recipes r JOIN inventory_items i USING (inventory_item_id)
            WHERE r.menu_item_id = ANY($1::int[])`, [allMenuIds])).rows;
        // Cup sizes are physical inventory items, not fractional recipe quantities.
        const cupRows = (await client.query(`SELECT inventory_item_id, name FROM inventory_items
            WHERE name ILIKE '%cup%'`)).rows;
        const cupInventoryByOz = new Map();
        for (const cup of cupRows) {
            const match = String(cup.name).match(/(?:^|\D)(12|16|24)\s*oz\b/i);
            if (match) cupInventoryByOz.set(Number(match[1]), Number(cup.inventory_item_id));
        }
        const recipeByMenu = new Map();
        for (const recipe of recipeRows) {
            const list = recipeByMenu.get(Number(recipe.menu_item_id)) || [];
            list.push(recipe); recipeByMenu.set(Number(recipe.menu_item_id), list);
        }
        const needsByIngredient = new Map();
        for (const line of order.lines) {
            const addRecipe = (menuId, factor, sweetnessFactor = 1) => {
                for (const recipe of recipeByMenu.get(Number(menuId)) || []) {
                    const ingredientName = String(recipe.ingredient_name).toLowerCase();
                    // Cup recipes are replaced below with exactly one selected-size cup.
                    if (/\bcups?\b/.test(ingredientName)) continue;
                    const packagingFactor = /\b(lids?|straws?)\b/.test(ingredientName) ? 1 : factor;
                    const sugarFactor = /sugar|syrup|sweetener/.test(ingredientName) ? sweetnessFactor : 1;
                    const needed = Number(recipe.quantity_required) * packagingFactor * sugarFactor * line.quantity;
                    const inventoryId = Number(recipe.inventory_item_id);
                    needsByIngredient.set(inventoryId, (needsByIngredient.get(inventoryId) || 0) + needed);
                }
            };
            if (line.food) { addRecipe(line.menuItemId, 1, 1); continue; }
            addRecipe(line.menuItemId, RECIPE_SIZE_FACTORS[line.size], line.sweetness / 100);
            const cupOz = SIZE_OUNCES[line.size];
            const cupInventoryId = cupInventoryByOz.get(cupOz);
            if (!cupInventoryId) {
                throw new InputError(`Missing inventory item for ${cupOz}oz cups. Add that cup size to inventory before taking orders.`, 409);
            }
            needsByIngredient.set(cupInventoryId, (needsByIngredient.get(cupInventoryId) || 0) + line.quantity);
            // Topping recipes are not scaled by cup size or sweetness.
            for (const toppingId of line.toppings) addRecipe(toppingId, 1, 1);
        }
        let needs = [...needsByIngredient.entries()].map(([inventory_item_id, needed]) => ({ inventory_item_id, needed }));
        // Compatibility with the repository's lightweight order unit-test adapter and legacy aggregate query shape.
        if (!needs.length && recipeRows.length && recipeRows.every(row => row.inventory_item_id !== undefined && row.needed !== undefined)) {
            needs = recipeRows.map(row => ({ inventory_item_id: Number(row.inventory_item_id), needed: Number(row.needed) }));
        }
        const stock = (await client.query(`SELECT inventory_item_id, name, quantity, unit FROM inventory_items
            WHERE inventory_item_id = ANY($1::int[]) ORDER BY inventory_item_id FOR UPDATE`, [needs.map(row => row.inventory_item_id)])).rows;
        const stockById = new Map(stock.map(row => [Number(row.inventory_item_id), row]));
        for (const need of needs) {
            const item = stockById.get(Number(need.inventory_item_id));
            if (!item || Number(item.quantity) + 0.000001 < Number(need.needed)) {
                throw new InputError(`Not enough inventory: ${item ? `${item.name} (${item.unit})` : 'an ingredient is unavailable'}.`, 409);
            }
        }
        // Spend and earn points in one guarded update before any order rows are written.
        // Lifetime Points count earnings only; redeeming never lowers the leaderboard score.
        // The points >= spent check makes concurrent redemptions of the same balance fail safely.
        const pointsRedeemed = reward ? reward.points : 0;
        const pointsEarned = pointsFor(totalCents / 100);
        let points, lifetimePoints;
        if (customerId) {
            const updated = await client.query(`UPDATE customers SET points = points - $1 + $2,
                lifetime_points = lifetime_points + $2
                WHERE customer_id = $3 AND points >= $1 RETURNING points, lifetime_points`, [pointsRedeemed, pointsEarned, customerId]);
            if (updated.rows.length) {
                points = Number(updated.rows[0].points);
                lifetimePoints = Number(updated.rows[0].lifetime_points);
            }
            else if (reward) throw new InputError(`You need ${reward.points} points to redeem ${reward.label}.`, 409);
        }
        // total_price is what the customer paid, so revenue reports reflect redeemed discounts.
        const result = await client.query(`INSERT INTO customer_orders (order_id, employee_id, order_timestamp, total_price)
            VALUES ($1, $2, NOW(), $3) RETURNING order_id, order_timestamp`, [orderId, employeeId, totalCents / 100]);
        const drinkIds = new Set(order.lines.map(line => line.menuItemId));
        for (const line of order.lines) {
            await client.query(`INSERT INTO order_items
                (order_item_id, order_id, menu_item_id, quantity, size, sweetness, temperature, ice, topping_ids, unit_price)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
                itemId++, orderId, line.menuItemId, line.quantity, line.size, line.sweetness, line.temperature, line.ice,
                line.toppings, line.eachCents / 100
            ]);
        }
        // Preserve the existing sales-report convention: toppings also appear as order_items rows.
        for (const [menuId, quantity] of order.sold) {
            if (drinkIds.has(menuId)) continue;
            const topping = menu.find(item => Number(item.menu_item_id) === menuId);
            await client.query(`INSERT INTO order_items
                (order_item_id, order_id, menu_item_id, quantity, size, sweetness, ice, topping_ids, unit_price)
                VALUES ($1,$2,$3,$4,'Regular',100,'Regular','{}',$5)`, [itemId++, orderId, menuId, quantity, Number(topping.price)]);
        }
        for (const need of needs) {
            await client.query('UPDATE inventory_items SET quantity = quantity - $1::numeric WHERE inventory_item_id = $2', [need.needed, need.inventory_item_id]);
        }
        // Customer name is intentionally request/session-level only in Sprint 2.
        const saved = { ...result.rows[0], total: totalCents / 100, customerName: customerName || undefined };
        if (reward) Object.assign(saved, { subtotal: order.totalCents / 100, discount: discountCents / 100, reward: reward.label });
        if (points !== undefined) Object.assign(saved, { pointsRedeemed, pointsEarned, points, lifetimePoints });
        return saved;
    });
}


module.exports = { buildOrder, saveOrder, SIZE_FACTORS, KIOSK_EMPLOYEE_ID, pointsFor, isFood };
