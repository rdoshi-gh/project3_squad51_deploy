const { InputError } = require('./validation');
const { isIP } = require('node:net');

// MyMemory's GET API needs no key. An optional contact email increases its
// documented free allowance. Each segment is limited to 500
// UTF-8 bytes. Cache by source text, so new/edited menu names need no dictionary.
function createTranslator({ fetchImpl = fetch, now = Date.now, contactEmail = '', logger = console, store,
    provider = 'mymemory', libreUrl = '', libreApiKey = '' } = {}) {
    if (!['mymemory', 'libretranslate'].includes(provider)) throw new Error('Unknown translation provider.');
    const useLibre = provider === 'libretranslate';
    const maxConcurrent = useLibre ? 1 : 4;
    const cache = new Map(), pending = new Map(), clients = new Map();
    let active = 0;
    const waiting = [];
    let blockedUntil = 0;

    const validTranslation = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 4000;
    function remember(text, value) {
        if (cache.size >= 2000 && !cache.has(text)) cache.delete(cache.keys().next().value);
        cache.set(text, value);
    }
    function storageFailure(stage, cause) {
        // Do not log database error messages: they can include source text or SQL.
        const code = cause?.code;
        logger.warn('Translation cache unavailable:', JSON.stringify({ stage,
            ...(typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? { code } : {}) }));
    }

    function providerCooldown(response) {
        const header = response.headers?.get('retry-after');
        const delay = typeof header === 'string' && /^\d+$/.test(header.trim())
            ? Number(header) * 1000 : Date.parse(header) - now();
        // When the provider gives no usable reset time, pause for one minute.
        const milliseconds = Number.isFinite(delay) && delay > 0 ? delay : 60000;
        blockedUntil = Math.max(blockedUntil, now() + milliseconds);
        return Math.ceil((blockedUntil - now()) / 1000);
    }

    function providerExplanation(value, source, visitorIp) {
        if (typeof value !== 'string') return '';
        // Decode common escaping before redaction, so a provider's HTML/URL-
        // encoded copy of the contact address or source cannot bypass it.
        let message = value;
        for (let pass = 0; pass < 2; pass++) {
            message = message.replace(/&(?:amp|lt|gt|quot|apos|commat|colon|sol|period|#\d+|#x[0-9a-f]+);/gi, entity => {
                const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", commat: '@', colon: ':', sol: '/', period: '.' };
                const key = entity.slice(1, -1).toLowerCase();
                if (!key.startsWith('#')) return named[key];
                const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1));
                return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
            }).replace(/(?:%[0-9a-f]{2})+/gi, encoded => {
                try { return decodeURIComponent(encoded); } catch { return '[encoded]'; }
            });
        }
        message = message.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
            .replace(/<[^>]*>/g, ' ');
        for (const sensitive of [contactEmail.trim(), source, visitorIp, libreApiKey]) {
            if (!sensitive) continue;
            const literal = sensitive.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            message = message.replace(new RegExp(literal, 'gi'), '[redacted]');
        }
        return message.replace(/https?:\/\/[^\s<>"']+/gi, '[url]')
            .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
            .replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500);
    }

    function recordProviderFailure(data, source, diagnostic, visitorIp) {
        if (data && typeof data === 'object') {
            diagnostic.providerStatus = Number(data.responseStatus) || null;
            if (typeof data.quotaFinished === 'boolean') diagnostic.quotaFinished = data.quotaFinished;
        }
        const detail = typeof data === 'string' ? data
            : [data?.responseDetails, data?.error?.message, data?.error, data?.message]
                .find(value => typeof value === 'string' && value.trim());
        const message = providerExplanation(detail, source, visitorIp);
        if (message) diagnostic.providerMessage = message;
    }

    async function recordHttpFailure(response, source, diagnostic, visitorIp) {
        const type = response.headers?.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (type && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)) diagnostic.contentType = type;
        try {
            let raw;
            if (response.body?.getReader) {
                const reader = response.body.getReader(), chunks = [];
                let size = 0;
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        size += value.byteLength;
                        if (size > 16384) {
                            diagnostic.responseBodyTruncated = true;
                            await reader.cancel();
                            return; // Do not log potentially cut-off sensitive text.
                        }
                        chunks.push(value);
                    }
                    raw = Buffer.concat(chunks).toString('utf8');
                } finally { reader.releaseLock(); }
            } else if (typeof response.text === 'function') {
                raw = await response.text();
                if (Buffer.byteLength(raw, 'utf8') > 16384) {
                    diagnostic.responseBodyTruncated = true;
                    return;
                }
            } else if (typeof response.json === 'function') {
                recordProviderFailure(await response.json(), source, diagnostic, visitorIp);
                return;
            } else return;
            let data;
            try { data = JSON.parse(raw); } catch { data = raw; }
            recordProviderFailure(data, source, diagnostic, visitorIp);
        } catch {
            // Keep the original HTTP status/cooldown even if its body is unreadable.
            diagnostic.responseBodyUnreadable = true;
        }
    }

    async function translate(text, visitorIp) {
        if (cache.has(text)) return cache.get(text);
        if (pending.has(text)) return pending.get(text);
        const work = (async () => {
            // Bound concurrency across requests, not just within one batch.
            if (active >= maxConcurrent) await new Promise(resolve => waiting.push(resolve));
            else active++;
            const diagnostic = { provider, stage: 'connection' };
            try {
                // Check after acquiring a slot: queued lookups must also stop as
                // soon as one in-flight request reports a provider rate limit.
                if (blockedUntil > now()) {
                    diagnostic.stage = 'cooldown';
                    diagnostic.httpStatus = 429;
                    diagnostic.retryAfterSeconds = Math.ceil((blockedUntil - now()) / 1000);
                    throw new Error('Translation provider is cooling down.');
                }
                let response;
                if (useLibre) {
                    diagnostic.stage = 'configuration';
                    const url = new URL(libreUrl);
                    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
                        throw new Error('Invalid LibreTranslate URL.');
                    }
                    const basePath = url.pathname.replace(/\/$/, '');
                    url.pathname = basePath.endsWith('/translate') ? basePath : `${basePath}/translate`;
                    diagnostic.stage = 'connection';
                    // Free hosted instances can take time to wake. One request
                    // at a time avoids overwhelming a single translation worker.
                    response = await fetchImpl(url.toString(), {
                        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ q: text, source: 'en', target: 'es', format: 'text',
                            ...(libreApiKey ? { api_key: libreApiKey } : {}) })
                    });
                } else {
                    const url = new URL('https://api.mymemory.translated.net/get');
                    url.search = new URLSearchParams({ q: text, langpair: 'en|es' }).toString();
                    if (contactEmail) url.searchParams.set('de', contactEmail);
                    if (visitorIp) url.searchParams.set('ip', visitorIp);
                    diagnostic.ipParameterSent = Boolean(visitorIp);
                    response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(12000) });
                }
                diagnostic.stage = 'http';
                diagnostic.httpStatus = response.status || null;
                if (response.status === 429) diagnostic.retryAfterSeconds = providerCooldown(response);
                if (!response.ok) {
                    await recordHttpFailure(response, text, diagnostic, visitorIp);
                    throw new Error('Translation service unavailable.');
                }
                diagnostic.stage = 'json';
                const data = await response.json();
                diagnostic.stage = data?.quotaFinished ? 'quota' : 'provider';
                diagnostic.providerStatus = useLibre ? response.status || 200 : Number(data?.responseStatus) || null;
                if (!useLibre && Number(data?.responseStatus) === 429) diagnostic.retryAfterSeconds = providerCooldown(response);
                if (useLibre ? Boolean(data?.error) : Number(data?.responseStatus) !== 200 || data?.quotaFinished) {
                    recordProviderFailure(data, text, diagnostic, visitorIp);
                    throw new Error('Translation service limit reached.');
                }
                diagnostic.stage = 'translation';
                const value = useLibre ? data?.translatedText : data?.responseData?.translatedText;
                if (!validTranslation(value)) throw new Error('Invalid translation response.');
                remember(text, value);
                return value;
            } catch (cause) {
                // Never log cause.message: it can include request URLs or secrets.
                // Provider explanations above are bounded and redacted separately.
                const code = cause?.cause?.code || cause?.code || cause?.name;
                if (typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code)) diagnostic.code = code;
                const error = new InputError('Spanish translation is temporarily unavailable or its free daily limit has been reached. Please try again later.', 503);
                error.translationDiagnostic = diagnostic;
                throw error;
            } finally {
                if (waiting.length) waiting.shift()();
                else active--;
            }
        })();
        pending.set(text, work);
        try { return await work; }
        finally { pending.delete(text); }
    }

    return async function handler(req, res) {
        const { texts, target } = req.body || {};
        if (target !== 'es' || !Array.isArray(texts) || !texts.length || texts.length > 32
            || texts.some(value => typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > 500)
            || texts.reduce((sum, value) => sum + value.length, 0) > 4000) {
            throw new InputError('Send 1–32 English text segments (up to 500 bytes each) with target es.', 400);
        }
        const time = now(), key = req.ip;
        for (const [ip, value] of clients) if (value.expires <= time) clients.delete(ip);
        const client = clients.get(key) || { count: 0, expires: time + 60000 };
        if (++client.count > 30 || (!clients.has(key) && clients.size >= 1024)) {
            res.set('Retry-After', '60');
            throw new InputError('Too many translation requests. Please wait a minute.', 429);
        }
        clients.set(key, client);
        // Express derives req.ip using the existing trusted-proxy configuration.
        // Never forward a raw X-Forwarded-For list, port, or invented address.
        let visitorIp = typeof req.ip === 'string' ? req.ip.trim() : '';
        if (/^::ffff:/i.test(visitorIp) && isIP(visitorIp.slice(7)) === 4) visitorIp = visitorIp.slice(7);
        if (!isIP(visitorIp)) visitorIp = '';
        const missing = [...new Set(texts)].filter(text => !cache.has(text));
        // Check durable storage before the provider cooldown. A fresh instance
        // must still serve saved translations when MyMemory is unavailable.
        if (store && missing.length) {
            try {
                const requested = new Set(missing);
                for (const row of await store.read(missing)) {
                    if (requested.has(row.source_text) && validTranslation(row.translated_text)) {
                        remember(row.source_text, row.translated_text);
                    }
                }
            } catch (cause) { storageFailure('read', cause); }
        }
        const uncached = new Set(texts.filter(text => !cache.has(text)));
        // Return successful segments even if another segment fails. The browser
        // can keep and reuse them rather than consuming the free quota again.
        const results = await Promise.allSettled(texts.map(text => translate(text, visitorIp)));
        if (store) {
            const fresh = new Map();
            results.forEach((result, index) => {
                if (result.status === 'fulfilled' && uncached.has(texts[index])) fresh.set(texts[index], result.value);
            });
            if (fresh.size) {
                try { await store.write([...fresh]); }
                catch (cause) { storageFailure('write', cause); }
            }
        }
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length) {
            const reasons = [...new Set(failures.map(result => JSON.stringify(result.reason.translationDiagnostic || { stage: 'unknown' })))].map(value => JSON.parse(value));
            logger.warn('Translation provider failure:', JSON.stringify({
                emailConfigured: Boolean(contactEmail.trim()), failedSegments: failures.length, reasons
            }));
        }
        const retryAfterSeconds = Math.max(0, Math.ceil((blockedUntil - now()) / 1000));
        if (failures.length && retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
        res.json({ translations: results.map(result => result.status === 'fulfilled' ? result.value : null),
            ...(failures.length && retryAfterSeconds ? { retryAfterSeconds } : {}) });
    };
}

module.exports = { createTranslator };
