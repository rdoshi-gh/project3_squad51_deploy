const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTranslator } = require('../lib/translation');
const { JSDOM } = require('jsdom');
const ejs = require('ejs');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createApp } = require('../application');

function request(handler, texts, target = 'es', ip = 'test') {
    let result;
    return handler({ body: { texts, target }, ip }, { json: data => { result = data; }, set: () => {} }).then(() => result);
}
const providerResponse = text => ({ ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: text } }) });

test('LibreTranslate sends plain text without visitor/email data, serializes requests, and reuses the cache', async () => {
    let active = 0, maximum = 0, calls = 0;
    const handler = createTranslator({ provider: 'libretranslate', libreUrl: 'https://translator.example/translate/',
        contactEmail: 'private@example.com', fetchImpl: async (url, options) => {
            assert.equal(url, 'https://translator.example/translate');
            const body = JSON.parse(options.body);
            assert.deepEqual(Object.keys(body).sort(), ['format', 'q', 'source', 'target']);
            assert.equal(body.source, 'en'); assert.equal(body.target, 'es'); assert.equal(body.format, 'text');
            assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'error');
            active++; maximum = Math.max(maximum, active); calls++;
            await new Promise(resolve => setImmediate(resolve)); active--;
            return { ok: true, status: 200, json: async () => ({ translatedText: `ES ${body.q}` }) };
        } });
    assert.deepEqual(await request(handler, ['New Tea', 'New Milk', 'New Tea'], 'es', '198.51.100.42'),
        { translations: ['ES New Tea', 'ES New Milk', 'ES New Tea'] });
    assert.equal(maximum, 1); assert.equal(calls, 2);
    await request(handler, ['New Tea']); assert.equal(calls, 2);
});

test('LibreTranslate respects rate limits and never falls back to MyMemory', async () => {
    const logs = []; let calls = 0;
    const handler = createTranslator({ provider: 'libretranslate', libreUrl: 'https://translator.example', libreApiKey: 'private-key',
        logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async (url, options) => {
            calls++; assert.equal(new URL(url).hostname, 'translator.example');
            assert.equal(JSON.parse(options.body).api_key, 'private-key');
            return new Response(JSON.stringify({ error: 'Limit reached for private-key' }), {
                status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' }
            });
        } });
    assert.deepEqual(await request(handler, ['Tea', 'Milk']), { translations: [null, null], retryAfterSeconds: 60 });
    assert.equal(calls, 1);
    assert.match(logs[0], /"provider":"libretranslate"/);
    assert.doesNotMatch(logs[0], /private-key/);
});

test('invalid LibreTranslate configuration/output is rejected without caching or changing providers', async () => {
    let calls = 0;
    const badConfig = createTranslator({ provider: 'libretranslate', libreUrl: '', logger: { warn() {} }, fetchImpl: async () => { calls++; } });
    assert.deepEqual(await request(badConfig, ['Tea']), { translations: [null] });
    assert.equal(calls, 0);
    for (const data of [{}, { translatedText: [] }, { error: 'Unsupported language' }]) {
        const handler = createTranslator({ provider: 'libretranslate', libreUrl: 'https://translator.example', logger: { warn() {} },
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => data }) });
        assert.deepEqual(await request(handler, ['Tea']), { translations: [null] });
    }
});

test('the public route selects LibreTranslate from the environment and persists new translations', async t => {
    const writes = [];
    const server = createApp({ env: { TRANSLATION_PROVIDER: 'libretranslate', LIBRETRANSLATE_URL: 'https://translator.example', LIBRETRANSLATE_API_KEY: 'private-key' },
        db: { query: async (sql, params) => { if (sql.startsWith('INSERT')) writes.push(params); return []; } },
        translationFetch: async (url, options) => {
            assert.equal(url, 'https://translator.example/translate');
            assert.equal(JSON.parse(options.body).api_key, 'private-key');
            return { ok: true, status: 200, json: async () => ({ translatedText: 'Té nuevo' }) };
        } }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/translate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'es', texts: ['New Tea'] })
    });
    assert.deepEqual(await response.json(), { translations: ['Té nuevo'] });
    assert.deepEqual(writes, [[['New Tea'], ['Té nuevo']]]);
});

test('public translation route uses MyMemory even when TAMU chatbot credentials are configured', async t => {
    const server = createApp({ env: { MYMEMORY_EMAIL: 'translator@example.com',
        TAMUS_AI_CHAT_API_KEY: 'chatbot-only-key', TAMUS_AI_CHAT_API_ENDPOINT: 'https://chat-api.tamu.ai/', TAMUS_AI_CHAT_MODEL: 'chatbot-model'
    }, db: { query: async sql => {
        assert.match(sql, /translation_cache/, 'translation never reads employee or customer tables');
        return [];
    } },
        translationFetch: async url => {
            assert.equal(new URL(url).origin, 'https://api.mymemory.translated.net');
            assert.equal(new URL(url).searchParams.get('de'), 'translator@example.com');
            assert.ok(!url.includes('chatbot-only-key'));
            return providerResponse('Té nuevo');
        } }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/translate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'es', texts: ['New Tea'] })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { translations: ['Té nuevo'] });
});

test('translation service uses the documented keyless API and caches/deduplicates source text', async () => {
    const calls = [];
    const handler = createTranslator({ fetchImpl: async (url, options) => {
        calls.push(url);
        const parsed = new URL(url);
        assert.equal(parsed.origin + parsed.pathname, 'https://api.mymemory.translated.net/get');
        assert.equal(parsed.searchParams.get('langpair'), 'en|es');
        assert.ok(options.signal);
        return providerResponse('Té de guayaba');
    } });
    assert.deepEqual((await request(handler, ['New Guava Tea', 'New Guava Tea'])).translations, ['Té de guayaba', 'Té de guayaba']);
    await request(handler, ['New Guava Tea']);
    assert.equal(calls.length, 1);
});

test('translation rejects invalid batches, unsupported languages, and oversized UTF-8 segments', async () => {
    const handler = createTranslator({ fetchImpl: () => { throw new Error('must not fetch'); } });
    for (const texts of [[], [''], [null], ['é'.repeat(251)], Array(33).fill('Tea')]) {
        await assert.rejects(request(handler, texts), { status: 400 });
    }
    await assert.rejects(request(handler, ['Tea'], 'fr'), { status: 400 });
});

test('optional contact email is sent only to the provider and never returned to the browser', async () => {
    const handler = createTranslator({ contactEmail: 'translator@example.com', fetchImpl: async url => {
        assert.equal(new URL(url).searchParams.get('de'), 'translator@example.com');
        return providerResponse('Té');
    } });
    const result = await request(handler, ['Tea']);
    assert.deepEqual(result, { translations: ['Té'] });
    assert.ok(!JSON.stringify(result).includes('translator@example.com'));
});

test('MyMemory receives valid visitor IPs, normalizes mapped IPv4, and omits invalid addresses', async () => {
    for (const [visitor, expected] of [
        ['198.51.100.42', '198.51.100.42'],
        ['2001:db8::42', '2001:db8::42'],
        ['::ffff:198.51.100.42', '198.51.100.42'],
        ['198.51.100.42, 203.0.113.1', null],
        ['198.51.100.42:1234', null],
        ['198.51.100.42&de=injected@example.com', null],
        ['not-an-ip', null], ['', null]
    ]) {
        const handler = createTranslator({ contactEmail: 'translator@example.com', fetchImpl: async url => {
            const parsed = new URL(url);
            assert.equal(parsed.searchParams.get('ip'), expected);
            assert.equal(parsed.searchParams.get('de'), 'translator@example.com');
            return providerResponse('Té');
        } });
        assert.deepEqual(await request(handler, ['Tea'], 'es', visitor), { translations: ['Té'] });
    }
});

test('forwarding a visitor IP does not partition the shared translation cache', async () => {
    let calls = 0;
    const handler = createTranslator({ fetchImpl: async url => {
        calls++;
        assert.equal(new URL(url).searchParams.get('ip'), '198.51.100.42');
        return providerResponse('Té');
    } });
    await request(handler, ['Tea'], 'es', '198.51.100.42');
    assert.deepEqual(await request(handler, ['Tea'], 'es', '203.0.113.1'), { translations: ['Té'] });
    assert.equal(calls, 1);
});

test('IP diagnostics expose only a sent flag and redact echoed IPv4/IPv6 in HTTP and provider errors', async () => {
    for (const visitorIp of ['198.51.100.42', '2001:db8::42']) for (const status of [200, 429]) {
        const logs = [];
        const handler = createTranslator({ logger: { warn: (...args) => logs.push(args.join(' ')) },
            fetchImpl: async url => {
                assert.equal(new URL(url).searchParams.get('ip'), visitorIp);
                return new Response(JSON.stringify({ responseStatus: 429, quotaFinished: true,
                    responseDetails: `Quota exceeded for ${visitorIp} (${encodeURIComponent(visitorIp)})` }),
                { status, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' } });
            } });
        const result = await request(handler, ['New tea'], 'es', visitorIp);
        assert.match(logs[0], /"ipParameterSent":true/);
        assert.match(logs[0], /Quota exceeded for \[redacted\]/);
        assert.ok(!logs[0].includes(visitorIp));
        assert.ok(!logs[0].includes(encodeURIComponent(visitorIp)));
        assert.ok(!JSON.stringify(result).includes(visitorIp));
    }
});

test('failed/quota-limited segments can be retried while successful segments stay cached', async () => {
    let fail = true, calls = 0;
    const handler = createTranslator({ fetchImpl: async url => {
        calls++;
        if (new URL(url).searchParams.get('q') === 'Tea' && fail) return { ok: true, json: async () => ({ responseStatus: 403, quotaFinished: true }) };
        return providerResponse('Español');
    } });
    assert.deepEqual((await request(handler, ['Tea', 'Milk'])).translations, [null, 'Español']);
    fail = false;
    assert.deepEqual((await request(handler, ['Tea', 'Milk'])).translations, ['Español', 'Español']);
    assert.equal(calls, 3);
});

test('successful translations do not expire and per-client requests are bounded', async () => {
    let time = 0, calls = 0;
    const handler = createTranslator({ now: () => time, fetchImpl: async () => { calls++; return providerResponse('Té'); } });
    for (let i = 0; i < 30; i++) await request(handler, ['Tea']);
    await assert.rejects(request(handler, ['Tea']), { status: 429 });
    assert.equal(calls, 1);
    time = 86400001;
    await request(handler, ['Tea']);
    assert.equal(calls, 1);
});

test('durable translations survive a fresh server instance and remain usable during provider cooldown', async () => {
    const saved = new Map();
    let calls = 0, writes = 0;
    const store = {
        read: async texts => texts.filter(text => saved.has(text)).map(text => ({ source_text: text, translated_text: saved.get(text) })),
        write: async entries => { writes++; entries.forEach(([source, value]) => saved.set(source, value)); }
    };
    const first = createTranslator({ store, fetchImpl: async () => { calls++; return providerResponse('Té'); } });
    await request(first, ['Tea', 'Tea']);
    assert.equal(calls, 1);
    assert.equal(writes, 1);
    const second = createTranslator({ store, logger: { warn() {} }, fetchImpl: async () => {
        calls++;
        return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '86400' }) };
    } });
    assert.deepEqual(await request(second, ['Unknown drink']), { translations: [null], retryAfterSeconds: 86400 });
    assert.deepEqual(await request(second, ['Tea']), { translations: ['Té'] });
    assert.equal(calls, 2, 'saved translations never call the limited provider');
    assert.equal(writes, 1, 'database hits are not written again');
    assert.ok(!saved.has('Unknown drink'), 'failed translations are never persisted');
});

test('a storage outage does not discard successful provider translations or expose SQL errors', async () => {
    const logs = [];
    const broken = async () => { throw new Error('PrivateText private@example.com connection secret'); };
    const handler = createTranslator({ store: { read: broken, write: broken },
        logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => providerResponse('Té') });
    assert.deepEqual(await request(handler, ['PrivateText']), { translations: ['Té'] });
    assert.equal(logs.length, 2);
    assert.doesNotMatch(logs.join(' '), /PrivateText|private@example|secret/);
});

test('deployment diagnostics identify connection failures without leaking email, URLs, or text', async () => {
    const logs = [];
    const handler = createTranslator({ contactEmail: 'private@example.com', logger: { warn: (...args) => logs.push(args.join(' ')) },
        fetchImpl: async () => { throw new TypeError('https://provider.example/?de=private@example.com&q=PrivateText', { cause: { code: 'ENETUNREACH' } }); } });
    assert.deepEqual((await request(handler, ['PrivateText'])).translations, [null]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /ENETUNREACH/);
    assert.match(logs[0], /"stage":"connection"/);
    assert.match(logs[0], /"emailConfigured":true/);
    assert.doesNotMatch(logs[0], /private@example|https:|PrivateText/);
});

test('HTTP 429 diagnostics include a redacted provider explanation without exposing it to the browser', async () => {
    const logs = [];
    const handler = createTranslator({ contactEmail: 'private@example.com',
        logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => new Response(JSON.stringify({
            responseStatus: 429, quotaFinished: true,
            responseDetails: 'Daily quota reached for PRIVATE@example.com; query PrivateText at https://provider.example/get?q=PrivateText',
            responseData: { translatedText: 'Do not log this field' }
        }), { status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '86400' } }) });
    const result = await request(handler, ['PrivateText']);
    assert.deepEqual(result, { translations: [null], retryAfterSeconds: 86400 });
    const diagnostic = JSON.parse(logs[0].slice(logs[0].indexOf('{'))).reasons[0];
    assert.equal(diagnostic.stage, 'http');
    assert.equal(diagnostic.httpStatus, 429);
    assert.equal(diagnostic.providerStatus, 429);
    assert.equal(diagnostic.quotaFinished, true);
    assert.equal(diagnostic.contentType, 'application/json');
    assert.match(diagnostic.providerMessage, /Daily quota reached/);
    assert.doesNotMatch(logs.join(' '), /private@example|PrivateText|https:|Do not log this field/i);
    assert.ok(!JSON.stringify(result).includes('Daily quota'));
});

test('HTML provider failures are readable and redact escaped email, URL, and source text', async () => {
    const logs = [];
    const handler = createTranslator({ contactEmail: 'private@example.com',
        logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => new Response(
            '<html><head><style>hidden CSS</style><script>hidden script</script></head><body><h1>Too Many Requests</h1>'
            + '<p>Data center limit: private&#64;example.com Private%54ext https%3A%2F%2Fprovider.example%2Fprivate</p></body></html>',
            { status: 429, headers: { 'Content-Type': 'text/html', 'Retry-After': '90' } }) });
    assert.equal((await request(handler, ['PrivateText'])).retryAfterSeconds, 90);
    assert.match(logs[0], /Too Many Requests/);
    assert.match(logs[0], /Data center limit/);
    assert.doesNotMatch(logs[0], /private@example|PrivateText|provider\.example|hidden CSS|hidden script|<html>/i);
});

test('provider errors inside HTTP 200 also log explanations without caching failures', async () => {
    const logs = [], writes = [];
    const handler = createTranslator({ store: { read: async () => [], write: async entries => writes.push(entries) },
        logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => new Response(JSON.stringify({
            responseStatus: 403, quotaFinished: true, responseDetails: 'Daily free allowance exhausted.'
        }), { headers: { 'Content-Type': 'application/json' } }) });
    assert.deepEqual(await request(handler, ['PrivateText']), { translations: [null] });
    assert.match(logs[0], /Daily free allowance exhausted/);
    assert.match(logs[0], /"quotaFinished":true/);
    assert.equal(writes.length, 0);
});

test('oversized failure bodies are canceled and omitted while honoring Retry-After', async () => {
    let canceled = false;
    const logs = [];
    const handler = createTranslator({ logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => new Response(
        new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('PrivateText '.repeat(2000))); },
            cancel() { canceled = true; } }),
        { status: 429, headers: { 'Retry-After': '60' } }) });
    assert.equal((await request(handler, ['PrivateText'])).retryAfterSeconds, 60);
    assert.equal(canceled, true);
    assert.match(logs[0], /"responseBodyTruncated":true/);
    assert.doesNotMatch(logs[0], /PrivateText|providerMessage/);
});

test('unreadable failure bodies keep the HTTP status and do not leak read errors', async () => {
    const logs = [];
    const handler = createTranslator({ logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => ({
        ok: false, status: 429, headers: new Headers({ 'Retry-After': '60' }),
        text: async () => { throw new Error('PrivateText https://secret.example/'); }
    }) });
    assert.equal((await request(handler, ['PrivateText'])).retryAfterSeconds, 60);
    assert.match(logs[0], /"httpStatus":429/);
    assert.match(logs[0], /"responseBodyUnreadable":true/);
    assert.doesNotMatch(logs[0], /PrivateText|secret\.example/);
});

test('provider HTTP 429 stops queued lookups, shares cooldown across clients, and recovers after Retry-After', async () => {
    let time = 0, calls = 0, limited = true;
    const logs = [];
    const handler = createTranslator({ now: () => time, logger: { warn: (...args) => logs.push(args.join(' ')) }, fetchImpl: async () => {
        calls++;
        if (limited) return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '90' }) };
        return providerResponse('Té');
    } });
    const batch = Array.from({ length: 32 }, (_, index) => `Drink ${index}`);
    const first = await request(handler, batch);
    assert.equal(calls, 4, 'only the four already in-flight requests reach the provider');
    assert.deepEqual(first, { translations: Array(32).fill(null), retryAfterSeconds: 90 });
    assert.match(logs[0], /"httpStatus":429/);
    assert.match(logs[0], /"retryAfterSeconds":90/);
    time = 10000;
    assert.deepEqual(await request(handler, ['New drink'], 'es', 'another-client'), { translations: [null], retryAfterSeconds: 80 });
    assert.equal(calls, 4, 'a different browser cannot bypass the shared provider cooldown');
    limited = false; time = 90000;
    assert.deepEqual(await request(handler, ['New drink']), { translations: ['Té'] });
    assert.equal(calls, 5);
});

test('provider cooldown preserves cached translations and returns Retry-After without leaking provider headers', async () => {
    let limited = false, calls = 0;
    const handler = createTranslator({ now: () => 0, logger: { warn() {} }, fetchImpl: async () => {
        calls++;
        return limited ? { ok: false, status: 429, headers: new Headers({ 'Retry-After': '60', 'X-Private': 'hidden' }) } : providerResponse('Leche');
    } });
    await request(handler, ['Milk']);
    limited = true;
    const headers = {};
    let result;
    await handler({ body: { target: 'es', texts: ['Milk', 'Tea'] }, ip: 'test' }, {
        set: (key, value) => { headers[key] = value; }, json: data => { result = data; }
    });
    assert.deepEqual(result, { translations: ['Leche', null], retryAfterSeconds: 60 });
    assert.deepEqual(headers, { 'Retry-After': '60' });
    assert.deepEqual(await request(handler, ['Milk']), { translations: ['Leche'] });
    assert.equal(calls, 2);
});

test('provider Retry-After accepts HTTP dates and safely defaults absent or invalid headers', async () => {
    const time = Date.parse('2026-11-17T12:00:00Z');
    for (const [header, expected] of [[new Date(time + 120000).toUTCString(), 120], [undefined, 60], ['invalid', 60], ['0', 60]]) {
        const handler = createTranslator({ now: () => time, logger: { warn() {} }, fetchImpl: async () => ({ ok: false, status: 429, headers: new Headers(header === undefined ? {} : { 'Retry-After': header }) }) });
        assert.equal((await request(handler, ['Tea'])).retryAfterSeconds, expected);
    }
});

async function waitFor(check) {
    for (let i = 0; i < 150; i++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out waiting for translation');
}

async function kiosk(t, { fail = false, saved = 'en', defer = false, translations } = {}) {
    const html = await ejs.renderFile(path.join(__dirname, '../views/kiosk.ejs'), {
        customer: { firstName: 'Private Name', points: 12 }, googleEnabled: false, signinError: ''
    });
    const dom = new JSDOM(html, { url: 'http://localhost/kiosk', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window, d = w.document, batches = [], orders = [];
    const observers = [], Observer = w.MutationObserver;
    w.MutationObserver = class extends Observer {
        constructor(callback) { super(callback); observers.push(this); }
    };
    t.after(async () => { await new Promise(resolve => setImmediate(resolve)); observers.forEach(observer => observer.disconnect()); w.close(); });
    const menu = [{ menu_item_id: 17, name: 'New Guava Tea', category: 'Fruit Tea', price: '5.50' },
        { menu_item_id: 18, name: 'Boba', category: 'Topping', price: '0.75' }];
    let shouldFail = fail;
    const deferred = [];
    w.TextEncoder = TextEncoder;
    w.HTMLElement.prototype.scrollIntoView = () => {};
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () { this.open = false; };
    w.localStorage.setItem('pos-accessibility-settings', JSON.stringify({ language: saved }));
    if (translations !== undefined) w.localStorage.setItem('pos-translations-en-es-v1', translations);
    w.fetch = async (url, options) => {
        if (url === '/api/kiosk/menu') return { ok: true, json: async () => menu };
        if (url === '/api/kiosk/orders') { orders.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ order_id: 9, total: 5.50 }) }; }
        assert.equal(url, '/api/translate');
        const { texts } = JSON.parse(options.body); batches.push(...texts);
        if (defer) await new Promise(resolve => deferred.push(resolve));
        return { ok: true, json: async () => ({ translations: texts.map(text => shouldFail ? null
            : text === 'New Guava Tea' ? 'Té de guayaba nuevo' : `ES ${text}`) }) };
    };
    for (const file of ['accessibility', 'translation', 'kiosk']) w.eval(readFileSync(path.join(__dirname, `../public/static/${file}.js`), 'utf8'));
    const language = value => {
        d.getElementById('accessibility-language').value = value;
        d.getElementById('accessibility-language').dispatchEvent(new w.Event('change', { bubbles: true }));
    };
    const submitName = () => {
        d.getElementById('kiosk-customer-name').value = 'Private Name';
        d.getElementById('kiosk-name-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    };
    await waitFor(() => d.querySelector('.kiosk-add-drink'));
    return { w, d, menu, batches, orders, language, submitName, deferred, recover: () => { shouldFail = false; } };
}

test('Spanish translates new database menu names, attributes, and dynamic dialogs without changing order IDs or customer names', async t => {
    const ui = await kiosk(t);
    ui.language('es');
    await waitFor(() => ui.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
    assert.equal(ui.d.documentElement.lang, 'es');
    assert.match(ui.d.getElementById('kiosk-customer-name').placeholder, /^ES /);
    ui.submitName();
    assert.equal(ui.d.getElementById('kiosk-name-greeting').textContent, 'Private Name');
    ui.d.querySelector('.kiosk-add-drink').click();
    await waitFor(() => ui.d.getElementById('kiosk-dialog-title').textContent.startsWith('ES '));
    assert.equal(ui.d.querySelector('#kiosk-dialog select').getAttribute('aria-label'), 'Tamaño de la bebida');
    assert.ok(ui.d.getElementById('kiosk-dialog').textContent.includes('Dulzor'));
    const select = ui.d.querySelector('#kiosk-dialog select');
    select.value = 'Small';
    ui.d.querySelector('#kiosk-dialog form').dispatchEvent(new ui.w.Event('submit', { cancelable: true }));
    ui.language('en');
    assert.equal(ui.d.querySelector('.kiosk-drink-card h3').textContent, 'New Guava Tea');
    ui.d.getElementById('kiosk-review').click();
    const place = [...ui.d.querySelectorAll('#kiosk-dialog button')].find(button => button.textContent === 'Place order');
    place.click();
    await waitFor(() => ui.orders.length === 1);
    assert.equal(ui.orders[0].lines[0].menuItemId, 17);
    assert.equal(ui.orders[0].lines[0].size, 'Small');
    assert.equal(ui.orders[0].customerName, 'Private Name');
    assert.ok(!ui.batches.some(text => text.includes('Private Name')));
});

test('Spanish menu search accepts translated words without accents and English names', async t => {
    const ui = await kiosk(t, { saved: 'es' });
    await waitFor(() => ui.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
    const search = ui.d.getElementById('kiosk-search');
    for (const term of ['guayaba', 'te', 'Guava']) {
        search.value = term; search.dispatchEvent(new ui.w.Event('input'));
        assert.equal(ui.d.querySelectorAll('.kiosk-drink-card').length, 1);
    }
});

test('translation failure leaves English usable, offers retry, and recovers without resetting the cart', async t => {
    const ui = await kiosk(t, { fail: true });
    ui.language('es');
    await waitFor(() => !ui.d.getElementById('translation-retry').hidden);
    assert.match(ui.d.getElementById('translation-status').textContent, /No se pudo/);
    assert.equal(ui.d.querySelector('.kiosk-drink-card h3').textContent, 'New Guava Tea');
    ui.recover(); ui.d.getElementById('translation-retry').click();
    await waitFor(() => ui.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
    assert.equal(ui.d.getElementById('translation-retry').hidden, true);
});

test('a fresh page reuses browser translations when the provider is unavailable', async t => {
    const first = await kiosk(t, { saved: 'es' });
    await waitFor(() => first.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo'
        && first.d.getElementById('translation-feedback').hidden);
    const translations = first.w.localStorage.getItem('pos-translations-en-es-v1');
    assert.ok(JSON.parse(translations).some(([source]) => source === 'New Guava Tea'));
    assert.ok(!translations.includes('Private Name'));
    const second = await kiosk(t, { saved: 'es', fail: true, translations });
    await waitFor(() => second.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
    assert.equal(second.batches.length, 0, 'cached text needs no translation request on reload');
    assert.equal(second.d.getElementById('translation-feedback').hidden, true);
    second.language('en');
    assert.equal(second.d.querySelector('.kiosk-drink-card h3').textContent, 'New Guava Tea');
});

test('malformed browser storage is ignored and cannot replace reviewed labels', async t => {
    for (const translations of ['invalid json', '{"bad":"shape"}', JSON.stringify([
        ['Sweetness', 'Wrong label'], ['New Guava Tea', null], [null, 'Invalid source'], ['Tea', '']
    ])]) {
        const ui = await kiosk(t, { saved: 'es', translations });
        await waitFor(() => ui.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
        assert.equal(ui.w.POSLanguage.label('Sweetness'), 'Dulzor');
    }
});

test('provider cooldown disables Retry, keeps successful translations, and allows recovery without resetting the cart', async t => {
    const ui = await kiosk(t);
    const partial = ui.d.createElement('p');
    partial.textContent = 'Cached success';
    ui.d.body.prepend(partial);
    let time = Date.now(), resume, calls = 0, limited = true;
    ui.w.Date.now = () => time;
    const baseTimer = ui.w.setTimeout.bind(ui.w);
    ui.w.setTimeout = (callback, delay, ...args) => {
        if (delay >= 1000) { resume = callback; return 999999; }
        return baseTimer(callback, delay, ...args);
    };
    const baseFetch = ui.w.fetch;
    ui.w.fetch = async (url, options) => {
        if (url !== '/api/translate') return baseFetch(url, options);
        calls++;
        if (!limited) return baseFetch(url, options);
        const { texts } = JSON.parse(options.body);
        return { ok: true, json: async () => ({ translations: texts.map(text => text === 'Cached success' ? 'Traducción guardada' : null), retryAfterSeconds: 60 }) };
    };
    ui.submitName();
    ui.d.querySelector('.kiosk-add-drink').click();
    ui.d.querySelector('#kiosk-dialog form').dispatchEvent(new ui.w.Event('submit', { cancelable: true }));
    const cart = ui.d.getElementById('kiosk-cart-total').textContent;
    ui.language('es');
    const retry = ui.d.getElementById('translation-retry');
    await waitFor(() => !retry.hidden && retry.disabled);
    assert.match(ui.d.getElementById('translation-status').textContent, /rate-limited/);
    assert.equal(partial.textContent, 'Traducción guardada');
    retry.click(); await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls, 1);
    limited = false; time += 61000; resume();
    assert.equal(retry.disabled, false);
    retry.click();
    await waitFor(() => ui.d.getElementById('translation-feedback').hidden);
    assert.equal(ui.d.getElementById('kiosk-cart-total').textContent, cart);
    ui.language('en');
    assert.equal(ui.d.querySelector('.kiosk-drink-card h3').textContent, 'New Guava Tea');
});

test('switching to English during a pending request prevents stale Spanish writes', async t => {
    const ui = await kiosk(t, { defer: true });
    ui.language('es'); await waitFor(() => ui.deferred.length > 0);
    ui.language('en'); ui.deferred.shift()();
    await waitFor(() => ui.d.getElementById('translation-feedback').hidden);
    assert.equal(ui.d.documentElement.lang, 'en');
    assert.equal(ui.d.querySelector('.kiosk-drink-card h3').textContent, 'New Guava Tea');
});

test('new menu items appearing after translation are picked up automatically', async t => {
    const ui = await kiosk(t, { saved: 'es' });
    await waitFor(() => ui.d.querySelector('.kiosk-drink-card h3').textContent === 'Té de guayaba nuevo');
    ui.menu.push({ menu_item_id: 99, name: 'Brand New Peach Tea', category: 'Fruit Tea', price: '6.00' });
    ui.d.getElementById('kiosk-search').dispatchEvent(new ui.w.Event('input'));
    await waitFor(() => [...ui.d.querySelectorAll('.kiosk-drink-card h3')].some(node => node.textContent === 'ES Brand New Peach Tea'));
    assert.ok(ui.batches.includes('Brand New Peach Tea'));
});

test('long Unicode text is segmented safely and provider markup stays inert text', async t => {
    const ui = await kiosk(t);
    const label = ui.d.createElement('p');
    const original = 'Tea é '.repeat(120);
    label.textContent = original; ui.d.body.append(label);
    const baseFetch = ui.w.fetch;
    ui.w.fetch = async (url, options) => {
        if (url !== '/api/translate') return baseFetch(url, options);
        const { texts } = JSON.parse(options.body);
        assert.ok(texts.every(text => Buffer.byteLength(text, 'utf8') <= 500));
        return { ok: true, json: async () => ({ translations: texts.map(() => '<img src=x onerror="alert(1)">') }) };
    };
    ui.language('es');
    await waitFor(() => label.textContent.includes('<img'));
    assert.equal(label.querySelector('img'), null);
    ui.language('en');
    assert.equal(label.textContent, original);
});
