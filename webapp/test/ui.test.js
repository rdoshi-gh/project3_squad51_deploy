const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUi, flush, response } = require('./helpers/ui');

for (const view of ['manager', 'cashier']) {
    test(`${view} confirms logout and replaces the workspace with the role picker`, async t => {
        const ui = await createUi({ view, fetch: async () => response({ ok: true, location: '/' }) });
        t.after(() => ui.dom.window.close());
        ui.document.getElementById('logout').click();
        assert.equal(ui.dialog.open, true);
        assert.equal(ui.requests.length, 0, 'opening the confirmation does not sign out');
        ui.findButton('Log Out').click();
        await flush();
        assert.equal(ui.requests[0].url, '/api/logout');
        assert.equal(ui.requests[0].options.method, 'POST');
        assert.deepEqual(ui.navigation, [{ method: 'replace', url: '/' }]);
        assert.equal(ui.dialog.open, false);
    });
}

test('cancelling logout keeps the workspace and sends no logout request', async t => {
    const ui = await createUi();
    t.after(() => ui.dom.window.close());
    ui.document.getElementById('logout').click();
    ui.findButton('Cancel').click();
    await flush();
    assert.equal(ui.dialog.open, false);
    assert.equal(ui.requests.length, 0);
    assert.equal(ui.navigation.length, 0);
});

test('failed logout remains visible and can be retried', async t => {
    let attempts = 0;
    const ui = await createUi({ fetch: async () => ++attempts === 1 ? response({ error: 'Please try again.' }, 503) : response({ ok: true, location: '/' }) });
    t.after(() => ui.dom.window.close());
    ui.document.getElementById('logout').click();
    ui.findButton('Log Out').click();
    await flush();
    assert.equal(ui.dialog.open, true);
    assert.match(ui.dialog.textContent, /Please try again/);
    assert.equal(ui.navigation.length, 0);
    assert.equal(ui.findButton('Log Out').disabled, false);
    ui.findButton('Log Out').click();
    await flush();
    assert.deepEqual(ui.navigation, [{ method: 'replace', url: '/' }]);
});

test('logout confirmation has one Cancel control and its primary action', async t => {
    const ui = await createUi();
    t.after(() => ui.dom.window.close());
    ui.document.getElementById('logout').click();
    assert.deepEqual([...ui.dialog.querySelectorAll('button')].map(control => control.textContent), ['Cancel', 'Log Out']);
    ui.findButton('Cancel').click();
    assert.equal(ui.dialog.open, false);
});

test('read-only profile dialogs retain a single Close control', async t => {
    const ui = await createUi();
    t.after(() => ui.dom.window.close());
    ui.document.getElementById('profile').click();
    assert.deepEqual([...ui.dialog.querySelectorAll('button')].map(control => control.textContent), ['Close']);
    ui.findButton('Close').click();
    assert.equal(ui.dialog.open, false);
});

test('cashier sizes change the price, stay on separate lines, and are sent at checkout', async t => {
    const menu = [
        { menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', price: '5.26' },
        { menu_item_id: 20, name: 'Tapioca Pearls', category: 'Topping', price: '0.75' }
    ];
    const ui = await createUi({ fetch: async url => url === '/api/menu' ? response(menu) : response({ order_id: 9, total: 18.85 }, 201) });
    t.after(() => ui.dom.window.close());
    ui.run('cashier');
    await flush();
    const total = () => ui.document.getElementById('order-total').textContent;
    function add(size, topping = false) {
        ui.document.querySelector('.menu-item').click();
        const sizes = [...ui.dialog.querySelectorAll('select')].find(control => [...control.options].some(option => option.value === 'Large'));
        assert.equal(sizes.value, 'Regular');
        sizes.value = size;
        if (topping) ui.dialog.querySelector('input[type="checkbox"]').checked = true;
        ui.dialog.querySelector('form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
    }
    add('Small');
    assert.equal(total(), '$4.21');
    add('Large', true);
    // Toppings cost the same for every size: $4.21 + ($6.57 + $0.75).
    assert.equal(total(), '$11.53');
    add('Large', true);
    assert.equal(ui.document.querySelectorAll('.order-line').length, 2, 'only matching sizes are combined');
    assert.equal(total(), '$18.85');

    ui.document.getElementById('checkout').click();
    assert.match(ui.dialog.textContent, /Small · 100% sweetness/);
    assert.match(ui.dialog.textContent, /Large · 100% sweetness · Cold · Regular ice · Tapioca Pearls/);
    ui.findButton('Complete Order').click();
    await flush();
    const sent = JSON.parse(ui.requests.find(request => request.url === '/api/orders').options.body);
    assert.deepEqual(sent.lines.map(line => [line.size, line.quantity]), [['Small', 1], ['Large', 2]]);
    // The server must reach the same total that the cashier saw.
    const { buildOrder } = require('../lib/orders');
    assert.equal(buildOrder(sent.lines, menu).totalCents, 1885);
});

for (const view of ['kiosk', 'cashier']) {
    test(`${view} keeps hot and cold drinks separate and sends 150% sweetness at checkout`, async t => {
        const kiosk = view === 'kiosk';
        const menuUrl = kiosk ? '/api/kiosk/menu' : '/api/menu';
        const orderUrl = kiosk ? '/api/kiosk/orders' : '/api/orders';
        const ui = await createUi({ view, locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === menuUrl) return response([{ menu_item_id: 1, name: 'Milk Tea', category: 'Milk Tea', price: '5.00' }]);
            if (url === orderUrl) return response({ order_id: 9, total: 10 }, 201);
            if (url === '/api/kiosk/rewards') return response({ signedIn: false, rewards: [] });
            return response({ error: 'Unavailable' }, 503);
        } });
        t.after(() => ui.dom.window.close());
        ui.window.HTMLElement.prototype.scrollIntoView = () => {};
        ui.run(view);
        await flush();
        const dialog = kiosk ? ui.document.getElementById('kiosk-dialog') : ui.dialog;
        const submit = form => form.dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        if (kiosk) {
            ui.document.getElementById('kiosk-customer-name').value = 'Test';
            submit(ui.document.getElementById('kiosk-name-form'));
        }
        const drink = ui.document.querySelector(kiosk ? '.kiosk-add-drink' : '.menu-item');
        const field = label => [...dialog.querySelectorAll('label')].find(node => node.textContent === label).control;
        for (const temperature of ['Cold', 'Hot']) {
            drink.click();
            assert.equal(field('Sweetness').value, '100');
            assert.ok([...field('Sweetness').options].some(option => option.value === '125'));
            field('Sweetness').value = '150';
            field('Ice level').value = temperature === 'Hot' ? 'Extra' : 'No';
            assert.equal(field('Temperature').value, 'Cold');
            field('Temperature').value = temperature;
            field('Temperature').dispatchEvent(new ui.window.Event('change'));
            assert.equal(field('Ice level').disabled, temperature === 'Hot');
            assert.equal(field('Ice level').parentElement.hidden, temperature === 'Hot');
            submit(dialog.querySelector('form'));
        }

        if (kiosk) ui.document.getElementById('kiosk-review').click();
        const editRoot = kiosk ? dialog : ui.document.getElementById('order-lines');
        const hotLine = [...editRoot.querySelectorAll(kiosk ? '.kiosk-cart-line' : '.order-line')].find(node => node.textContent.includes('Hot'));
        ui.findButton('Edit', hotLine).click();
        assert.equal(field('Temperature').value, 'Hot');
        assert.equal(field('Sweetness').value, '150');
        assert.equal(field('Ice level').parentElement.hidden, true);
        submit(dialog.querySelector('form'));

        ui.document.getElementById(kiosk ? 'kiosk-review' : 'checkout').click();
        assert.match(dialog.textContent, /150% sweetness · Cold · No ice/);
        assert.match(dialog.textContent, /150% sweetness · Hot/);
        ui.findButton(kiosk ? 'Place order' : 'Complete Order', dialog).click();
        await flush();
        const sent = JSON.parse(ui.requests.find(request => request.url === orderUrl).options.body);
        assert.deepEqual(sent.lines.map(({ temperature, sweetness, ice, quantity }) => [temperature, sweetness, ice, quantity]), [
            ['Cold', 150, 'No', 1], ['Hot', 150, 'No', 1]
        ]);
    });
}

for (const [customer, points] of [['guest', {}], ['rewards member', { points: 15, pointsEarned: 5, pointsRedeemed: 0 }]]) {
    test(`kiosk returns to the welcome screen after a ${customer} closes the confirmation`, async t => {
        const ui = await createUi({ view: 'kiosk', locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === '/api/kiosk/menu') return response([{ menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', price: '5.00' }]);
            if (url === '/api/kiosk/rewards') return response({ signedIn: false, points: null, rewards: [] });
            if (url === '/api/kiosk/orders') return response({ order_id: 9, total: 5, ...points }, 201);
            return response({ error: 'Unavailable' }, 503);
        } });
        t.after(() => ui.dom.window.close());
        ui.window.HTMLElement.prototype.scrollIntoView = () => {};
        ui.run('kiosk');
        await flush();
        const dialog = ui.document.getElementById('kiosk-dialog');
        const submit = form => form.dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        ui.document.getElementById('kiosk-customer-name').value = 'Rev';
        submit(ui.document.getElementById('kiosk-name-form'));
        ui.document.querySelector('.kiosk-add-drink').click();
        submit(dialog.querySelector('form'));
        ui.document.getElementById('kiosk-review').click();
        ui.findButton('Keep browsing', dialog).click();
        assert.deepEqual(ui.navigation, [], 'closing other windows keeps the order');

        ui.document.getElementById('kiosk-review').click();
        ui.findButton('Place order', dialog).click();
        await flush();
        assert.ok(ui.findButton('Start a new order', dialog));
        assert.deepEqual(ui.navigation, [], 'the confirmation stays open until it is closed');
        // Escape and the Start a new order button both close the dialog.
        if (customer === 'guest') dialog.close();
        else ui.findButton('Start a new order', dialog).click();
        assert.deepEqual(ui.navigation, [{ method: 'assign', url: '/kiosk' }]);
    });
}
