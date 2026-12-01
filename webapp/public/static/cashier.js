(() => {
    const { h, api, send, button, field, input, select, table, modal, confirm, announce, money } = POS;
    const grid = document.getElementById('menu-grid'), error = document.getElementById('cashier-message');
    const dialog = document.getElementById('modal');
    let menu = [], order = [], undo = [], redo = [], category = 'All Items', committing = false;
    const snapshot = () => structuredClone(order);
    const find = id => menu.find(item => Number(item.menu_item_id) === Number(id));
    const cents = item => Math.round(Number(item.price) * 100);
    const SIZE_FACTORS = Object.freeze({ Small: 0.8, Regular: 1, Large: 1.25 });
    const each = line => Math.round(Number(find(line.menuItemId).price) * SIZE_FACTORS[line.size || 'Regular'] * 100) + line.toppings.reduce((sum, id) => sum + cents(find(id)), 0);
    const total = () => order.reduce((sum, line) => sum + each(line) * line.quantity, 0);
    const options = line => {
        const details = [line.size || 'Regular', `${line.sweetness}% sweetness`, line.temperature];
        if (line.temperature === 'Cold') details.push(`${line.ice} ice`);
        if (line.toppings.length) details.push(line.toppings.map(id => find(id).name).join(', '));
        return details.join(' · ');
    };
    function change(action) { undo.push(snapshot()); if (undo.length > 50) undo.shift(); redo = []; action(); drawOrder(); }
    function drawMenu() {
        const normalize = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const search = normalize(document.getElementById('menu-search').value);
        const rows = menu.filter(item => item.category.toLowerCase() !== 'topping' && (category === 'All Items' || item.category === category)
            && normalize(window.POSLanguage ? window.POSLanguage.searchText(item.name) : item.name).includes(search));
        const sort = document.getElementById('menu-sort').value;
        const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        if (sort.startsWith('name-')) rows.sort((a, b) => byName(a, b) * (sort === 'name-desc' ? -1 : 1));
        else if (sort.startsWith('price-')) rows.sort((a, b) => (Number(a.price) - Number(b.price)) * (sort === 'price-desc' ? -1 : 1) || byName(a, b));
        grid.replaceChildren(...(rows.length ? rows.map(item => h('button', { type: 'button', class: 'menu-item', onclick: () => customize(item) }, h('strong', {}, item.name), h('span', {}, money(item.price)))) : [h('p', { class: 'empty' }, 'No matching menu items.')]));
    }
    function drawOrder() {
        const lines = order.map((line, index) => {
            const heading = h('div', { class: 'line-heading' }, h('strong', {}, `${line.quantity} × ${find(line.menuItemId).name}`), h('strong', {}, money(each(line) * line.quantity / 100)));
            const actions = h('div', { class: 'table-actions' }, button('Edit', () => customize(find(line.menuItemId), index)), button('Remove', () => change(() => order.splice(index, 1))));
            return h('div', { class: 'order-line' }, heading, h('p', { class: 'note' }, options(line)), actions);
        });
        document.getElementById('order-lines').replaceChildren(...(lines.length ? lines : [h('p', { class: 'empty' }, 'Select a menu item to start an order.')]));
        document.getElementById('order-total').textContent = money(total() / 100);
        document.getElementById('undo').disabled = !undo.length;
        document.getElementById('redo').disabled = !redo.length;
        document.getElementById('reset-order').disabled = !order.length;
        document.getElementById('checkout').disabled = !order.length;
    }
    function customize(item, index) {
        const existing = index === undefined ? null : order[index];
        const quantity = input(existing?.quantity || 1, 'number', { min: 1, max: 99, step: 1 });
        const size = select(Object.keys(SIZE_FACTORS).map(value => ({ value, label: `${value}${value === 'Small' ? ' · 20% less' : value === 'Large' ? ' · 25% more' : ''}` })), existing?.size || 'Regular');
        const sweetness = select([0, 25, 50, 75, 100, 125, 150].map(value => ({ value, label: `${value}%` })), existing?.sweetness ?? 100);
        const temperature = select(['Cold', 'Hot'].map(value => ({ value, label: value })), existing?.temperature || 'Cold');
        const ice = select(['No', 'Light', 'Regular', 'Extra'].map(value => ({ value, label: `${value} ice` })), existing?.temperature === 'Cold' ? existing.ice : 'Regular');
        const iceField = field('Ice level', ice);
        const updateIce = () => { iceField.hidden = ice.disabled = temperature.value === 'Hot'; };
        temperature.addEventListener('change', updateIce);
        updateIce();
        const toppingControls = menu.filter(topping => topping.category.toLowerCase() === 'topping').map(topping => ({ item: topping,
            control: h('input', { type: 'checkbox', value: topping.menu_item_id, checked: existing?.toppings.includes(Number(topping.menu_item_id)) || false }) }));
        const preview = h('strong'), form = h('form');
        const draft = () => ({ menuItemId: Number(item.menu_item_id), quantity: Number(quantity.value), size: size.value, sweetness: Number(sweetness.value),
            temperature: temperature.value, ice: temperature.value === 'Hot' ? 'No' : ice.value,
            toppings: toppingControls.filter(row => row.control.checked).map(row => Number(row.item.menu_item_id)) });
        const updatePrice = () => { const line = draft(); preview.textContent = `Item Total: ${money(each(line) * (Number.isFinite(line.quantity) ? line.quantity : 0) / 100)}`; };
        form.append(h('div', { class: 'form-row' }, field('Quantity', quantity), field('Drink size', size)),
            field('Sweetness', sweetness), h('div', { class: 'form-row' }, field('Temperature', temperature), iceField));
        if (toppingControls.length) form.append(h('fieldset', {}, h('legend', {}, 'Toppings'), h('div', { class: 'checkbox-list' }, toppingControls.map(({ item: topping, control }) => h('label', {}, control, `${topping.name} (+${money(topping.price)})`)))));
        const save = h('button', { type: 'submit', class: 'primary' }, existing ? 'Update Item' : 'Add to Order');
        form.append(preview, h('div', { class: 'dialog-footer' }, button('Cancel', () => dialog.close()), save));
        form.addEventListener('input', updatePrice); updatePrice();
        form.addEventListener('submit', event => {
            event.preventDefault(); const line = draft();
            change(() => {
                if (existing) order[index] = line;
                else {
                    const match = order.find(row => row.menuItemId === line.menuItemId && row.size === line.size && row.temperature === line.temperature && row.ice === line.ice && row.sweetness === line.sweetness && [...row.toppings].sort().join(',') === [...line.toppings].sort().join(',') && row.quantity + line.quantity <= 99);
                    if (match) match.quantity += line.quantity; else order.push(line);
                }
            });
            dialog.close(); announce(`${item.name} ${existing ? 'updated' : 'added'}.`);
        });
        modal(existing ? `Edit ${item.name}` : item.name, form, [], { showClose: false });
    }
    function checkout() {
        const summary = table(['Menu Item', 'Quantity', 'Amount'], order.map(line => [h('div', {}, h('strong', {}, find(line.menuItemId).name), h('p', { class: 'note' }, options(line))), line.quantity, money(each(line) * line.quantity / 100)]));
        const checkoutError = h('p', { class: 'error', role: 'alert' });
        const complete = button('Complete Order', async () => {
            if (committing) return;
            committing = true; complete.disabled = true; back.disabled = true; checkoutError.textContent = '';
            try {
                const result = await send('/api/orders', 'POST', { lines: order });
                order = []; undo = []; redo = []; drawOrder();
                modal('Order Complete', h('div', { class: 'stack' }, h('h3', {}, `Order #${result.order_id}`), h('p', {}, `Total: ${money(result.total)}`), h('p', {}, 'The order has been recorded and inventory updated.')),
                    [button('Start New Order', () => dialog.close(), true)], { showClose: false });
                announce(`Order ${result.order_id} completed.`);
            } catch (err) { checkoutError.textContent = err.message; }
            finally { committing = false; complete.disabled = false; back.disabled = false; }
        }, true);
        const back = button('Back to Order', () => dialog.close());
        modal('Review Order', h('div', { class: 'stack' }, summary, h('div', { class: 'order-total' }, h('span', {}, 'Total'), h('strong', {}, money(total() / 100))), checkoutError), [back, complete], { showClose: false });
    }
    dialog.addEventListener('cancel', event => { if (committing) event.preventDefault(); });
    document.getElementById('menu-search').addEventListener('input', drawMenu);
    document.getElementById('menu-sort').addEventListener('change', drawMenu);
    document.addEventListener('translation:updated', () => {
        if (document.getElementById('menu-search').value.trim()) drawMenu();
    });
    document.getElementById('undo').addEventListener('click', () => { if (undo.length) { redo.push(snapshot()); order = undo.pop(); drawOrder(); } });
    document.getElementById('redo').addEventListener('click', () => { if (redo.length) { undo.push(snapshot()); order = redo.pop(); drawOrder(); } });
    document.getElementById('reset-order').addEventListener('click', () => confirm('Reset Order', 'Remove all items from this order?', async () => change(() => { order = []; }), 'Reset Order'));
    document.getElementById('checkout').addEventListener('click', checkout);
    async function load() {
        error.replaceChildren();
        try {
            menu = await api('/api/menu');
            const categories = ['All Items', ...new Set(menu.filter(item => item.category.toLowerCase() !== 'topping').map(item => item.category))];
            const buttons = categories.map(name => {
                const control = button(name, () => { category = name; buttons.forEach(other => other.setAttribute('aria-pressed', String(other === control))); drawMenu(); });
                control.setAttribute('aria-pressed', String(name === category)); return control;
            });
            document.getElementById('categories').replaceChildren(...buttons);
            drawMenu(); drawOrder();
        } catch (err) { error.append(h('p', {}, err.message), button('Try Again', load)); grid.replaceChildren(); }
    }
    drawOrder(); load();
})();
