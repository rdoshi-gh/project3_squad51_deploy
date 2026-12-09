(() => {
    const { choices, picked, isFood, isWater, hasTemperatureChoice, hasIceChoice, stepper } = window.POS;
    async function refreshWeather() {
        const cards = document.querySelectorAll('.kiosk-weather');
        try {
            const response = await fetch('/api/kiosk/weather');
            const weather = await response.json();
            cards.forEach(card => {
                if (weather.location) card.querySelector('.kiosk-weather-location').textContent = weather.location;
            });
            if (!response.ok) throw new Error('Unavailable');
            const code = weather.conditionId;
            const icon = code < 300 ? 'ϟ' : code < 600 ? '☂' : code < 700 ? '❄' : code < 800 ? '≋' : code === 800 ? (weather.night ? '☾' : '☀') : '☁';
            cards.forEach(card => {
                card.querySelector('.kiosk-weather-icon').textContent = icon;
                card.querySelector('.kiosk-weather-temp').textContent = `${weather.temperature}°F`;
                card.querySelector('.kiosk-weather-description').textContent = weather.description;
                card.querySelector('.kiosk-weather-detail').textContent = `Feels like ${weather.feelsLike}°F · Made for a tea break`;
            });
        } catch {
            cards.forEach(card => {
                card.querySelector('.kiosk-weather-icon').textContent = '☁';
                card.querySelector('.kiosk-weather-temp').textContent = '';
                card.querySelector('.kiosk-weather-description').textContent = 'Weather taking a little break';
                card.querySelector('.kiosk-weather-detail').textContent = 'Your favorite tea is still on the menu.';
            });
        }
    }
    refreshWeather();
    setInterval(refreshWeather, 10 * 60 * 1000);
    const grid = document.getElementById('kiosk-menu-grid');
    const message = document.getElementById('kiosk-message');
    const categoriesHost = document.getElementById('kiosk-categories');
    const search = document.getElementById('kiosk-search');
    const dialog = document.getElementById('kiosk-dialog');
    const dialogBody = document.getElementById('kiosk-dialog-body');
    const welcome = document.getElementById('kiosk-welcome-screen');
    const orderScreen = document.getElementById('kiosk-order-screen');
    const cartBar = document.getElementById('kiosk-cart-bar');
    const cartHint = document.getElementById('kiosk-cart-hint');
    const cartIcon = cartBar.querySelector('.kiosk-cart-icon');
    let cartFeedbackTimer, cartAnimation;
    const nameInput = document.getElementById('kiosk-customer-name');
    const nameError = document.getElementById('kiosk-name-error');

    const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(value) || 0);
    const make = (tag, attrs = {}, ...children) => {
        const node = document.createElement(tag);
        Object.entries(attrs).forEach(([key, value]) => {
            if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
            else if (key === 'class') node.className = value;
            else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') node[key] = value;
            else if (value !== undefined && value !== null) node.setAttribute(key, value);
        });
        children.flat().filter(child => child !== null && child !== undefined).forEach(child => node.append(child instanceof Node ? child : document.createTextNode(String(child))));
        return node;
    };
    const button = (label, action, primary = false) => make('button', { type: 'button', class: primary ? 'kiosk-primary' : 'kiosk-secondary', onclick: action }, label);
    const SIZE_FACTORS = Object.freeze({ Small: 0.8, Regular: 1, Large: 1.25 });
    let menu = [], cart = [], activeCategory = 'All drinks', busy = false, orderComplete = false, customerName = '';
    // The explicit scan URL opens the public menu as a guest; normal entry still asks for a name.
    if (document.body.dataset.scanOrdering === 'true') customerName = 'Boba fan';
    // Rewards: catalog and balance come from the server; only signed-in customers can redeem.
    let rewards = { signedIn: false, points: 0, rewards: [] }, selectedRewardId = null;
    const pluralPoints = count => `${count} ${count === 1 ? 'point' : 'points'}`;
    const rewardUsable = (reward, subtotalCents) => rewards.signedIn && rewards.points >= reward.points && Math.round(reward.discount * 100) <= subtotalCents;
    const selectedReward = () => {
        const reward = rewards.rewards.find(row => row.id === selectedRewardId);
        if (reward && rewardUsable(reward, cartCents())) return reward;
        selectedRewardId = null;
        return null;
    };
    const discountCents = () => { const reward = selectedReward(); return reward ? Math.round(reward.discount * 100) : 0; };
    const findItem = id => menu.find(item => Number(item.menu_item_id) === Number(id));
    const isTopping = item => String(item.category).toLowerCase() === 'topping';
    const drinks = () => menu.filter(item => !isTopping(item));
    const cents = item => Math.round(Number(item.price) * 100);
    const drinkCents = (item, size) => Math.round(Number(item.price) * SIZE_FACTORS[size || 'Regular'] * 100);
    const lineCents = line => drinkCents(findItem(line.menuItemId), line.size) + line.toppings.reduce((sum, id) => sum + cents(findItem(id)), 0);
    const cartCents = () => cart.reduce((sum, line) => sum + lineCents(line) * line.quantity, 0);
    // Items added after the original menu can have different IDs across databases.
    const namedPhotos = new Map([
        ['christmas tea', 'christmas-tea'],
        ['water', 'water'],
        ['bamboo charcoal milk tea', 'bamboo-charcoal-milk-tea'],
        ['popcorn chicken', 'popcorn-chicken']
    ]);
    function drinkArt(item) {
        const placeholder = make('span', { class: 'kiosk-drink-placeholder' });
        const art = make('div', { class: 'kiosk-drink-art', 'aria-hidden': 'true' }, placeholder);
        const id = Number(item.menu_item_id);
        const photoFile = namedPhotos.get(item.name.trim().toLowerCase())
            ?? (Number.isInteger(id) && id >= 1 && id <= 19 ? id : null);
        if (photoFile !== null) {
            const photo = make('img', { alt: '', loading: 'lazy', decoding: 'async',
                onload: () => { photo.classList.add('is-loaded'); placeholder.hidden = true; },
                onerror: () => photo.remove() });
            photo.src = `/static/drinks/${photoFile}.webp`;
            art.append(photo);
        }
        return art;
    }
    const optionsText = line => {
        if (isFood(findItem(line.menuItemId)) || isWater(findItem(line.menuItemId))) return '';
        const details = [line.size || 'Regular', `${line.sweetness}% sweetness`, line.temperature];
        if (hasIceChoice(findItem(line.menuItemId), line.temperature)) details.push(`${line.ice} ice`);
        const toppings = line.toppings.map(id => findItem(id)?.name).filter(Boolean);
        if (toppings.length) details.push(toppings.join(', '));
        return details.join(' · ');
    };
    function announce(text) { document.getElementById('kiosk-announcement').textContent = text; }
    function showDialog(title, content, { item, illustration } = {}) {
        const heading = make('h2', { id: 'kiosk-dialog-title', tabindex: -1, autofocus: '' }, title);
        let header = heading;
        if (item) {
            header = make('header', { class: 'kiosk-customize-heading' }, drinkArt(item),
                make('div', {}, make('p', {}, item.category), heading), button('Cancel', () => dialog.close()));
        } else if (illustration) {
            header = make('header', { class: 'kiosk-confirmation-heading' }, illustration, heading);
        }
        dialog.classList.toggle('kiosk-customize-dialog', Boolean(item));
        dialogBody.replaceChildren(header, content);
        dialog.scrollTop = 0;
        if (!dialog.open) dialog.showModal();
        heading.focus({ preventScroll: true });
    }
    function drawCategories() {
        const names = ['All drinks', ...new Set(drinks().map(item => item.category))];
        categoriesHost.replaceChildren(...names.map(name => {
            const control = make('button', { type: 'button', 'aria-pressed': String(name === activeCategory), onclick: () => {
                activeCategory = name;
                drawCategories();
                drawMenu();
            } }, name);
            return control;
        }));
    }
    function drawMenu() {
        const normalize = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const query = normalize(search.value.trim());
        const searchable = text => window.POSLanguage ? window.POSLanguage.searchText(text) : text;
        const rows = drinks().filter(item => (activeCategory === 'All drinks' ? !isFood(item) : item.category === activeCategory) && normalize(`${searchable(item.name)} ${searchable(item.category)}`).includes(query));
        const sort = document.getElementById('kiosk-sort').value;
        const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        if (sort.startsWith('name-')) rows.sort((a, b) => byName(a, b) * (sort === 'name-desc' ? -1 : 1));
        else if (sort.startsWith('price-')) rows.sort((a, b) => (Number(a.price) - Number(b.price)) * (sort === 'price-desc' ? -1 : 1) || byName(a, b));
        grid.replaceChildren(...(rows.length ? rows.map(item => {
            const art = drinkArt(item);
            const action = isWater(item) ? 'Order' : 'Customize';
            const add = make('button', { type: 'button', class: 'kiosk-add-drink', 'aria-label': `${action} ${item.name}, ${money(item.price)}`, onclick: () => customize(item) }, action);
            return make('article', { class: 'kiosk-drink-card' }, art, make('p', {}, item.category), make('h3', {}, item.name), make('div', { class: 'kiosk-card-bottom' }, make('strong', { class: 'kiosk-price' }, money(item.price)), add));
        }) : [make('p', { class: 'kiosk-empty' }, 'No drinks match that search. Try another name or category.') ]));
    }
    function drawCartSummary() {
        window.clearTimeout(cartFeedbackTimer);
        cartBar.classList.remove('kiosk-cart-confirmed');
        const count = cart.reduce((sum, line) => sum + line.quantity, 0);
        document.getElementById('kiosk-cart-count').textContent = count;
        document.getElementById('kiosk-cart-total').textContent = money(cartCents() / 100);
        document.getElementById('kiosk-cart-label').textContent = count ? `${count} ${count === 1 ? 'item' : 'items'} in your order` : 'Your order is waiting';
        cartHint.textContent = count ? 'Looking good. Ready when you are.' : 'Add a drink to get started';
        document.getElementById('kiosk-review').disabled = !count || busy;
    }
    function confirmAdd() {
        cartBar.classList.add('kiosk-cart-confirmed');
        cartHint.textContent = 'Added to order';
        if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            cartAnimation?.cancel();
            cartAnimation = cartIcon.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.17)' }, { transform: 'scale(1)' }],
                { duration: 300, easing: 'ease-out' });
        }
        cartFeedbackTimer = window.setTimeout(drawCartSummary, 1800);
    }
    function customize(item, editIndex = -1) {
        const existing = editIndex >= 0 ? cart[editIndex] : null;
        const food = isFood(item);
        const water = isWater(item);
        const { number: quantity, control: quantityControl } = stepper(existing?.quantity || 1, 'Quantity', () => preview());
        const size = choices('Drink size', Object.keys(SIZE_FACTORS), existing?.size || 'Regular', value => [
            make('span', {}, value), make('small', { translate: 'no' }, money(drinkCents(item, value) / 100))
        ]);
        const sweetness = choices('Sweetness', [0, 25, 50, 75, 100, 125, 150], existing?.sweetness ?? 100, value => make('span', { translate: 'no' }, `${value}%`));
        sweetness.classList.add('kiosk-sweetness');
        const temperature = hasTemperatureChoice(item) ? choices('Temperature', ['Cold', 'Hot'], existing?.temperature || 'Cold') : null;
        temperature?.classList.add('kiosk-temperature');
        const selectedTemperature = () => temperature ? picked(temperature) : 'Cold';
        const ice = choices('Ice level', ['No', 'Light', 'Regular', 'Extra'], existing?.temperature === 'Cold' ? existing.ice : 'Regular', value => `${value} ice`);
        const updateIce = () => { ice.hidden = ice.disabled = !hasIceChoice(item, selectedTemperature()); };
        temperature?.addEventListener('change', updateIce);
        updateIce();
        const toppingControls = menu.filter(isTopping).map(topping => {
            const check = make('input', { type: 'checkbox', value: topping.menu_item_id, checked: existing?.toppings.includes(Number(topping.menu_item_id)) || false });
            return { topping, check };
        });
        const price = make('strong', { class: 'kiosk-add-price', translate: 'no' });
        const announcedPrice = make('span', { translate: 'no' });
        const form = make('form', { class: 'kiosk-customize-form' });
        const quantityField = make('div', { class: 'kiosk-item-quantity' }, make('span', { class: 'field-label', 'aria-hidden': 'true' }, 'Quantity'), quantityControl);
        const toppings = toppingControls.length ? make('fieldset', { class: 'kiosk-customize-toppings' }, make('legend', {}, 'Optional toppings'),
            make('div', { class: 'kiosk-topping-options' }, toppingControls.map(({ topping, check }) => make('label', {}, check,
                make('span', {}, make('span', {}, topping.name), make('small', { translate: 'no' }, `+${money(topping.price)}`)))))) : null;
        if (!food && !water) form.append(make('div', { class: 'kiosk-customize-options' },
            make('div', { class: 'kiosk-customize-grid' }, size, temperature, sweetness, ice), toppings));
        const preview = () => {
            const drinkTotal = drinkCents(item, food || water ? 'Regular' : picked(size));
            const toppingTotal = food || water ? 0 : toppingControls.filter(row => row.check.checked).reduce((sum, row) => sum + cents(row.topping), 0);
            const amount = money((drinkTotal + toppingTotal) * Math.max(1, Number(quantity.value) || 1) / 100);
            if (price.textContent !== amount) {
                price.textContent = amount;
                announcedPrice.textContent = amount;
            }
        };
        const subtotalStatus = make('div', { class: 'sr-only', role: 'status', 'aria-atomic': 'true' },
            make('span', {}, 'Item subtotal'), ' ', announcedPrice);
        const submit = make('button', { type: 'submit', class: 'kiosk-primary' },
            make('span', {}, existing ? 'Save changes' : 'Add to order'), price);
        form.append(make('div', { class: 'kiosk-customize-footer' }, quantityField, subtotalStatus, submit));
        form.addEventListener('input', preview);
        form.addEventListener('submit', event => {
            event.preventDefault();
            const count = Number(quantity.value);
            if (!Number.isInteger(count) || count < 1 || count > 99) { quantity.focus(); return; }
            const line = { menuItemId: Number(item.menu_item_id), quantity: count, size: picked(size), sweetness: Number(picked(sweetness)),
                temperature: selectedTemperature(), ice: ice.disabled ? 'No' : picked(ice),
                toppings: toppingControls.filter(row => row.check.checked).map(row => Number(row.topping.menu_item_id)) };
            if (food || water) Object.assign(line, { size: 'Regular', sweetness: water ? 0 : 100, temperature: 'Cold', ice: 'No', toppings: [] });
            if (existing) cart[editIndex] = line;
            else {
                const match = cart.find(row => row.menuItemId === line.menuItemId && row.size === line.size && row.temperature === line.temperature && row.ice === line.ice && row.sweetness === line.sweetness && [...row.toppings].sort().join(',') === [...line.toppings].sort().join(',') && row.quantity + line.quantity <= 99);
                if (match) match.quantity += line.quantity; else cart.push(line);
            }
            dialog.close(); drawCartSummary();
            if (!existing) confirmAdd();
            announce(existing ? `${item.name} updated in your order.` : `${item.name} added to your order.`);
        });
        preview();
        showDialog(item.name, form, { item });
    }
    function reviewCart() {
        const list = make('div', { class: 'kiosk-review-lines' });
        const renderLines = () => {
            list.replaceChildren(...(cart.length ? cart.map((line, index) => {
                const item = findItem(line.menuItemId);
                const quantityControls = make('div', { class: 'kiosk-quantity-controls' },
                    make('button', { type: 'button', class: 'kiosk-quantity-button', 'aria-label': `Decrease quantity of ${item.name}`, onclick: () => {
                        if (line.quantity > 1) line.quantity--; else cart.splice(index, 1);
                        drawCartSummary(); renderLines();
                    } }, '−'),
                    make('strong', { class: 'kiosk-quantity-number' }, line.quantity),
                    make('button', { type: 'button', class: 'kiosk-quantity-button', 'aria-label': `Increase quantity of ${item.name}`, disabled: line.quantity >= 99, onclick: () => {
                        if (line.quantity < 99) line.quantity++;
                        drawCartSummary(); renderLines();
                    } }, '+')
                );
                const details = make('div', {}, make('strong', {}, item.name), make('p', {}, optionsText(line)), quantityControls,
                    make('div', { class: 'kiosk-line-actions' }, button('Edit', () => customize(item, index)), button('Remove', () => {
                        cart.splice(index, 1); drawCartSummary(); renderLines();
                    }))
                );
                return make('div', { class: 'kiosk-cart-line' }, details, make('strong', {}, money(lineCents(line) * line.quantity / 100)));
            }) : [make('p', { class: 'kiosk-empty' }, 'Your order is empty. Add a drink to continue.') ]));
            renderRewards();
            const off = discountCents();
            subtotal.textContent = money(cartCents() / 100);
            discount.textContent = `−${money(off / 100)}`;
            subtotalRow.hidden = discountRow.hidden = !off;
            total.textContent = money((cartCents() - off) / 100);
            place.disabled = !cart.length || busy;
        };
        const subtotal = make('strong', {}, '');
        const discount = make('strong', {}, '');
        const discountRow = make('div', { class: 'kiosk-subtotal-row kiosk-discount-row' }, make('span', {}, 'Reward'), discount);
        const subtotalRow = make('div', { class: 'kiosk-subtotal-row' }, make('span', {}, 'Subtotal'), subtotal);
        const rewardsHost = make('div');
        const renderRewards = () => {
            if (!rewards.signedIn || !rewards.rewards.length) { rewardsHost.replaceChildren(); return; }
            const subtotalCents = cartCents();
            const active = selectedReward();
            const options = rewards.rewards.map(reward => {
                const usable = rewardUsable(reward, subtotalCents);
                const hint = rewards.points < reward.points ? `Need ${reward.points - rewards.points} more` : !usable ? 'Order total too low' : pluralPoints(reward.points);
                return make('button', { type: 'button', class: 'kiosk-reward-option', 'aria-pressed': String(active?.id === reward.id), disabled: !usable || busy,
                    onclick: () => { selectedRewardId = active?.id === reward.id ? null : reward.id; renderLines(); announce(selectedRewardId ? `${reward.label} applied.` : 'Reward removed.'); } },
                make('strong', {}, reward.label), make('small', {}, hint));
            });
            rewardsHost.replaceChildren(make('fieldset', { class: 'kiosk-rewards-picker' },
                make('legend', {}, `Redeem points · you have ${pluralPoints(rewards.points)}`),
                make('div', { class: 'kiosk-reward-options' }, options)));
        };
        const error = make('p', { class: 'kiosk-message', role: 'alert' });
        const place = make('button', { type: 'button', class: 'kiosk-primary', onclick: () => placeOrder(error, place, renderLines), disabled: busy }, 'Place order');
        const total = make('strong', {}, '');
        const content = make('div', { class: 'kiosk-form-stack' }, list, rewardsHost, error, subtotalRow, discountRow, make('div', { class: 'kiosk-grand-total' }, make('span', {}, 'Order total'), total), make('div', { class: 'kiosk-dialog-actions' }, button('Keep browsing', () => dialog.close()), place));
        renderLines(); showDialog('One last look', content);
    }
    async function placeOrder(error, submit, renderLines) {
        if (busy) return;
        busy = true; submit.disabled = true; drawCartSummary(); error.textContent = '';
        try {
            const response = await fetch('/api/kiosk/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customerName, lines: cart, ...(selectedReward() ? { rewardId: selectedRewardId } : {}) }) });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'We could not place your order. Please try again.');
            cart = []; selectedRewardId = null; drawCartSummary();
            const rewarded = result.points !== undefined;
            orderComplete = true;
            const redeemedNote = result.pointsRedeemed ? `You redeemed ${pluralPoints(result.pointsRedeemed)} for ${money(result.discount)} off. ` : '';
            const pointsNote = rewarded ? `${redeemedNote}You earned ${pluralPoints(result.pointsEarned)} and now have ${result.points}.` : '';
            const confirmation = make('div', { class: 'kiosk-form-stack kiosk-order-confirmation' },
                make('p', {}, 'Thank you! Your order has been sent to our team.'),
                make('div', { class: 'kiosk-grand-total' }, make('span', {}, `Order #${result.order_id}`),
                    make('strong', {}, money(result.total))),
                rewarded ? make('p', { class: 'kiosk-points-earned' }, pointsNote) : null,
                make('div', { class: 'kiosk-dialog-actions' }, button('Start a new order', () => dialog.close(), true)));
            const illustration = make('div', { class: 'kiosk-celebration', 'aria-hidden': 'true' },
                make('div', { class: 'kiosk-celebration-drink' },
                    make('span', { class: 'kiosk-celebration-cup' }),
                    make('span', { class: 'kiosk-celebration-seal' }),
                    make('span', { class: 'kiosk-celebration-straw' }),
                    make('div', { class: 'kiosk-celebration-splash' },
                        Array.from({ length: 3 }, () => make('span')))));
            showDialog('Order placed', confirmation, { illustration });
            announce(`Order ${result.order_id} placed successfully. ${pointsNote}`);
        } catch (err) {
            error.textContent = err.message;
            await loadRewards();
        } finally {
            busy = false;
            drawCartSummary();
            if (submit.isConnected) renderLines();
        }
    }
    document.getElementById('kiosk-name-form').addEventListener('submit', event => {
        event.preventDefault(); nameError.textContent = '';
        const value = nameInput.value.trim();
        if (!value || value.length > 40) { nameError.textContent = 'Please enter a name (up to 40 characters).'; nameInput.focus(); return; }
        customerName = value; document.getElementById('kiosk-name-greeting').textContent = customerName;
        welcome.hidden = true;
        orderScreen.hidden = cartBar.hidden = document.getElementById('kiosk-order-badge').hidden = false;
        drawCartSummary();
        document.getElementById('kiosk-menu').scrollIntoView({ behavior: 'smooth' });
    });
    document.getElementById('kiosk-review').addEventListener('click', reviewCart);
    search.addEventListener('input', drawMenu);
    document.getElementById('kiosk-sort').addEventListener('change', drawMenu);
    document.addEventListener('translation:updated', () => { if (search.value.trim()) drawMenu(); });
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    // The kiosk is shared, so closing the confirmation (by button or Escape) reloads the
    // welcome screen. This clears a guest's name and shows that a rewards member is signed out.
    dialog.addEventListener('close', () => { if (orderComplete) location.assign('/kiosk'); });
    async function loadMenu() {
        message.textContent = ''; grid.replaceChildren(make('p', { class: 'kiosk-empty' }, 'Getting the good stuff ready…'));
        try {
            const response = await fetch('/api/kiosk/menu'); const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'We could not load the menu.');
            menu = data; drawCategories(); drawMenu(); drawCartSummary();
            if (!drinks().length) grid.replaceChildren(make('p', { class: 'kiosk-empty' }, 'Our menu is taking a little break. Please check back soon.'));
        } catch (error) { message.textContent = error.message; grid.replaceChildren(button('Try again', loadMenu)); }
    }
    async function loadRewards() {
        try {
            const response = await fetch('/api/kiosk/rewards');
            if (response.ok) rewards = await response.json();
        } catch { /* Rewards are optional; ordering still works without them. */ }
        document.querySelectorAll('[data-reward-progress]').forEach(host => {
            const progress = rewards.signedIn ? window.POS?.rewardProgress(rewards.points, rewards.rewards) : null;
            host.replaceChildren(...(progress ? [progress] : []));
            host.hidden = !progress;
        });
    }
    drawCartSummary(); loadMenu(); loadRewards();
})();
