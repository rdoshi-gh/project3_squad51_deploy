/* Shared DOM helpers keep database text out of HTML strings. */
window.POS = (() => {
    const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(value) || 0);
    const numeric = value => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(Number(value) || 0);
    const dateTime = value => {
        if (!value) return '—';

        const timestamp = typeof value === 'string' &&
            !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
            ? `${value}Z`
            : value;

        return new Date(timestamp).toLocaleString();
    };
    function presetDates(range, days) {
        const first = new Date(`${range.last}T00:00:00Z`);
        if (days !== null) first.setUTCDate(first.getUTCDate() - days + 1);
        return { start: days === null ? range.first : first.toISOString().slice(0, 10), end: range.last };
    }
    function h(tag, attrs = {}, ...children) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs)) {
            if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
            else if (key === 'class') element.className = value;
            else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden') element[key] = value;
            else if (value !== undefined && value !== null) element.setAttribute(key, value);
        }
        for (const child of children.flat(Infinity)) {
            if (child !== undefined && child !== null) element.append(child instanceof Node ? child : String(child));
        }
        return element;
    }
    async function api(url, options = {}) {
        const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
        let data;
        try { data = await response.json(); } catch { throw new Error('The server returned an unreadable response. Please try again.'); }
        if (!response.ok) {
            if (response.status === 401 && document.body.dataset.view) location.assign(`/${document.body.dataset.view}/login`);
            throw new Error(data.error || 'Unable to complete this action.');
        }
        return data;
    }
    const send = (url, method, body) => api(url, { method, body: JSON.stringify(body || {}) });
    const button = (label, action, primary = false) => h('button', { type: 'button', class: primary ? 'primary' : '', onclick: action }, label);
    function field(label, control) {
        if (!control.id) control.id = `field-${++field.count}`;
        return h('div', { class: 'field' }, h('label', { for: control.id }, label), control);
    }
    field.count = 0;
    const input = (value = '', type = 'text', attrs = {}) => h('input', { type, value, required: true, ...attrs });
    function select(options, value) {
        const control = h('select', {}, options.map(option => h('option', { value: String(option.value) }, option.label)));
        if (value !== undefined) control.value = String(value);
        return control;
    }
    // Styled native radios keep one-tap controls usable by keyboard and screen reader.
    let groups = 0;
    function choices(legend, values, selected, content = value => value) {
        const name = `option-${++groups}`;
        return h('fieldset', { class: 'choice-group' }, h('legend', {}, legend), h('div', { class: 'choice-options' },
            values.map(value => h('label', { class: 'choice' },
                h('input', { type: 'radio', name, value: String(value), checked: String(value) === String(selected) }), content(value)))));
    }
    const picked = group => group.querySelector('input:checked').value;
    // Food items (category "Food") have no size, sweetness, temperature, ice, or toppings.
    const isFood = item => String(item?.category || '').trim().toLowerCase() === 'food';
    const isWater = item => /^(?:bottled\s+)?water$/i.test(item.name.trim()) || item.category.trim().toLowerCase() === 'water';
    const hasTemperatureChoice = item => !isWater(item) && item.category.trim().toLowerCase() !== 'smoothie';
    const hasIceChoice = (item, temperature) => temperature === 'Cold' && hasTemperatureChoice(item);
    function stepper(value, label, onChange) {
        const number = h('input', { type: 'number', value, min: 1, max: 99, step: 1, inputmode: 'numeric', required: true, 'aria-label': label });
        const step = (delta, text) => h('button', { type: 'button', class: 'stepper-button', 'aria-label': `${text} ${label[0].toLowerCase()}${label.slice(1)}`,
            onclick: () => { number.value = Math.min(99, Math.max(1, (Number(number.value) || 1) + delta)); sync(); onChange(Number(number.value), delta); } }, delta < 0 ? '−' : '+');
        const minus = step(-1, 'Decrease'), plus = step(1, 'Increase');
        const sync = () => { minus.disabled = Number(number.value) <= 1; plus.disabled = Number(number.value) >= 99; };
        number.addEventListener('input', sync); sync();
        return { number, control: h('div', { class: 'stepper' }, minus, number, plus) };
    }
    const panel = (title, ...children) => h('section', { class: 'panel' }, title ? h('h2', {}, title) : null, ...children);
    function table(columns, rows, empty = 'No records found.', { sortable = false } = {}) {
        const body = h('tbody');
        const render = values => {
            body.replaceChildren(...(values.length ? values.map(row => h('tr', {}, row.map(value => h('td', {}, value)))) : [h('tr', {}, h('td', { colspan: columns.length, class: 'empty' }, empty))]));
        };
        let active = -1, descending = false;
        const heads = columns.map((column, index) => {
            const th = h('th', { scope: 'col' });
            if (sortable) th.append(button(column, () => {
                descending = active === index ? !descending : false;
                active = index;
                heads.forEach(head => head.removeAttribute('aria-sort'));
                th.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
                const sorted = [...rows].sort((a, b) => {
                    const av = a[index], bv = b[index];
                    const an = Number(String(av).replace(/[$,]/g, '')), bn = Number(String(bv).replace(/[$,]/g, ''));
                    const compare = String(av).trim() && String(bv).trim() && Number.isFinite(an) && Number.isFinite(bn)
                        ? an - bn : String(av).localeCompare(String(bv), undefined, { numeric: true });
                    return compare * (descending ? -1 : 1);
                });
                render(sorted);
            }));
            else th.append(column);
            th.querySelector('button')?.classList.add('sort-button');
            return th;
        });
        render(rows);
        return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, heads)), body));
    }
    const metrics = values => h('div', { class: 'metrics' }, values.map(({ label, value }) => h('div', { class: 'metric' }, h('span', {}, label), h('strong', {}, value))));
    function chart({ title, unit, points, series = [{ key: 'value', label: 'Amount' }] }) {
        const valueOf = (point, key) => Math.max(0, Number(point[key]) || 0);
        const max = points.reduce((largest, point) => Math.max(largest, ...series.map(item => valueOf(point, item.key))), 1);
        const format = value => unit === 'USD' ? money(value) : `${numeric(value)} ${unit || ''}`.trim();
        return h('section', { 'aria-label': title }, h('h3', {}, title),
            ...(series.length > 1 ? [h('div', { class: 'chart-legend' }, series.map((item, index) =>
                h('span', { class: `chart-series-${index}` }, item.label)))] : []),
            points.length ? h('div', { class: 'chart' }, points.map(point =>
                h('div', { class: 'chart-item' }, h('strong', { class: 'chart-label' }, point.label),
                    series.map((item, index) => h('div', { class: `chart-row chart-series-${index}` },
                        h('span', {}, item.label),
                        h('div', { class: 'chart-track' }, h('progress', { max, value: valueOf(point, item.key),
                            'aria-label': `${point.label}, ${item.label}: ${format(valueOf(point, item.key))}` })),
                        h('span', { class: 'chart-value' }, format(valueOf(point, item.key))))))))
                : h('p', { class: 'empty' }, 'No data available for this chart.'));
    }
    function rewardProgress(balance, catalog) {
        const points = Number(balance);
        const rewards = (Array.isArray(catalog) ? catalog : [])
            .filter(reward => Number.isInteger(reward.points) && reward.points > 0)
            .sort((a, b) => a.points - b.points);
        if (!Number.isInteger(points) || points < 0 || !rewards.length) return null;
        const next = rewards.find(reward => reward.points > points);
        const available = rewards.filter(reward => reward.points <= points).at(-1);
        const target = next || rewards.at(-1);
        const remaining = next ? next.points - points : 0;
        return h('section', { class: 'reward-progress', 'aria-label': 'Your rewards progress' },
            h('h3', {}, next ? 'Your next reward' : 'All reward tiers unlocked'),
            next ? h('p', {}, `${numeric(remaining)} more ${remaining === 1 ? 'point' : 'points'} until ${next.label}.`)
                : h('p', {}, 'You have enough points for every reward tier.'),
            h('progress', { max: target.points, value: Math.min(points, target.points),
                'aria-label': `Progress toward ${target.label}: ${numeric(Math.min(points, target.points))} of ${numeric(target.points)} points` }),
            available ? h('p', { class: 'reward-progress-available' }, `Points available for: ${available.label}.`) : null,
            h('p', { class: 'reward-progress-note' }, 'Based on your redeemable balance. Rewards apply at checkout when your order total qualifies.'));
    }
    function modal(title, content, footer = [], { showClose = true } = {}) {
        const dialog = document.getElementById('modal');
        document.getElementById('modal-body').replaceChildren(h('div', { class: 'dialog-header' }, h('h2', { id: 'modal-title' }, title), showClose ? button('Close', () => dialog.close()) : null), content,
            ...(footer.length ? [h('div', { class: 'dialog-footer' }, footer)] : []));
        if (!dialog.open) dialog.showModal();
        else dialog.querySelector('button, input, select')?.focus();
        return dialog;
    }
    function confirm(title, message, action, label = 'Delete') {
        const error = h('p', { class: 'error', role: 'alert' });
        const submit = button(label, async () => {
            submit.disabled = true;
            try { await action(); document.getElementById('modal').close(); announce('Change saved.'); }
            catch (err) { error.textContent = err.message; }
            finally { submit.disabled = false; }
        }, true);
        modal(title, h('div', { class: 'stack' }, h('p', {}, message), error), [button('Cancel', () => document.getElementById('modal').close()), submit], { showClose: false });
    }
    function announce(message) { const target = document.getElementById('announcement'); if (target) target.textContent = message; }
    document.getElementById('profile')?.addEventListener('click', event => {
        const employee = event.currentTarget.dataset;
        modal('User Profile', h('div', { class: 'stack' }, h('strong', { translate: 'no' }, employee.name), h('p', {}, `Role: ${employee.role}`), h('p', {}, `Employee #${employee.employeeId}`)));
    });
    document.getElementById('logout')?.addEventListener('click', () => confirm('Log Out', 'Leave this workspace?', async () => {
        const result = await send('/api/logout', 'POST');
        location.replace(result.location || '/');
    }, 'Log Out'));
    return { h, api, send, button, field, input, select, choices, picked, isFood, isWater, hasTemperatureChoice, hasIceChoice, stepper, panel, table, metrics, chart, rewardProgress, modal, confirm, announce, money, numeric, dateTime, presetDates };
})();
