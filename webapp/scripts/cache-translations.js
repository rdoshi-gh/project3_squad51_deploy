// Prefill the shared database from current templates and the public menu.
// Existing entries are reused. No orders, customers, or inventory are modified.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');
const { db } = require('../lib/db');
const { createTranslator } = require('../lib/translation');
const { createTranslationStore } = require('../lib/translation-store');

async function pageTexts(view, locals) {
    const html = await ejs.renderFile(path.join(__dirname, `../views/${view}.ejs`), locals);
    const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
    const texts = [];
    try {
        const w = dom.window;
        w.TextEncoder = TextEncoder;
        w.document.documentElement.lang = 'es';
        w.fetch = async (url, options) => {
            if (url !== '/api/translate') throw new Error('Unexpected prefill request');
            const batch = JSON.parse(options.body).texts;
            texts.push(...batch);
            // Only collect the exact segments the real browser would request.
            // These placeholders never reach LibreTranslate or durable storage.
            return { ok: true, json: async () => ({ translations: batch }) };
        };
        w.eval(readFileSync(path.join(__dirname, '../public/static/translation.js'), 'utf8'));
        const deadline = Date.now() + 5000;
        do {
            await new Promise(resolve => setTimeout(resolve, 30));
            if (w.document.documentElement.lang === 'es' && texts.length
                && w.document.getElementById('translation-feedback').hidden) return texts;
        } while (Date.now() < deadline);
        throw new Error(`Could not collect translations for ${view}`);
    } finally { dom.window.close(); }
}

async function main() {
    const all = new Set();
    const locals = { employee: { employeeId: 1, name: '', role: 'Manager' }, view: 'manager',
        message: 'Page not found.', teammembers: [], customer: null, googleEnabled: false, signinError: '' };
    for (const view of ['index', 'login', 'cashier', 'manager', 'kitchen', 'kiosk', 'leaderboard', 'error', 'user']) {
        for (const text of await pageTexts(view, locals)) all.add(text);
    }
    const menuUrl = process.env.TRANSLATION_MENU_URL || 'https://popping-pos-squad51-z8cf.onrender.com/api/kiosk/menu';
    const response = await fetch(menuUrl, { signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error(`Menu lookup failed (HTTP ${response.status})`);
    const menu = await response.json();
    if (!Array.isArray(menu)) throw new Error('Invalid public menu response');
    for (const item of menu) for (const field of ['name', 'category']) {
        const text = item[field]?.trim();
        if (text && Buffer.byteLength(text, 'utf8') <= 500) all.add(text);
    }
    await db.query(readFileSync(path.join(__dirname, '../../database/add_translation_cache.sql'), 'utf8'));
    const handler = createTranslator({ store: createTranslationStore(db), libreUrl: process.env.LIBRETRANSLATE_URL || '', libreApiKey: process.env.LIBRETRANSLATE_API_KEY || '' });
    const texts = [...all];
    console.log(`Prefilling ${texts.length} page/menu segments; existing translations will be reused.`);
    let saved = 0;
    for (let index = 0; index < texts.length;) {
        const batch = [];
        let length = 0;
        while (index < texts.length && batch.length < 32 && length + texts[index].length <= 4000) {
            const text = texts[index++];
            batch.push(text); length += text.length;
        }
        let result;
        await handler({ body: { target: 'es', texts: batch }, ip: 'cache-prefill' }, { set() {}, json(value) { result = value; } });
        saved += result.translations.filter(value => typeof value === 'string').length;
        console.log(`Cached ${saved}/${texts.length} segments.`);
        if (result.translations.some(value => value === null)) {
            throw new Error('LibreTranslate could not translate every segment. Successful translations were saved; rerun later to resume.');
        }
    }
}

main().catch(error => {
    // Database/connection errors can include credentials; only our own progress
    // messages and safe error codes should be printed.
    console.error('Translation prefill stopped.', /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : error.name);
    process.exitCode = 1;
}).finally(() => db.close());
