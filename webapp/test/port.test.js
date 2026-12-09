const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dateRange, number, text } = require('../lib/validation');
const { buildOrder, saveOrder } = require('../lib/orders');
const { getReport } = require('../lib/reports');
const { createApp } = require('../application');
const { Script } = require('node:vm');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

test('all browser entry points parse before being served', () => {
    const directory = path.join(__dirname, '../public/static');
    for (const file of readdirSync(directory).filter(file => file.endsWith('.js'))) {
        assert.doesNotThrow(() => new Script(readFileSync(path.join(directory, file), 'utf8'), { filename: file }));
    }
});

test('usage date shortcuts count inclusively from the latest sale across month/year boundaries', () => {
    const scope = { window: {}, document: { getElementById: () => null } };
    new Script(readFileSync(path.join(__dirname, '../public/static/common.js'), 'utf8')).runInNewContext(scope);
    const range = { first: '2025-01-01', last: '2026-01-03' };
    const preset = scope.window.POS.presetDates;
    assert.equal(preset(range, 7).start, '2025-12-28');
    assert.equal(preset(range, 30).start, '2025-12-05');
    assert.equal(preset(range, null).start, '2025-01-01');
    assert.equal(preset(range, null).end, '2026-01-03');
});

test('deployment entry point exports Express and static URLs map to public files', () => {
    assert.match(readFileSync(path.join(__dirname, '../index.js'), 'utf8'), /require\('express'\)/);
    const app = require('../index');
    assert.equal(typeof app, 'function');
    assert.equal(typeof app.handle, 'function');
    for (const asset of ['style.css', 'common.js', 'login.js', 'manager.js', 'cashier.js', 'kiosk.js']) {
        assert.ok(readFileSync(path.join(__dirname, '../public/static', asset)).length);
    }
});

test('dates reject impossible/reversed dates and include the entire last day', () => {
    assert.deepEqual(dateRange('2026-10-01', '2026-10-01'), ['2026-10-01', '2026-10-01']);
    for (const dates of [['2026-02-30', '2026-03-01'], ['2026-10-02', '2026-10-01'], ['', '2026-10-01']]) {
        assert.throws(() => dateRange(...dates));
    }
});

test('numeric and text validation reject blank, non-finite, negative, and missing values', () => {
    for (const value of ['', null, true, Infinity, 'NaN', -1]) assert.throws(() => number(value, 'Quantity'));
    assert.equal(number('0', 'Quantity'), 0);
    assert.throws(() => text('   ', 'Name'));
});

const menu = [
    { menu_item_id: 1, name: 'Milk tea', category: 'Milk Tea', price: '5.25' },
    { menu_item_id: 2, name: 'Boba', category: 'Topping', price: '0.50' }
];

test('cashier totals use database prices and count toppings for each drink', () => {
    const result = buildOrder([{ menuItemId: 1, quantity: 2, sweetness: 50, ice: 'Light', toppings: [2] }], menu);
    assert.equal(result.totalCents, 1150);
    assert.equal(result.sold.get(1), 2);
    assert.equal(result.sold.get(2), 2);
    assert.throws(() => buildOrder([], menu));
    assert.throws(() => buildOrder([null], menu));
    assert.throws(() => buildOrder([{ menuItemId: 99, quantity: 1 }], menu));
    assert.throws(() => buildOrder([{ menuItemId: 1, quantity: -1 }], menu));
    assert.throws(() => buildOrder([{ menuItemId: 1, quantity: 1, toppings: [1] }], menu));
});

test('food items use the menu price with no drink options, toppings, or cup', () => {
    const foodMenu = [...menu, { menu_item_id: 3, name: 'Popcorn Chicken', category: 'Food', price: '5.75' }];
    const result = buildOrder([{ menuItemId: 3, quantity: 2, size: 'Large', sweetness: 50, temperature: 'Hot', ice: 'Extra' }], foodMenu);
    assert.equal(result.totalCents, 1150, 'size does not change the food price');
    const [line] = result.lines;
    assert.deepEqual([line.size, line.sweetness, line.temperature, line.ice, line.toppings], ['Regular', 100, 'Cold', 'No', []]);
    assert.equal(line.food, true);
    assert.throws(() => buildOrder([{ menuItemId: 3, quantity: 1, toppings: [2] }], foodMenu), /drinks/);
});

test('saving a food order deducts its recipe but never a cup', async () => {
    const foodMenu = [{ menu_item_id: 3, name: 'Popcorn Chicken', category: 'Food', price: '5.75', is_active: true }];
    const calls = [];
    const client = { query: async (sql, values) => {
        calls.push({ sql, values });
        if (sql.includes('FROM menu_items')) return { rows: foodMenu };
        if (sql.includes('FROM recipes')) return { rows: [{ menu_item_id: 3, inventory_item_id: 40, quantity_required: '0.35', ingredient_name: 'Popcorn Chicken (frozen)' }] };
        if (sql.includes("ILIKE '%cup%'")) return { rows: [] };
        if (sql.includes('FROM inventory_items')) return { rows: [{ inventory_item_id: 40, name: 'Popcorn Chicken (frozen)', unit: 'lbs', quantity: '10' }] };
        if (sql.includes('INSERT INTO customer_orders')) return { rows: [{ order_id: 10, order_timestamp: '2026-12-09T12:00:00' }] };
        return { rows: [] };
    } };
    const result = await saveOrder({ nextId: async () => 10, transaction: fn => fn(client) }, 1, [{ menuItemId: 3, quantity: 2 }]);
    assert.equal(result.total, 11.5);
    const updates = calls.filter(call => call.sql.includes('UPDATE inventory_items'));
    assert.deepEqual(updates.map(call => call.values), [[0.7, 40]]);
});

test('checkout accepts up to 150% sweetness, defaults to cold, and saves hot drinks without ice', () => {
    const orderItem = { menuItemId: 1, quantity: 1 };
    const order = buildOrder([orderItem, { ...orderItem, temperature: 'Hot', sweetness: 150, ice: 'Extra' }], menu);
    assert.deepEqual(order.lines.map(({ temperature, sweetness, ice }) => [temperature, sweetness, ice]), [
        ['Cold', 100, 'Regular'], ['Hot', 150, 'No']
    ]);
    assert.equal(order.totalCents, 1050);
    assert.throws(() => buildOrder([{ ...orderItem, sweetness: 151 }], menu), /sweetness/i);
    assert.throws(() => buildOrder([{ ...orderItem, temperature: 'Warm' }], menu), /temperature/i);
});

test('a smoothie is cold and has no adjustable ice level', () => {
    const smoothie = [{ menu_item_id: 15, name: 'Mango Smoothie', category: ' Smoothie ', price: '6.50' }];
    const order = buildOrder([{ menuItemId: 15, quantity: 1, ice: 'Extra' }], smoothie);
    assert.equal(order.lines[0].temperature, 'Cold');
    assert.equal(order.lines[0].ice, 'No');
    assert.equal(order.totalCents, 650);
    assert.throws(() => buildOrder([{ menuItemId: 15, quantity: 1, temperature: 'Hot' }], smoothie), /smoothies are served cold/i);
});

test('restock report excludes equal/above thresholds and preserves item units', async () => {
    const db = { query: async (sql) => {
        assert.match(sql, /quantity\s*<\s*reorder_level/);
        assert.doesNotMatch(sql, /quantity\s*<=/);
        return [{ name: 'Aloe', quantity: '9', unit: 'tubs', reorder_level: '10', amount_needed: '1' }];
    } };
    const report = await getReport(db, 'restock');
    assert.equal(report.rows[0][4], 1);
    assert.equal(report.rows[0][2], 'tubs');
    assert.equal(report.metrics[0].value, 1);
});

test('daily report computes the weighted average and uses exclusive next-day SQL boundary', async () => {
    const db = { query: async (sql, params) => {
        assert.match(sql, /<.*interval '1 day'/s);
        assert.deepEqual(params, ['2026-10-01', '2026-10-02']);
        return [{ day: '2026-10-01', orders: '2', revenue: '10' }, { day: '2026-10-02', orders: '1', revenue: '20' }];
    } };
    const report = await getReport(db, 'daily', '2026-10-01', '2026-10-02');
    assert.equal(report.metrics.find(metric => metric.label === 'Average order').value, '$10.00');
    assert.equal(report.chart.points.length, 2);
});

test('inventory reports ignore invalid historical date settings; unknown reports fail', async () => {
    const db = { query: async () => [] };
    assert.equal((await getReport(db, 'inventory', 'invalid', 'invalid')).rows.length, 0);
    assert.equal((await getReport(db, 'restock')).rows.length, 0);
    await assert.rejects(getReport(db, 'not-a-report'));
});

function orderDb(stock) {
    const calls = [];
    const client = { query: async (sql, values) => {
        calls.push({ sql, values });
        if (sql.includes('FROM menu_items')) return { rows: menu };
        if (sql.includes('FROM recipes')) return { rows: [{ inventory_item_id: 3, needed: '2' }] };
        if (sql.includes('FROM inventory_items')) return { rows: [{ inventory_item_id: 3, name: 'Milk', unit: 'gal', quantity: String(stock) }] };
        if (sql.includes('INSERT INTO customer_orders')) return { rows: [{ order_id: 10, order_timestamp: '2026-10-01T12:00:00' }] };
        return { rows: [] };
    } };
    return { calls, nextId: async () => 10, transaction: async (fn) => fn(client) };
}

test('orders reject insufficient stock before inserting any order rows', async () => {
    const db = orderDb(1);
    await assert.rejects(saveOrder(db, 1, [{ menuItemId: 1, quantity: 1 }]), /inventory/i);
    assert.equal(db.calls.some(call => call.sql.includes('INSERT')), false);
});

test('successful orders insert header/items and decrement inventory inside a transaction', async () => {
    const db = orderDb(5);
    const result = await saveOrder(db, 1, [{ menuItemId: 1, quantity: 2, toppings: [2] }]);
    assert.equal(result.total, 11.5);
    assert.ok(db.calls.some(call => call.sql.includes('FOR UPDATE')));
    assert.equal(db.calls.filter(call => call.sql.includes('INSERT INTO order_items')).length, 2);
    assert.ok(db.calls.some(call => call.sql.includes('UPDATE inventory_items')));
});

test('portal renders offline; manager APIs require a manager session', async (t) => {
    const app = createApp({ db: { query: async () => { throw new Error('offline'); } }, secret: 'test-only-secret-that-is-long-enough' });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.match(await (await fetch(base)).text(), /Popping POS.*Team 51/s);
    assert.equal((await fetch(`${base}/api/manager/inventory`)).status, 401);
    assert.equal((await fetch(`${base}/manager/login`)).status, 200);
});


test('customer kiosk is public and can submit orders without an employee session', async (t) => {
    const db = orderDb(5);
    const app = createApp({ db, secret: 'test-only-secret-that-is-long-enough' });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(`${base}/kiosk`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Find Your Drink/);
    const response = await fetch(`${base}/api/kiosk/orders`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines: [{ menuItemId: 1, quantity: 1, sweetness: 75, ice: 'Regular', toppings: [] }] })
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.order_id, 10);
    assert.equal(result.total, 5.25);
    const insert = db.calls.find(call => call.sql.includes('INSERT INTO customer_orders'));
    assert.equal(insert.values[1], 6, 'kiosk orders use the dedicated kiosk employee from the current app');
});
