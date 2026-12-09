const { InputError } = require('./validation');
const { KIOSK_EMPLOYEE_ID } = require('./orders');

// Orders without an employee come from the legacy kiosk script, which allowed null IDs.
const sourceOf = employeeId => employeeId === null || Number(employeeId) === KIOSK_EMPLOYEE_ID ? 'kiosk' : 'cashier';

// Checkout saves each drink's topping_ids and also adds a combined topping row for
// sales reports. Skip the part of each topping row already shown under a drink. Any
// remainder (orders from before customizations were saved) stays as its own item.
function buildItems(rows) {
    const isTopping = row => String(row.category).toLowerCase() === 'topping';
    const shown = new Map();
    for (const row of rows) {
        if (isTopping(row)) continue;
        for (const toppingId of row.topping_ids || []) {
            shown.set(Number(toppingId), (shown.get(Number(toppingId)) || 0) + Number(row.quantity));
        }
    }
    const items = [];
    for (const row of rows) {
        const item = { name: row.name, category: row.category, quantity: Number(row.quantity) };
        if (isTopping(row)) {
            const toppingId = Number(row.menu_item_id);
            const covered = Math.min(item.quantity, shown.get(toppingId) || 0);
            shown.set(toppingId, (shown.get(toppingId) || 0) - covered);
            item.quantity -= covered;
            if (item.quantity > 0) items.push(item);
        } else if (String(row.category).trim().toLowerCase() === 'food') {
            items.push(item);
        } else {
            const ice = String(row.category).trim().toLowerCase() === 'smoothie' ? null : row.ice;
            items.push({ ...item, size: row.size, sweetness: Number(row.sweetness), temperature: row.temperature, ice, toppings: row.toppings || [] });
        }
    }
    return items;
}

// Keep queries in lib/, matching this project's database conventions.
// Use separate limits so a busy queue can't crowd out the ready column.
async function getKitchenOrders(db) {
    // Timestamps have no timezone, so the database (not the browser) works out the wait.
    const inProgress = await db.query(`
        SELECT order_id, order_timestamp, kitchen_status, ready_at, employee_id,
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (LOCALTIMESTAMP - order_timestamp))))::int AS wait_seconds
        FROM customer_orders
        WHERE kitchen_status = 'in_progress'
        ORDER BY order_timestamp ASC, order_id ASC
        LIMIT 100
    `);
    const ready = await db.query(`
        SELECT order_id, order_timestamp, kitchen_status, ready_at, employee_id
        FROM customer_orders
        WHERE kitchen_status = 'ready'
          AND ready_at >= NOW() - INTERVAL '15 minutes'
        ORDER BY ready_at DESC, order_id DESC
        LIMIT 30
    `);
    const orders = [...inProgress, ...ready];
    if (!orders.length) return { inProgress: [], ready: [] };

    const rows = await db.query(`
        SELECT oi.order_id, oi.menu_item_id, oi.quantity, m.name, m.category,
            oi.size, oi.sweetness, oi.temperature, oi.ice, oi.topping_ids,
            ARRAY(SELECT t.name::text FROM menu_items t WHERE t.menu_item_id = ANY(oi.topping_ids)
                ORDER BY t.name) AS toppings
        FROM order_items oi
        JOIN menu_items m USING (menu_item_id)
        WHERE oi.order_id = ANY($1::int[])
        ORDER BY oi.order_id, oi.order_item_id
    `, [orders.map(order => order.order_id)]);
    const rowsById = new Map();
    for (const row of rows) {
        const orderId = Number(row.order_id);
        if (!rowsById.has(orderId)) rowsById.set(orderId, []);
        rowsById.get(orderId).push(row);
    }
    // This API is public, so send only the order's source, not the employee ID.
    const byId = new Map(orders.map(({ employee_id, ...order }) => [Number(order.order_id), {
        ...order, source: sourceOf(employee_id), items: buildItems(rowsById.get(Number(order.order_id)) || [])
    }]));
    return {
        inProgress: inProgress.map(order => byId.get(Number(order.order_id))),
        ready: ready.map(order => byId.get(Number(order.order_id)))
    };
}

async function markKitchenOrderReady(db, orderId) {
    // The WHERE condition prevents two kitchen employees from completing the
    // same order twice. We never change an existing ready_at timestamp.
    const [updated] = await db.query(`
        UPDATE customer_orders
        SET kitchen_status = 'ready', ready_at = NOW()
        WHERE order_id = $1 AND kitchen_status = 'in_progress'
        RETURNING order_id, kitchen_status, ready_at
    `, [orderId]);
    if (updated) return updated;

    const [existing] = await db.query('SELECT kitchen_status FROM customer_orders WHERE order_id = $1', [orderId]);
    if (!existing) throw new InputError('Order not found.', 404);
    throw new InputError('This order is already ready.', 409);
}

module.exports = { getKitchenOrders, markKitchenOrderReady };
