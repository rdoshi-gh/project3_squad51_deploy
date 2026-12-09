const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUi, flush, response } = require('./helpers/ui');

// Drink options are radio buttons grouped under a legend.
const group = (root, legend) => [...root.querySelectorAll('fieldset')].find(set => set.querySelector('legend')?.textContent === legend);
const option = (root, legend, value) => group(root, legend).querySelector(`input[value="${value}"]`);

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

    test(`${view} leaves the workspace only through Log Out, with no Back to Portal link`, async t => {
        const ui = await createUi({ view });
        t.after(() => ui.dom.window.close());
        assert.equal(ui.document.querySelector('a[href="/"]'), null);
        assert.ok(ui.document.getElementById('logout'));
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
        assert.equal(option(ui.dialog, 'Size', 'Regular').checked, true);
        option(ui.dialog, 'Size', size).click();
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

    assert.match(ui.document.getElementById('order-lines').textContent, /Small · 100% sweetness/);
    assert.match(ui.document.getElementById('order-lines').textContent, /Large · 100% sweetness · Cold · Regular ice · Tapioca Pearls/);
    ui.document.getElementById('checkout').click();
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
        const value = label => group(dialog, label).querySelector('input:checked').value;
        const choose = (label, choice) => option(dialog, label, choice).click();
        const ice = () => group(dialog, 'Ice level');
        for (const temperature of ['Cold', 'Hot']) {
            drink.click();
            assert.equal(value('Sweetness'), '100');
            choose('Sweetness', '150');
            choose('Ice level', temperature === 'Hot' ? 'Extra' : 'No');
            assert.equal(value('Temperature'), 'Cold');
            choose('Temperature', temperature);
            assert.equal(ice().disabled, temperature === 'Hot');
            assert.equal(ice().hidden, temperature === 'Hot');
            submit(dialog.querySelector('form'));
        }

        if (kiosk) ui.document.getElementById('kiosk-review').click();
        const editRoot = kiosk ? dialog : ui.document.getElementById('order-lines');
        const hotLine = [...editRoot.querySelectorAll(kiosk ? '.kiosk-cart-line' : '.order-line')].find(node => node.textContent.includes('Hot'));
        ui.findButton('Edit', hotLine).click();
        assert.equal(value('Temperature'), 'Hot');
        assert.equal(value('Sweetness'), '150');
        assert.equal(ice().hidden, true);
        submit(dialog.querySelector('form'));

        if (kiosk) ui.document.getElementById('kiosk-review').click();
        const summary = kiosk ? dialog : ui.document.getElementById('order-lines');
        assert.match(summary.textContent, /150% sweetness · Cold · No ice/);
        assert.match(summary.textContent, /150% sweetness · Hot/);
        if (kiosk) ui.findButton('Place order', dialog).click();
        else ui.document.getElementById('checkout').click();
        await flush();
        const sent = JSON.parse(ui.requests.find(request => request.url === orderUrl).options.body);
        assert.deepEqual(sent.lines.map(({ temperature, sweetness, ice, quantity }) => [temperature, sweetness, ice, quantity]), [
            ['Cold', 150, 'No', 1], ['Hot', 150, 'No', 1]
        ]);
    });
}

for (const view of ['kiosk', 'cashier']) {
    test(`${view} lists food in its own category and adds it with only a quantity`, async t => {
        const kiosk = view === 'kiosk';
        const menuUrl = kiosk ? '/api/kiosk/menu' : '/api/menu';
        const orderUrl = kiosk ? '/api/kiosk/orders' : '/api/orders';
        const ui = await createUi({ view, locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === menuUrl) return response([
                { menu_item_id: 1, name: 'Milk Tea', category: 'Milk Tea', price: '5.00' },
                { menu_item_id: 2, name: 'Boba', category: 'Topping', price: '0.75' },
                { menu_item_id: 3, name: 'Popcorn Chicken', category: 'Food', price: '5.75' }
            ]);
            if (url === orderUrl) return response({ order_id: 9, total: 11.5 }, 201);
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
        const categories = ui.document.getElementById(kiosk ? 'kiosk-categories' : 'categories');
        assert.ok([...categories.querySelectorAll('button')].some(node => node.textContent === 'Food'));
        const names = () => [...ui.document.querySelectorAll(kiosk ? '.kiosk-drink-card h3' : '.menu-item strong')].map(node => node.textContent);
        if (kiosk) assert.deepEqual(names(), ['Milk Tea'], 'All drinks leaves food out');
        ui.findButton('Food', categories).click();
        assert.deepEqual(names(), ['Popcorn Chicken']);

        ui.document.querySelector(kiosk ? '.kiosk-add-drink' : '.menu-item').click();
        assert.equal(dialog.querySelectorAll('fieldset').length, 0, 'no size, sweetness, ice, or topping choices');
        const [, plus] = dialog.querySelectorAll('.stepper-button');
        plus.click();
        assert.match(dialog.textContent, /\$11\.50/);
        submit(dialog.querySelector('form'));

        if (kiosk) { ui.document.getElementById('kiosk-review').click(); ui.findButton('Place order', dialog).click(); }
        else ui.document.getElementById('checkout').click();
        await flush();
        const sent = JSON.parse(ui.requests.find(request => request.url === orderUrl).options.body);
        assert.deepEqual(sent.lines, [{ menuItemId: 3, quantity: 2, size: 'Regular', sweetness: 100, temperature: 'Cold', ice: 'No', toppings: [] }]);
    });
}

test('kiosk shows a cup icon for new drinks and failed images, and confirms an added drink', async t => {
    const menu = [
        { menu_item_id: 15, name: 'Renamed Smoothie', category: 'Smoothie', price: '5.00' },
        { menu_item_id: 50, name: 'New Drink', category: 'Fruit Tea', price: '4.00' },
        { menu_item_id: 20, name: 'Tapioca Pearls', category: 'Topping', price: '0.75' }
    ];
    const ui = await createUi({ view: 'kiosk', locals: { customer: null, googleEnabled: false, signinError: '' },
        fetch: async url => url === '/api/kiosk/menu' ? response(menu) : response({}, 503) });
    t.after(() => ui.dom.window.close());
    ui.window.HTMLElement.prototype.scrollIntoView = () => {};
    let animationCount = 0;
    ui.document.querySelector('.kiosk-cart-icon').animate = () => { animationCount++; return { cancel() {} }; };
    ui.run('kiosk');
    await flush();

    const [withPhoto, newDrink] = ui.document.querySelectorAll('.kiosk-drink-art');
    assert.equal(newDrink.querySelector('img'), null);
    assert.equal(newDrink.querySelector('.kiosk-drink-placeholder').hidden, false);
    const photo = withPhoto.querySelector('img');
    assert.equal(photo.getAttribute('src'), '/static/drinks/15.webp');
    photo.dispatchEvent(new ui.window.Event('error'));
    assert.equal(withPhoto.querySelector('img'), null);
    assert.equal(withPhoto.querySelector('.kiosk-drink-placeholder').hidden, false);
    ui.document.getElementById('kiosk-sort').dispatchEvent(new ui.window.Event('change'));
    const loadedPhoto = ui.document.querySelector('.kiosk-drink-art img');
    loadedPhoto.dispatchEvent(new ui.window.Event('load'));
    assert.equal(loadedPhoto.previousElementSibling.hidden, true);

    ui.document.getElementById('kiosk-customer-name').value = 'Test';
    ui.document.getElementById('kiosk-name-form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
    const dialog = ui.document.getElementById('kiosk-dialog');
    const drink = ui.document.querySelector('.kiosk-add-drink');
    const orderHint = ui.document.getElementById('kiosk-cart-hint');
    drink.click();
    assert.equal(ui.document.activeElement, dialog.querySelector('h2'));
    assert.equal(dialog.querySelectorAll('select').length, 0);
    assert.deepEqual([...group(dialog, 'Drink size').querySelectorAll('.choice small')].map(price => price.textContent), ['$4.00', '$5.00', '$6.25']);
    option(dialog, 'Drink size', 'Large').click();
    const quantity = dialog.querySelector('.kiosk-customize-footer .stepper');
    assert.equal(quantity.querySelector('[aria-label="Decrease quantity"]').disabled, true);
    ui.findButton('+', quantity).click();
    assert.equal(quantity.querySelector('input').value, '2');
    dialog.querySelector('input[type="checkbox"]').click();
    const subtotal = dialog.querySelector('.kiosk-customize-footer [role="status"]');
    assert.equal(subtotal.getAttribute('aria-atomic'), 'true');
    assert.equal(subtotal.textContent, 'Item subtotal $14.00');
    assert.equal(dialog.querySelector('button[type="submit"] .kiosk-add-price').textContent, '$14.00');
    dialog.querySelector('button[type="submit"]').click();
    assert.equal(orderHint.textContent, 'Added to order');
    assert.equal(ui.document.getElementById('kiosk-cart-count').textContent, '2');
    assert.equal(animationCount, 1);

    ui.window.matchMedia = () => ({ matches: true });
    drink.click();
    dialog.querySelector('button[type="submit"]').click();
    assert.equal(orderHint.textContent, 'Added to order');
    assert.equal(ui.document.getElementById('kiosk-cart-count').textContent, '3');
    assert.equal(animationCount, 1, 'reduced motion keeps the text confirmation and skips the pulse');
});

for (const view of ['kiosk', 'cashier']) {
    test(`${view} hides temperature and ice choices for blended smoothies`, async t => {
        const kiosk = view === 'kiosk';
        const menu = [{ menu_item_id: 15, name: 'Mango Smoothie', category: 'Smoothie', price: '6.50' }];
        const menuUrl = kiosk ? '/api/kiosk/menu' : '/api/menu';
        const orderUrl = kiosk ? '/api/kiosk/orders' : '/api/orders';
        const ui = await createUi({ view, locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === menuUrl) return response(menu);
            if (url === orderUrl) return response({ order_id: 9, total: 6.50 }, 201);
            return response({}, 503);
        } });
        t.after(() => ui.dom.window.close());
        ui.window.HTMLElement.prototype.scrollIntoView = () => {};
        ui.run(view);
        await flush();
        if (kiosk) {
            ui.document.getElementById('kiosk-customer-name').value = 'Test';
            ui.document.getElementById('kiosk-name-form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        }
        const dialog = kiosk ? ui.document.getElementById('kiosk-dialog') : ui.dialog;
        ui.document.querySelector(kiosk ? '.kiosk-add-drink' : '.menu-item').click();
        assert.equal(group(dialog, 'Temperature'), undefined);
        const ice = group(dialog, 'Ice level');
        assert.equal(ice.hidden, true);
        assert.equal(ice.disabled, true);
        if (kiosk) dialog.querySelector('button[type="submit"]').click();
        else ui.findButton('Add to Order', dialog).click();
        if (kiosk) ui.document.getElementById('kiosk-review').click();
        const summary = kiosk ? dialog.querySelector('.kiosk-cart-line') : ui.document.querySelector('.order-line');
        assert.doesNotMatch(summary.textContent, /ice/i);
        if (kiosk) ui.findButton('Place order', dialog).click();
        else ui.document.getElementById('checkout').click();
        await flush();
        const sent = JSON.parse(ui.requests.find(request => request.url === orderUrl).options.body);
        assert.equal(sent.lines[0].temperature, 'Cold');
        assert.equal(sent.lines[0].ice, 'No');
    });
}

for (const [customer, points] of [['guest', {}], ['rewards member', { points: 15, pointsEarned: 5, pointsRedeemed: 0 }]]) {
    test(`kiosk returns to the welcome screen after a ${customer} closes the confirmation`, async t => {
        let attempts = 0;
        const ui = await createUi({ view: 'kiosk', locals: { customer: null, googleEnabled: false, signinError: '' }, fetch: async url => {
            if (url === '/api/kiosk/menu') return response([{ menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', price: '5.00' }]);
            if (url === '/api/kiosk/rewards') return response({ signedIn: false, points: null, rewards: [] });
            if (url === '/api/kiosk/orders') {
                if (++attempts === 1 && customer === 'guest') return response({ error: 'Please try again.' }, 503);
                return response({ order_id: 9, total: 5, ...points }, 201);
            }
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
        if (customer === 'guest') {
            assert.match(dialog.querySelector('[role="alert"]').textContent, /Please try again/);
            assert.equal(dialog.querySelector('.kiosk-celebration'), null);
            ui.findButton('Place order', dialog).click();
            await flush();
        }
        assert.equal(dialog.querySelector('h2').textContent, 'Order placed');
        assert.match(dialog.textContent, /Order #9/);
        assert.equal(dialog.querySelector('.kiosk-celebration').getAttribute('aria-hidden'), 'true');
        assert.ok(ui.findButton('Start a new order', dialog));
        assert.deepEqual(ui.navigation, [], 'the confirmation stays open until it is closed');
        // Escape and the Start a new order button both close the dialog.
        if (customer === 'guest') dialog.close();
        else ui.findButton('Start a new order', dialog).click();
        assert.deepEqual(ui.navigation, [{ method: 'assign', url: '/kiosk' }]);
    });
}

test('cashier drink options use one-tap buttons, show size prices, and fit in two columns', async t => {
    const menu = [{ menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', price: '5.00' }];
    const ui = await createUi({ fetch: async () => response(menu) });
    t.after(() => ui.dom.window.close());
    ui.run('cashier');
    await flush();
    ui.document.querySelector('.menu-item').click();
    assert.equal(ui.dialog.querySelectorAll('select').length, 0, 'no dropdowns in the drink options');
    assert.equal(ui.dialog.querySelectorAll('.drink-options-column').length, 2);
    assert.deepEqual([...group(ui.dialog, 'Size').querySelectorAll('.choice')].map(choice => choice.textContent), ['Small$4.00', 'Regular$5.00', 'Large$6.25']);
    for (const legend of ['Size', 'Sweetness', 'Temperature', 'Ice level']) {
        const inputs = [...group(ui.dialog, legend).querySelectorAll('input')];
        assert.ok(inputs.every(input => input.type === 'radio' && input.name === inputs[0].name), `${legend} is one radio group`);
        assert.equal(inputs.filter(input => input.checked).length, 1, `${legend} has one choice selected`);
    }
    const price = () => ui.dialog.querySelector('.drink-options-footer strong').textContent;
    const minus = ui.findButton('−'), plus = ui.findButton('+');
    assert.equal(minus.disabled, true, 'quantity cannot go below 1');
    plus.click(); plus.click();
    assert.equal(ui.dialog.querySelector('.stepper input').value, '3');
    assert.equal(price(), 'Item Total: $15.00');
    option(ui.dialog, 'Size', 'Large').click();
    ui.dialog.querySelector('form').dispatchEvent(new ui.window.Event('input', { bubbles: true }));
    assert.equal(price(), 'Item Total: $18.75');
    minus.click();
    assert.equal(price(), 'Item Total: $12.50');
    ui.findButton('Add to Order').click();
    assert.equal(ui.document.getElementById('order-total').textContent, '$12.50');
});

test('cashier order lines change quantity with large buttons, keep focus, and support undo', async t => {
    const menu = [{ menu_item_id: 1, name: 'Classic Milk Tea', category: 'Milk Tea', price: '5.00' }];
    const ui = await createUi({ fetch: async () => response(menu) });
    t.after(() => ui.dom.window.close());
    ui.run('cashier');
    await flush();
    ui.document.querySelector('.menu-item').click();
    ui.findButton('Add to Order').click();
    const lines = ui.document.getElementById('order-lines');
    const total = () => ui.document.getElementById('order-total').textContent;
    const button = label => lines.querySelector(`[aria-label="${label} quantity of Classic Milk Tea"]`);
    assert.equal(button('Decrease').disabled, true);
    button('Increase').click();
    button('Increase').click();
    assert.equal(lines.querySelector('.stepper input').value, '3');
    assert.equal(total(), '$15.00');
    assert.equal(ui.document.activeElement, button('Increase'), 'focus stays on the same button after redrawing');
    button('Decrease').click();
    button('Decrease').click();
    assert.equal(total(), '$5.00');
    assert.equal(ui.document.activeElement, button('Increase'), 'focus moves to + once − is disabled');
    ui.document.getElementById('undo').click();
    assert.equal(total(), '$10.00');
});
