const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUi, flush, response } = require('./helpers/ui');
const { buildOrder } = require('../lib/orders');

const menu = [
    { menu_item_id: 30, name: 'Water', category: 'Other', price: '1.00' },
    { menu_item_id: 20, name: 'Boba', category: 'Topping', price: '0.50' }
];

test('checkout keeps water plain and at its menu price even with submitted customizations', () => {
    for (const item of [menu[0], { ...menu[0], name: ' Bottled Water ' }, { ...menu[0], name: 'Spring', category: 'Water' }]) {
        const order = buildOrder([{ menuItemId: 30, quantity: 2, size: 'Large', sweetness: 150,
            temperature: 'Hot', ice: 'Extra', toppings: [20] }], [item, menu[1]]);
        const line = order.lines[0];
        assert.deepEqual([line.size, line.sweetness, line.temperature, line.ice, line.toppings],
            ['Regular', 0, 'Cold', 'No', []]);
        assert.equal(order.totalCents, 200);
        assert.equal(order.sold.has(20), false);
    }
    assert.throws(() => buildOrder([{ menuItemId: 30, quantity: 0 }], menu), /quantity/i);
});

for (const view of ['kiosk', 'cashier']) {
    test(`${view} orders and edits water with quantity only and sends plain water at checkout`, async t => {
        const kiosk = view === 'kiosk';
        const menuUrl = kiosk ? '/api/kiosk/menu' : '/api/menu';
        const orderUrl = kiosk ? '/api/kiosk/orders' : '/api/orders';
        const ui = await createUi({ view, locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === menuUrl) return response(menu);
            if (url === orderUrl) return response({ order_id: 9, total: 2 }, 201);
            if (url === '/api/kiosk/rewards') return response({ signedIn: false, rewards: [] });
            return response({}, 503);
        } });
        t.after(() => ui.dom.window.close());
        ui.window.HTMLElement.prototype.scrollIntoView = () => {};
        ui.run(view);
        await flush();
        const dialog = kiosk ? ui.document.getElementById('kiosk-dialog') : ui.dialog;
        const submit = () => dialog.querySelector('form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        if (kiosk) {
            ui.document.getElementById('kiosk-customer-name').value = 'Test';
            ui.document.getElementById('kiosk-name-form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        }
        const drink = ui.document.querySelector(kiosk ? '.kiosk-add-drink' : '.menu-item');
        if (kiosk) assert.equal(drink.textContent, 'Order');
        drink.click();
        const assertPlain = () => {
            assert.equal(dialog.querySelectorAll('fieldset, select, input[type="radio"], input[type="checkbox"]').length, 0);
            assert.ok(dialog.querySelector('input[aria-label="Quantity"]'));
        };
        assertPlain();
        ui.findButton('+', dialog).click();
        submit();
        if (kiosk) ui.document.getElementById('kiosk-review').click();
        const summary = kiosk ? dialog : ui.document.getElementById('order-lines');
        assert.doesNotMatch(summary.textContent, /sweetness|ice|Cold/);
        ui.findButton('Edit', summary).click();
        assertPlain();
        assert.equal(dialog.querySelector('input[aria-label="Quantity"]').value, '2');
        submit();
        if (kiosk) {
            ui.document.getElementById('kiosk-review').click();
            ui.findButton('Place order', dialog).click();
        } else ui.document.getElementById('checkout').click();
        await flush();
        const sent = JSON.parse(ui.requests.find(request => request.url === orderUrl).options.body);
        assert.deepEqual(sent.lines, [{ menuItemId: 30, quantity: 2, size: 'Regular', sweetness: 0,
            temperature: 'Cold', ice: 'No', toppings: [] }]);
        assert.equal(buildOrder(sent.lines, menu).totalCents, 200);
    });
}
