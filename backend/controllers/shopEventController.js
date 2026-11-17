import mongoose from 'mongoose';
import ShopEvent, { SHOP_EVENT_RETENTION_DAYS } from '../models/ShopEvent.js';
import Product from '../models/Product.js';
import Cart from '../models/Cart.js';
import Order from '../models/Order.js';
import User from '../models/User.js';
import { recordShopEvents, requestContextAsync, isBotRequest, formatVariant, getDevice } from '../utils/shopEvents.js';
import { getClientIp } from '../utils/geoState.js';

// Actions the website may report. Views are recorded by the product view
// endpoint and orders by order creation, so neither can be sent from here.
const CLIENT_EVENT_TYPES = new Set(['add_to_cart', 'remove_from_cart', 'quantity_change', 'wishlist_add', 'buy_now', 'checkout_start']);
const FUNNEL_TYPES = ['view', 'add_to_cart', 'checkout_start', 'order'];
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// --- abuse limits (per server process; good enough for one instance) ---
const RATE_LIMIT_PER_MINUTE = 120;
const DEDUPE_WINDOW_MS = 10 * 1000;
const rateBuckets = new Map();
const recentEvents = new Map();

const isRateLimited = (ip) => {
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now - bucket.start > 60 * 1000) {
        rateBuckets.set(ip, { start: now, count: 1 });
        if (rateBuckets.size > 50000) rateBuckets.clear();
        return false;
    }
    bucket.count += 1;
    return bucket.count > RATE_LIMIT_PER_MINUTE;
};

const isDuplicate = (key) => {
    const now = Date.now();
    const last = recentEvents.get(key);
    recentEvents.set(key, now);
    if (recentEvents.size > 50000) {
        for (const [entryKey, at] of recentEvents) {
            if (now - at > DEDUPE_WINDOW_MS) recentEvents.delete(entryKey);
        }
    }
    return Boolean(last && now - last < DEDUPE_WINDOW_MS);
};

// Product names/prices for validation, refreshed every 5 minutes.
let productCache = { at: 0, byId: new Map() };
const getProductLookup = async () => {
    if (Date.now() - productCache.at < 5 * 60 * 1000) return productCache.byId;
    const products = await Product.find({}).select('id name price image').lean();
    productCache = { at: Date.now(), byId: new Map(products.map((product) => [Number(product.id), product])) };
    return productCache.byId;
};

// @desc    Record a shopping action from the website
// @route   POST /api/shop-events
// @access  Public (optional login)
export const trackShopEvent = async (req, res) => {
    // Always answer quickly and the same way: tracking must never affect shopping.
    res.status(204).end();
    try {
        if (isBotRequest(req)) return;
        const ip = getClientIp(req) || 'unknown';
        if (isRateLimited(ip)) return;

        const type = String(req.body?.type || '');
        const productId = Number(req.body?.productId);
        if (!CLIENT_EVENT_TYPES.has(type) || !Number.isFinite(productId)) return;

        const product = (await getProductLookup()).get(productId);
        if (!product) return;

        const variant = formatVariant(req.body?.variant);
        const context = await requestContextAsync(req, req.body?.state);
        const dedupeKey = `${context.sessionId || ip}|${type}|${productId}|${variant}`;
        if (isDuplicate(dedupeKey)) return;

        const quantity = Math.min(100, Math.max(1, Math.round(Number(req.body?.quantity) || 1)));
        const price = Number(req.body?.price);
        recordShopEvents([{
            type,
            productId,
            productName: product.name,
            variant,
            quantity,
            price: Number.isFinite(price) && price > 0 && price < 10000000 ? price : Number(product.price) || 0,
            ...context
        }]);
    } catch (error) {
        console.warn('[shop-events] track failed:', error.message);
    }
};

// --- helpers for the admin views ---

const parseRange = (req) => {
    const now = new Date();
    const end = req.query.end ? new Date(req.query.end) : now;
    const start = req.query.start ? new Date(req.query.start) : new Date(now.getTime() - 29 * DAY_MS);
    const safeEnd = Number.isNaN(end.getTime()) ? now : end;
    const safeStart = Number.isNaN(start.getTime()) ? new Date(now.getTime() - 29 * DAY_MS) : start;
    if (!req.query.end || /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.end))) safeEnd.setHours(23, 59, 59, 999);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.start || ''))) safeStart.setHours(0, 0, 0, 0);
    return { start: safeStart, end: safeEnd };
};

// "Ramesh Kumar" -> "Ramesh K."
const shortName = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '';
    return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

const maskPhone = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 4) return '';
    return `${'•'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`.slice(-10);
};

const percent = (part, whole) => (whole > 0 ? Number(((part / whole) * 100).toFixed(1)) : 0);

// @desc    Shopping activity for the Product Views page
// @route   GET /api/shop-events/insights
// @access  Private/Admin (productViews)
export const getShopInsights = async (req, res) => {
    try {
        const { start, end } = parseRange(req);
        const rangeMatch = { createdAt: { $gte: start, $lte: end } };
        // Optional state filter (?state=Bihar) narrows every figure below.
        const stateFilter = String(req.query.state || '').trim();
        const match = stateFilter ? { ...rangeMatch, state: stateFilter } : rangeMatch;

        const [byType, byProduct, recent, byState, byProductState, byDevice, byHour] = await Promise.all([
            ShopEvent.aggregate([
                { $match: match },
                { $group: { _id: '$type', events: { $sum: 1 }, quantity: { $sum: '$quantity' }, sessions: { $addToSet: { $ifNull: ['$sessionId', ''] } } } },
                { $project: { events: 1, quantity: 1, visitors: { $size: '$sessions' } } }
            ]),
            ShopEvent.aggregate([
                { $match: match },
                { $group: { _id: { productId: '$productId', type: '$type' }, events: { $sum: 1 }, quantity: { $sum: '$quantity' }, value: { $sum: { $multiply: ['$price', '$quantity'] } } } }
            ]),
            ShopEvent.find({ ...match, type: { $ne: 'view' } })
                .sort({ createdAt: -1 })
                .limit(150)
                .populate('user', 'name phone')
                .lean(),
            // Every state in the date range (never narrowed by the state filter).
            ShopEvent.aggregate([
                { $match: rangeMatch },
                { $group: { _id: { state: '$state', type: '$type' }, events: { $sum: 1 }, sessions: { $addToSet: '$sessionId' }, value: { $sum: { $cond: [{ $eq: ['$type', 'order'] }, { $multiply: ['$price', '$quantity'] }, 0] } } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: { $in: ['view', 'add_to_cart', 'order'] } } },
                { $group: { _id: { productId: '$productId', state: '$state' }, events: { $sum: 1 } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: 'view' } },
                { $group: { _id: '$device', events: { $sum: 1 } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: { $in: ['view', 'add_to_cart', 'order'] } } },
                { $group: { _id: { hour: { $hour: { date: '$createdAt', timezone: 'Asia/Kolkata' } }, type: '$type' }, events: { $sum: 1 } } }
            ])
        ]);

        const totals = Object.fromEntries(byType.map((entry) => [entry._id, { events: entry.events, quantity: entry.quantity, visitors: entry.visitors }]));
        const funnel = FUNNEL_TYPES.map((type, index) => {
            const count = totals[type]?.events || 0;
            const previous = index === 0 ? count : (totals[FUNNEL_TYPES[index - 1]]?.events || 0);
            return { type, count, fromPrevious: index === 0 ? 100 : percent(count, previous), fromViews: percent(count, totals.view?.events || 0) };
        });

        const products = await getProductLookup();
        const productRows = new Map();
        byProduct.forEach(({ _id, events, quantity, value }) => {
            const row = productRows.get(_id.productId) || {
                productId: _id.productId,
                name: products.get(Number(_id.productId))?.name || `Product ${_id.productId}`,
                image: products.get(Number(_id.productId))?.image || '',
                view: 0, add_to_cart: 0, remove_from_cart: 0, wishlist_add: 0, buy_now: 0, checkout_start: 0, order: 0, quantity_change: 0,
                orderedQuantity: 0, orderValue: 0
            };
            row[_id.type] = events;
            if (_id.type === 'order') {
                row.orderedQuantity = quantity;
                row.orderValue = value;
            }
            productRows.set(_id.productId, row);
        });
        // Top states per product (by views + cart adds + orders).
        const statesByProduct = new Map();
        byProductState.forEach(({ _id, events }) => {
            const list = statesByProduct.get(_id.productId) || new Map();
            list.set(_id.state || 'Unknown', (list.get(_id.state || 'Unknown') || 0) + events);
            statesByProduct.set(_id.productId, list);
        });
        const productTable = [...productRows.values()]
            .map((row) => ({
                ...row,
                topStates: [...(statesByProduct.get(row.productId) || new Map()).entries()]
                    .sort((a, b) => b[1] - a[1])
                    .map(([state, count]) => ({ state, count })),
                cartRate: percent(row.add_to_cart, row.view),
                orderRate: percent(row.order, row.view),
                cartToOrder: percent(row.order, row.add_to_cart)
            }))
            .sort((a, b) => (b.view - a.view) || (b.add_to_cart - a.add_to_cart))
            .slice(0, 300);

        const activity = recent.map((event) => ({
            id: event._id,
            type: event.type,
            productId: event.productId,
            productName: event.productName,
            variant: event.variant,
            quantity: event.quantity,
            price: event.price,
            userId: event.user?._id || null,
            customer: String(event.user?.name || '').trim(),
            phone: event.user?.phone || '',
            isGuest: !event.user,
            state: event.state,
            device: event.device,
            createdAt: event.createdAt
        }));

        const stateRows = new Map();
        byState.forEach(({ _id, events, sessions, value }) => {
            const key = _id.state || 'Unknown';
            const row = stateRows.get(key) || { state: key, view: 0, add_to_cart: 0, buy_now: 0, checkout_start: 0, order: 0, remove_from_cart: 0, wishlist_add: 0, quantity_change: 0, visitorSet: new Set(), orderValue: 0 };
            row[_id.type] = events;
            (sessions || []).forEach((session) => { if (session) row.visitorSet.add(session); });
            row.orderValue += value || 0;
            stateRows.set(key, row);
        });
        const totalViews = [...stateRows.values()].reduce((sum, row) => sum + row.view, 0);
        const states = [...stateRows.values()]
            .map(({ visitorSet, ...row }) => ({
                ...row,
                visitors: visitorSet.size,
                viewShare: percent(row.view, totalViews),
                cartRate: percent(row.add_to_cart, row.view),
                orderRate: percent(row.order, row.view)
            }))
            .sort((a, b) => (b.order - a.order) || (b.view - a.view));

        const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, view: 0, add_to_cart: 0, order: 0 }));
        byHour.forEach(({ _id, events }) => { if (hours[_id.hour]) hours[_id.hour][_id.type] = events; });

        res.json({
            stateFilter,
            states,
            devices: byDevice.map(({ _id, events }) => ({ device: _id || 'unknown', count: events })).sort((a, b) => b.count - a.count),
            hours,
            range: { start, end },
            retentionDays: SHOP_EVENT_RETENTION_DAYS,
            trackingSince: (await ShopEvent.findOne({}).sort({ createdAt: 1 }).select('createdAt').lean())?.createdAt || null,
            totals,
            funnel,
            products: productTable,
            activity
        });
    } catch (error) {
        console.error('Shop insights error:', error);
        res.status(500).json({ message: 'Could not load shopping activity' });
    }
};

// @desc    Daily trend, states and variants for one product
// @route   GET /api/shop-events/product/:id
// @access  Private/Admin (productViews)
export const getProductShopActivity = async (req, res) => {
    try {
        const productId = Number(req.params.id);
        if (!Number.isFinite(productId)) return res.status(400).json({ message: 'Invalid product' });
        const { start, end } = parseRange(req);
        const match = { productId, createdAt: { $gte: start, $lte: end } };

        const [daily, states, variants, devices] = await Promise.all([
            ShopEvent.aggregate([
                { $match: match },
                { $group: { _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, type: '$type' }, count: { $sum: 1 } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: { $in: ['view', 'add_to_cart', 'order'] } } },
                { $group: { _id: { state: '$state', type: '$type' }, count: { $sum: 1 } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: { $in: ['add_to_cart', 'buy_now', 'order'] }, variant: { $ne: '' } } },
                { $group: { _id: { variant: '$variant', type: '$type' }, count: { $sum: 1 } } }
            ]),
            ShopEvent.aggregate([
                { $match: { ...match, type: 'view' } },
                { $group: { _id: '$device', count: { $sum: 1 } } }
            ])
        ]);

        const days = new Map();
        for (let at = new Date(start); at <= end; at = new Date(at.getTime() + DAY_MS)) {
            const key = at.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
            days.set(key, { date: key, view: 0, add_to_cart: 0, checkout_start: 0, order: 0 });
            if (days.size > 366) break;
        }
        daily.forEach(({ _id, count }) => {
            const row = days.get(_id.day);
            if (row && row[_id.type] !== undefined) row[_id.type] = count;
        });

        const pivot = (rows, key) => {
            const map = new Map();
            rows.forEach(({ _id, count }) => {
                const entry = map.get(_id[key]) || { [key]: _id[key], view: 0, add_to_cart: 0, buy_now: 0, order: 0 };
                entry[_id.type] = count;
                map.set(_id[key], entry);
            });
            return [...map.values()];
        };

        const product = (await getProductLookup()).get(productId);
        res.json({
            productId,
            name: product?.name || `Product ${productId}`,
            image: product?.image || '',
            daily: [...days.values()],
            states: pivot(states, 'state').sort((a, b) => b.view - a.view),
            variants: pivot(variants, 'variant').sort((a, b) => (b.add_to_cart + b.buy_now) - (a.add_to_cart + a.buy_now)).slice(0, 15),
            devices: devices.map(({ _id, count }) => ({ device: _id, count }))
        });
    } catch (error) {
        console.error('Product shop activity error:', error);
        res.status(500).json({ message: 'Could not load product activity' });
    }
};

// @desc    Logged-in customers whose cart has sat for 24h+ without an order
// @route   GET /api/shop-events/abandoned-carts
// @access  Private/Admin (productViews)
export const getAbandonedCarts = async (req, res) => {
    try {
        const cutoff = new Date(Date.now() - ABANDONED_AFTER_MS);
        const oldest = new Date(Date.now() - SHOP_EVENT_RETENTION_DAYS * DAY_MS);
        const carts = await Cart.find({
            'items.0': { $exists: true },
            updatedAt: { $lte: cutoff, $gte: oldest }
        }).select('user items updatedAt').sort({ updatedAt: -1 }).limit(500).lean();

        if (carts.length === 0) return res.json({ carts: [] });

        const userIds = carts.map((cart) => cart.user).filter(Boolean);
        const [users, recentOrders, products] = await Promise.all([
            User.find({ _id: { $in: userIds } }).select('name phone').lean(),
            Order.aggregate([
                { $match: { user: { $in: userIds } } },
                { $group: { _id: '$user', lastOrderAt: { $max: '$createdAt' } } }
            ]),
            getProductLookup()
        ]);
        const userById = new Map(users.map((user) => [String(user._id), user]));
        const lastOrderByUser = new Map(recentOrders.map((entry) => [String(entry._id), entry.lastOrderAt]));

        const result = carts.map((cart) => {
            const items = (cart.items || []).map((item) => {
                const product = products.get(Number(item.productId));
                return {
                    productId: item.productId,
                    name: product?.name || `Product ${item.productId}`,
                    image: item.image || product?.image || '',
                    variant: formatVariant(item.variant),
                    quantity: Number(item.quantity) || 1,
                    price: Number(product?.price) || 0,
                    addedAt: item.addedAt || null
                };
            });
            const firstAdded = items.reduce((min, item) => {
                const at = item.addedAt ? new Date(item.addedAt) : null;
                return at && (!min || at < min) ? at : min;
            }, null) || cart.updatedAt;
            const lastOrderAt = lastOrderByUser.get(String(cart.user));
            const user = userById.get(String(cart.user));
            return {
                userId: cart.user,
                customer: String(user?.name || '').trim() || 'Customer',
                phone: user?.phone || '',
                hasPhone: Boolean(user?.phone),
                items,
                itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
                value: items.reduce((sum, item) => sum + item.price * item.quantity, 0),
                firstAddedAt: firstAdded,
                lastActivityAt: cart.updatedAt,
                lastOrderAt: lastOrderAt || null,
                ordered: Boolean(lastOrderAt && new Date(lastOrderAt) > new Date(cart.updatedAt))
            };
        })
            .filter((cart) => !cart.ordered && cart.items.length > 0)
            .sort((a, b) => b.value - a.value)
            .slice(0, 200);

        res.json({ carts: result, abandonedAfterHours: ABANDONED_AFTER_MS / (60 * 60 * 1000) });
    } catch (error) {
        console.error('Abandoned carts error:', error);
        res.status(500).json({ message: 'Could not load abandoned carts' });
    }
};

// @desc    Full phone number of one abandoned-cart customer, for a follow-up call
// @route   GET /api/shop-events/abandoned-carts/:userId/phone
// @access  Private/Admin (productViews)
export const revealAbandonedCartPhone = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
            return res.status(400).json({ message: 'Invalid customer' });
        }
        const cart = await Cart.findOne({ user: req.params.userId, 'items.0': { $exists: true } }).select('_id').lean();
        if (!cart) return res.status(404).json({ message: 'No cart for this customer' });
        const user = await User.findById(req.params.userId).select('phone').lean();
        if (!user?.phone) return res.status(404).json({ message: 'No phone number saved' });
        console.info(`[abandoned-cart] admin ${req.user?._id} revealed phone of customer ${req.params.userId}`);
        res.json({ phone: user.phone });
    } catch (error) {
        res.status(500).json({ message: 'Could not load phone number' });
    }
};

// @desc    Who viewed / carted / bought a product, one row per person
// @route   GET /api/shop-events/product/:id/people?type=add_to_cart
// @access  Private/Admin (productViews)
const PEOPLE_TYPES = new Set(['view', 'add_to_cart', 'buy_now', 'checkout_start', 'order', 'wishlist_add', 'remove_from_cart']);
export const getProductPeople = async (req, res) => {
    try {
        const productId = Number(req.params.id);
        const type = String(req.query.type || 'add_to_cart');
        if (!Number.isFinite(productId) || !PEOPLE_TYPES.has(type)) {
            return res.status(400).json({ message: 'Invalid product or action' });
        }
        const { start, end } = parseRange(req);
        const stateFilter = String(req.query.state || '').trim();
        const match = { productId, type, createdAt: { $gte: start, $lte: end }, ...(stateFilter ? { state: stateFilter } : {}) };

        const events = await ShopEvent.find(match).sort({ createdAt: -1 }).limit(2000).lean();
        // One row per customer, or per visit for guests.
        const groups = new Map();
        events.forEach((event) => {
            const key = event.user ? `u:${event.user}` : `s:${event.sessionId || event._id}`;
            const group = groups.get(key) || {
                userId: event.user || null,
                sessionId: event.sessionId || '',
                count: 0,
                quantity: 0,
                variants: new Set(),
                states: new Set(),
                devices: new Set(),
                firstAt: event.createdAt,
                lastAt: event.createdAt
            };
            group.count += 1;
            group.quantity += Number(event.quantity) || 1;
            if (event.variant) group.variants.add(event.variant);
            if (event.state) group.states.add(event.state);
            if (event.device) group.devices.add(event.device);
            if (event.createdAt < group.firstAt) group.firstAt = event.createdAt;
            if (event.createdAt > group.lastAt) group.lastAt = event.createdAt;
            groups.set(key, group);
        });

        const people = [...groups.values()];
        const userIds = people.map((person) => person.userId).filter(Boolean);
        const sessionIds = people.filter((person) => !person.userId && person.sessionId).map((person) => person.sessionId);
        const [users, carts, orders, laterEvents] = await Promise.all([
            User.find({ _id: { $in: userIds } }).select('name phone email').lean(),
            Cart.find({ user: { $in: userIds } }).select('user items.productId items.quantity').lean(),
            Order.find({ user: { $in: userIds }, 'orderItems.product': productId, createdAt: { $gte: start } })
                .select('user displayId status totalPrice createdAt').sort({ createdAt: -1 }).lean(),
            // Later orders or removals of this product by the same people.
            ShopEvent.find({
                productId,
                type: { $in: ['order', 'remove_from_cart'] },
                createdAt: { $gte: start },
                $or: [{ user: { $in: userIds } }, { sessionId: { $in: sessionIds } }]
            }).select('type user sessionId createdAt').lean()
        ]);
        const userById = new Map(users.map((user) => [String(user._id), user]));
        const cartByUser = new Map(carts.map((cart) => [String(cart.user), cart]));
        const ordersByUser = new Map();
        orders.forEach((order) => {
            const list = ordersByUser.get(String(order.user)) || [];
            list.push(order);
            ordersByUser.set(String(order.user), list);
        });

        const rows = people.map((person) => {
            const user = person.userId ? userById.get(String(person.userId)) : null;
            const mine = laterEvents.filter((event) => (person.userId
                ? String(event.user) === String(person.userId)
                : Boolean(event.sessionId) && event.sessionId === person.sessionId));
            const userOrders = person.userId ? (ordersByUser.get(String(person.userId)) || []) : [];
            const ordered = type === 'order' || userOrders.length > 0 || mine.some((event) => event.type === 'order');
            const inCartItem = person.userId
                ? (cartByUser.get(String(person.userId))?.items || []).find((item) => Number(item.productId) === productId)
                : null;
            const removed = !ordered && !inCartItem && mine.some((event) => event.type === 'remove_from_cart' && event.createdAt >= person.firstAt);
            let status = person.userId ? 'no_order' : 'guest';
            if (removed) status = 'removed';
            if (inCartItem) status = 'in_cart';
            if (ordered) status = 'ordered';
            return {
                userId: person.userId,
                isGuest: !person.userId,
                name: String(user?.name || '').trim() || (person.userId ? 'Customer' : 'Guest'),
                phone: user?.phone || '',
                email: user?.email || '',
                states: [...person.states],
                devices: [...person.devices],
                variants: [...person.variants],
                times: person.count,
                quantity: person.quantity,
                firstAt: person.firstAt,
                lastAt: person.lastAt,
                status,
                cartQuantity: inCartItem ? Number(inCartItem.quantity) || 1 : 0,
                orders: userOrders.slice(0, 5).map((order) => ({
                    id: order._id, displayId: order.displayId, status: order.status, total: order.totalPrice, createdAt: order.createdAt
                }))
            };
        }).sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));

        const product = (await getProductLookup()).get(productId);
        res.json({
            productId,
            name: product?.name || `Product ${productId}`,
            type,
            summary: {
                people: rows.length,
                customers: rows.filter((row) => !row.isGuest).length,
                guests: rows.filter((row) => row.isGuest).length,
                ordered: rows.filter((row) => row.status === 'ordered').length,
                inCart: rows.filter((row) => row.status === 'in_cart').length,
                removed: rows.filter((row) => row.status === 'removed').length
            },
            people: rows.slice(0, 500)
        });
    } catch (error) {
        console.error('Product people error:', error);
        res.status(500).json({ message: 'Could not load people for this product' });
    }
};

// @desc    Everything one customer did: actions, cart, wishlist and orders
// @route   GET /api/shop-events/customer/:userId
// @access  Private/Admin (productViews)
export const getCustomerActivity = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
            return res.status(400).json({ message: 'Invalid customer' });
        }
        const userId = new mongoose.Types.ObjectId(req.params.userId);
        const [user, events, typeCounts, cart, orders, products] = await Promise.all([
            User.findById(userId).select('name phone email addresses createdAt').lean(),
            ShopEvent.find({ user: userId }).sort({ createdAt: -1 }).limit(400).lean(),
            ShopEvent.aggregate([{ $match: { user: userId } }, { $group: { _id: '$type', n: { $sum: 1 } } }]),
            Cart.findOne({ user: userId }).select('items wishlist updatedAt').lean(),
            Order.find({ user: userId })
                .select('displayId status totalPrice paymentMethod createdAt orderItems.name orderItems.qty')
                .sort({ createdAt: -1 }).limit(30).lean(),
            getProductLookup()
        ]);
        if (!user) return res.status(404).json({ message: 'Customer not found' });

        const describe = (line) => {
            const product = products.get(Number(line.productId));
            return {
                productId: line.productId,
                name: product?.name || `Product ${line.productId}`,
                image: line.image || product?.image || '',
                variant: formatVariant(line.variant),
                quantity: Number(line.quantity) || 1,
                price: Number(product?.price) || 0,
                addedAt: line.addedAt || null
            };
        };
        const defaultAddress = (user.addresses || []).find((address) => address?.isDefault) || (user.addresses || [])[0];

        res.json({
            customer: {
                id: user._id,
                name: String(user.name || '').trim() || 'Customer',
                phone: user.phone || '',
                email: user.email || '',
                joinedAt: user.createdAt,
                address: defaultAddress
                    ? [defaultAddress.address, defaultAddress.city, defaultAddress.state, defaultAddress.pincode].filter(Boolean).join(', ')
                    : ''
            },
            counts: Object.fromEntries(typeCounts.map((entry) => [entry._id, entry.n])),
            cart: (cart?.items || []).map(describe),
            cartUpdatedAt: cart?.updatedAt || null,
            wishlist: (cart?.wishlist || []).map(describe),
            orders: orders.map((order) => ({
                id: order._id,
                displayId: order.displayId,
                status: order.status,
                total: order.totalPrice,
                paymentMethod: order.paymentMethod,
                createdAt: order.createdAt,
                items: (order.orderItems || []).map((item) => `${item.name}${item.qty > 1 ? ` ×${item.qty}` : ''}`).join(', ')
            })),
            timeline: events.map((event) => ({
                id: event._id,
                type: event.type,
                productId: event.productId,
                productName: event.productName,
                variant: event.variant,
                quantity: event.quantity,
                price: event.price,
                state: event.state,
                device: event.device,
                createdAt: event.createdAt
            }))
        });
    } catch (error) {
        console.error('Customer activity error:', error);
        res.status(500).json({ message: 'Could not load customer activity' });
    }
};

export const __testables = { shortName, maskPhone, parseRange, getDevice };
