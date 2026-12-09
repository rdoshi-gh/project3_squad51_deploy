const test = require('node:test');
const assert = require('node:assert/strict');
const { getKitchenOrders, markKitchenOrderReady } = require('../lib/kitchen');
const { createApp } = require('../application');

test('kitchen opens and marks orders ready without login while employee APIs remain protected', async t => {
    const db = { query: async sql => {
        if (sql.includes('UPDATE customer_orders')) return [{ order_id: 42, kitchen_status: 'ready' }];
        return [];
    } };
    const server = createApp({ db, env: {}, secret: 'public-kitchen-test-secret' }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(`${base}/kitchen`, { redirect: 'manual' });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /accessibility-toggle/);
    assert.doesNotMatch(html, /logout-button|Employee:/);
    const legacy = await fetch(`${base}/kitchen/login`, { redirect: 'manual' });
    assert.equal(legacy.status, 302);
    assert.equal(legacy.headers.get('location'), '/kitchen');
    assert.deepEqual(await (await fetch(`${base}/api/kitchen/orders`)).json(), { inProgress: [], ready: [] });
    const ready = await fetch(`${base}/api/kitchen/orders/42/ready`, { method: 'PATCH' });
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).kitchen_status, 'ready');
    assert.equal((await fetch(`${base}/api/manager/inventory`)).status, 401);
    assert.equal((await fetch(`${base}/api/orders`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/kitchen/orders/42/ready`, { method: 'PATCH', headers: { Origin: 'https://elsewhere.example' } })).status, 403);
});

test('kitchen retrieves in-progress/ready orders with their item quantities', async () => {
    const calls = [];
    const fake = {
        async query(sql, params = []) {
            calls.push({ sql, params });
            if (sql.includes("WHERE kitchen_status = 'in_progress'")) {
                return [{ order_id: 101, kitchen_status: 'in_progress', order_timestamp: '2026-11-02T11:10' }];
            }
            if (sql.includes("WHERE kitchen_status = 'ready'")) {
                return [{ order_id: 100, kitchen_status: 'ready', order_timestamp: '2026-11-02T11:00' }];
            }
            if (sql.includes('FROM order_items')) {
                return [
                    { order_id: 101, name: 'Brown Sugar Milk Tea', category: 'Milk Tea', quantity: 2,
                        size: 'Large', sweetness: 150, temperature: 'Hot', ice: 'No', topping_ids: [], toppings: [] },
                    { order_id: 100, name: 'Taro Milk Tea', category: 'Milk Tea', quantity: 1 }
                ];
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        }
    };
    const result = await getKitchenOrders(fake);
    assert.equal(result.inProgress.length, 1);
    assert.equal(result.ready.length, 1);
    assert.deepEqual(result.inProgress[0].items, [
        { name: 'Brown Sugar Milk Tea', category: 'Milk Tea', quantity: 2, size: 'Large', sweetness: 150, temperature: 'Hot', ice: 'No', toppings: [] }
    ]);
    assert.deepEqual(calls[2].params, [[101, 100]]);
});

// Runs getKitchenOrders with one in-progress order and the given order_items rows.
async function ticket(rows, order = {}) {
    const fake = { async query(sql) {
        if (sql.includes("WHERE kitchen_status = 'in_progress'")) return [{ order_id: 7, employee_id: 1, wait_seconds: 90, ...order }];
        if (sql.includes("WHERE kitchen_status = 'ready'")) return [];
        return rows.map(row => ({ order_id: 7, size: 'Regular', sweetness: 100, ice: 'Regular', topping_ids: [], toppings: [], ...row }));
    } };
    return (await getKitchenOrders(fake)).inProgress[0];
}

test('smoothie tickets omit ice even for orders saved with the old ice preference', async () => {
    const { items } = await ticket([{ menu_item_id: 15, name: 'Mango Smoothie', category: 'Smoothie', quantity: 1, ice: 'Extra' }]);
    assert.equal(items[0].ice, null);
});

test('toppings stay with their own drink and combined topping rows are not repeated', async () => {
    const { items } = await ticket([
        { menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', quantity: 2, topping_ids: [20], toppings: ['Tapioca Pearls'] },
        { menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', quantity: 1, size: 'Large', sweetness: 0, ice: 'No' },
        { menu_item_id: 11, name: 'Strawberry Tea', category: 'Fruit Tea', quantity: 1, topping_ids: [20, 21], toppings: ['Pudding', 'Tapioca Pearls'] },
        { menu_item_id: 20, name: 'Tapioca Pearls', category: 'Topping', quantity: 3 },
        { menu_item_id: 21, name: 'Pudding', category: 'Topping', quantity: 1 }
    ]);
    assert.deepEqual(items.map(item => [item.name, item.quantity, item.toppings]), [
        ['Classic Milk Tea', 2, ['Tapioca Pearls']],
        ['Classic Milk Tea', 1, []],
        ['Strawberry Tea', 1, ['Pudding', 'Tapioca Pearls']]
    ]);
    assert.deepEqual([items[1].size, items[1].sweetness, items[1].ice], ['Large', 0, 'No']);
});

test('toppings from orders saved before customizations still appear on the ticket', async () => {
    const { items } = await ticket([
        { menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', quantity: 1, topping_ids: [20], toppings: ['Tapioca Pearls'] },
        { menu_item_id: 20, name: 'Tapioca Pearls', category: 'Topping', quantity: 2 },
        { menu_item_id: 21, name: 'Pudding', category: 'Topping', quantity: 1 }
    ]);
    assert.deepEqual(items.slice(1), [
        { name: 'Tapioca Pearls', category: 'Topping', quantity: 1 },
        { name: 'Pudding', category: 'Topping', quantity: 1 }
    ]);
});

test('tickets show the order source and wait without exposing the employee ID', async () => {
    for (const [employee_id, source] of [[6, 'kiosk'], [null, 'kiosk'], [2, 'cashier']]) {
        const order = await ticket([], { employee_id });
        assert.equal(order.source, source);
        assert.equal(order.wait_seconds, 90);
        assert.ok(!('employee_id' in order));
    }
});

test('marking ready updates only in-progress orders with a parameterized ID', async () => {
    const calls = [];
    const fake = {
        async query(sql, params) {
            calls.push({ sql, params });
            return [{ order_id: 42, kitchen_status: 'ready', ready_at: '2026-11-02T12:00' }];
        }
    };
    const result = await markKitchenOrderReady(fake, 42);
    assert.equal(result.kitchen_status, 'ready');
    assert.match(calls[0].sql, /WHERE order_id = \$1 AND kitchen_status = 'in_progress'/);
    assert.deepEqual(calls[0].params, [42]);
});

test('double mark-ready returns 409 and unknown orders return 404', async () => {
    for (const [exists, status] of [[true, 409], [false, 404]]) {
        const fake = { async query(sql) { return sql.includes('UPDATE') ? [] : exists ? [{ kitchen_status: 'ready' }] : []; } };
        await assert.rejects(() => markKitchenOrderReady(fake, 42), error => error.status === status);
    }
});

test('kitchen tickets list food by name and quantity without drink options', async () => {
    const fake = { async query(sql) {
        if (sql.includes("WHERE kitchen_status = 'in_progress'")) return [{ order_id: 7, kitchen_status: 'in_progress', order_timestamp: '2026-12-09T12:00' }];
        if (sql.includes("WHERE kitchen_status = 'ready'")) return [];
        if (sql.includes('FROM order_items')) return [{ order_id: 7, name: 'Popcorn Chicken', category: 'Food', quantity: 2,
            size: 'Regular', sweetness: 100, temperature: 'Cold', ice: 'No', topping_ids: [], toppings: [] }];
        throw new Error(`Unexpected SQL: ${sql}`);
    } };
    const { inProgress } = await getKitchenOrders(fake);
    assert.deepEqual(inProgress[0].items, [{ name: 'Popcorn Chicken', category: 'Food', quantity: 2 }]);
});
