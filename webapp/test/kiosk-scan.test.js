const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createApp } = require('../application');
const { createUi, flush, response } = require('./helpers/ui');

test('only the explicit kiosk scan URL opens the ordering screen without signing in', async t => {
    const app = createApp({ db: { query: async () => assert.fail('Opening the scan must not access team records') }, secret: 'test-only-secret-that-is-long-enough', env: {} });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [url, scan] of [['/kiosk', false], ['/kiosk?scan=1', true], ['/kiosk?scan=0', false]]) {
        const page = await fetch(base + url);
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('set-cookie'), null);
        const dom = new JSDOM(await page.text());
        try {
            const d = dom.window.document;
            assert.equal(d.getElementById('kiosk-welcome-screen').hidden, scan);
            for (const id of ['kiosk-order-screen', 'kiosk-cart-bar', 'kiosk-order-badge']) assert.equal(d.getElementById(id).hidden, !scan);
        } finally { dom.window.close(); }
    }
});

for (const scanMode of [false, true]) {
    test(`${scanMode ? 'scan' : 'normal'} kiosk entry preserves checkout and returns to the welcome URL`, async t => {
        const ui = await createUi({ view: 'kiosk', locals: { customer: null, googleEnabled: false, signinError: '', scanMode }, fetch: async url => {
            if (url === '/api/kiosk/menu') return response([{ menu_item_id: 1, name: 'Milk Tea', category: 'Tea', price: '5.00' }]);
            if (url === '/api/kiosk/rewards') return response({ signedIn: false, points: 0, rewards: [] });
            if (url === '/api/kiosk/weather') return response({}, 503);
            if (url === '/api/kiosk/orders') return response({ order_id: 42, total: 5 }, 201);
            assert.fail(`Unexpected request ${url}`);
        } });
        t.after(() => ui.dom.window.close());
        ui.run('kiosk'); await flush();
        assert.equal(ui.requests.some(r => r.options?.method === 'POST'), false, 'opening the menu never submits an order');
        if (!scanMode) {
            assert.equal(ui.document.getElementById('kiosk-order-screen').hidden, true);
            ui.document.getElementById('kiosk-customer-name').value = 'Test Guest';
            ui.document.getElementById('kiosk-name-form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        }
        assert.equal(ui.document.getElementById('kiosk-order-screen').hidden, false);
        ui.document.querySelector('.kiosk-add-drink').click();
        const dialog = ui.document.getElementById('kiosk-dialog');
        dialog.querySelector('form').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
        ui.document.getElementById('kiosk-review').click();
        ui.findButton('Place order', dialog).click(); await flush();
        const order = ui.requests.find(r => r.url === '/api/kiosk/orders');
        assert.equal(JSON.parse(order.options.body).customerName, scanMode ? 'Boba fan' : 'Test Guest');
        assert.equal(JSON.parse(order.options.body).lines.length, 1);
        ui.findButton('Start a new order', dialog).click();
        assert.deepEqual(ui.navigation, [{ method: 'assign', url: '/kiosk' }]);
    });
}
