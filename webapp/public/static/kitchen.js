// Kitchen Display: database-backed status, polling, accessible error states.
'use strict';

const progressList = document.getElementById('in-progress-orders');
const readyList = document.getElementById('ready-orders');
const message = document.getElementById('kitchen-message');
let isLoading = false;
let isUpdating = false;
let previousOrders = '';

// Wait-time thresholds, in minutes. Each status has text so it never relies on color alone.
const WARNING_MINUTES = 5;
const LATE_MINUTES = 10;
// order ID -> when the order was placed, on this browser's clock
const startTimes = new Map();

function updateTimers() {
    for (const timer of progressList.querySelectorAll('.order-wait')) {
        const started = startTimes.get(timer.dataset.orderId);
        if (started === undefined) continue;
        const minutes = Math.max(0, Math.floor((Date.now() - started) / 60000));
        const level = minutes >= LATE_MINUTES ? 'late' : minutes >= WARNING_MINUTES ? 'warning' : 'ok';
        const value = timer.querySelector('.order-wait-value');
        // Only touch the page when something changed, so translation isn't rerun every second.
        const text = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
        if (value.textContent !== text) value.textContent = text;
        if (timer.dataset.level !== level) {
            timer.dataset.level = level;
            timer.querySelector('.order-wait-status').textContent = { ok: 'On time', warning: 'Due soon', late: 'Late' }[level];
        }
    }
}

// Each drink's options. Anything that differs from the standard recipe is emphasized.
function drinkOptions(item) {
    const list = document.createElement('ul');
    list.className = 'drink-options';
    const add = (text, changed) => {
        const li = document.createElement('li');
        li.textContent = text;
        if (changed) li.className = 'changed';
        list.append(li);
    };
    if (item.size) add(`${item.size} size`, item.size !== 'Regular');
    if (Number.isFinite(item.sweetness)) add(`${item.sweetness}% sweetness`, item.sweetness !== 100);
    if (item.temperature) add(item.temperature, item.temperature === 'Hot');
    if (item.temperature !== 'Hot' && item.ice) add(`${item.ice} ice`, item.ice !== 'Regular');
    for (const topping of item.toppings || []) {
        const li = document.createElement('li');
        li.className = 'changed';
        const plus = document.createElement('span');
        plus.setAttribute('aria-hidden', 'true');
        plus.textContent = '+ ';
        li.append(plus, document.createTextNode(String(topping)));
        list.append(li);
    }
    return list;
}

async function api(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options });
    let data;
    try { data = await response.json(); }
    catch { throw new Error(`Unexpected response from server (${response.status}).`); }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
}

function orderCard(order, isReady) {
    const article = document.createElement('article');
    article.className = 'order-card';
    article.dataset.orderId = order.order_id;
    const heading = document.createElement('div');
    heading.className = 'order-heading';
    const title = document.createElement('h3');
    title.textContent = `Order #${order.order_id}`;
    const time = document.createElement('span');
    time.className = 'order-time';
    time.setAttribute('translate', 'no');
    // Order timestamps are stored as UTC wall-clock time (no time zone), as the manager screens assume.
    const raw = String(order.order_timestamp || '');
    const placed = raw ? new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`) : null;
    time.textContent = placed && !Number.isNaN(placed.getTime())
        ? placed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        : '';
    heading.append(title, time);
    article.append(heading);

    const meta = document.createElement('div');
    meta.className = 'order-meta';
    if (order.source) {
        const source = document.createElement('span');
        source.className = 'order-source';
        source.textContent = order.source === 'kiosk' ? 'Kiosk' : 'Cashier';
        meta.append(source);
    }
    if (!isReady && Number.isFinite(order.wait_seconds)) {
        const wait = document.createElement('span');
        wait.className = 'order-wait';
        wait.dataset.orderId = order.order_id;
        const status = document.createElement('strong');
        status.className = 'order-wait-status';
        const value = document.createElement('span');
        value.className = 'order-wait-value';
        // The minutes keep changing, so never send them to the translation API.
        value.setAttribute('translate', 'no');
        wait.append(status, value);
        meta.append(wait);
    }
    if (meta.childElementCount) article.append(meta);

    const list = document.createElement('ul');
    list.className = 'order-items';
    for (const item of order.items || []) {
        const li = document.createElement('li');
        if (String(item.category).toLowerCase() === 'topping') li.className = 'topping';
        const qty = document.createElement('span');
        qty.textContent = `${item.quantity}×`;
        // textContent/createTextNode prevent HTML injection from item names.
        li.append(qty, document.createTextNode(String(item.name)));
        const options = drinkOptions(item);
        if (options.childElementCount) li.append(options);
        list.append(li);
    }
    article.append(list);

    if (isReady) {
        const label = document.createElement('span');
        label.className = 'ready-label';
        label.textContent = '✓ Ready';
        article.append(label);
    } else {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mark-ready';
        button.textContent = '✓ Mark Ready';
        button.setAttribute('aria-label', `Mark order ${order.order_id} ready`);
        button.addEventListener('click', async () => {
            if (isUpdating) return;
            isUpdating = true;
            button.disabled = true;
            button.textContent = 'Saving…';
            try {
                await api(`/api/kitchen/orders/${order.order_id}/ready`, { method: 'PATCH' });
                isUpdating = false;
                await refreshOrders();
            } catch (error) {
                message.textContent = error.message;
                message.classList.add('error');
                button.disabled = false;
                button.textContent = '✓ Mark Ready';
            } finally { isUpdating = false; }
        });
        article.append(button);
    }
    return article;
}

function renderList(container, orders, ready) {
    container.replaceChildren();
    if (!orders.length) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = ready ? 'No completed orders recently.' : 'No orders waiting. ✓';
        container.append(empty);
    }
    for (const order of orders) container.append(orderCard(order, ready));
}

async function refreshOrders() {
    // Avoid concurrent polling while rendering or completing an order.
    if (isLoading || isUpdating) return;
    isLoading = true;
    try {
        const orders = await api('/api/kitchen/orders');
        startTimes.clear();
        for (const order of orders.inProgress) {
            if (Number.isFinite(order.wait_seconds)) startTimes.set(String(order.order_id), Date.now() - order.wait_seconds * 1000);
        }
        // wait_seconds changes on every poll; ignore it here so cards aren't rebuilt.
        const snapshot = JSON.stringify(orders, (key, value) => key === 'wait_seconds' ? undefined : value);
        // Leave unchanged cards in place: polling must not discard keyboard
        // focus or repeatedly replace already-translated/scaled content.
        if (snapshot !== previousOrders) {
            const focusedOrder = document.activeElement.matches('.mark-ready')
                ? document.activeElement.closest('.order-card')?.dataset.orderId : null;
            renderList(progressList, orders.inProgress, false);
            renderList(readyList, orders.ready, true);
            document.getElementById('in-progress-count').textContent = orders.inProgress.length;
            document.getElementById('ready-count').textContent = orders.ready.length;
            previousOrders = snapshot;
            if (focusedOrder) {
                const replacement = [...progressList.querySelectorAll('.order-card')]
                    .find(card => card.dataset.orderId === focusedOrder)?.querySelector('.mark-ready');
                (replacement || document.getElementById('refresh-button')).focus();
            }
        }
        updateTimers();
        message.classList.remove('error');
        message.textContent = 'Live · checking every 5 seconds';
    } catch (error) {
        message.classList.add('error');
        message.textContent = error.message;
    } finally { isLoading = false; }
}

document.getElementById('refresh-button').addEventListener('click', refreshOrders);
refreshOrders();
setInterval(() => { if (!document.hidden) refreshOrders(); }, 5000);
// Timers keep counting between polls, and during a connection problem.
setInterval(updateTimers, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshOrders(); });
