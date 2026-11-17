import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { MdClose, MdPhone, MdEmail, MdSearch } from 'react-icons/md';
import API from '../../../../services/api';

const ACTION_LABELS = {
    view: 'Viewed',
    add_to_cart: 'Added to cart',
    remove_from_cart: 'Removed from cart',
    quantity_change: 'Changed quantity',
    wishlist_add: 'Wishlisted',
    buy_now: 'Clicked Buy Now',
    checkout_start: 'Started checkout',
    order: 'Ordered'
};

const STATUS_META = {
    ordered: { label: 'Ordered', tone: 'bg-emerald-50 text-emerald-700 border-emerald-100' },
    in_cart: { label: 'Still in cart', tone: 'bg-blue-50 text-blue-700 border-blue-100' },
    removed: { label: 'Removed', tone: 'bg-rose-50 text-rose-700 border-rose-100' },
    no_order: { label: 'Not ordered', tone: 'bg-amber-50 text-amber-700 border-amber-100' },
    guest: { label: 'Guest', tone: 'bg-gray-50 text-gray-600 border-gray-100' }
};

const rupees = (value) => `₹${Math.round(Number(value) || 0).toLocaleString('en-IN')}`;
const formatWhen = (value) => {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime())
        ? date.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
        : '';
};
const timeAgo = (value) => {
    const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
    return `${Math.round(seconds / 86400)} d ago`;
};

const Modal = ({ title, subtitle, onClose, children, wide = false }) => (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-gray-900/60 p-3 backdrop-blur-sm" onClick={onClose}>
        <div className={`max-h-[92vh] w-full ${wide ? 'max-w-5xl' : 'max-w-3xl'} overflow-y-auto rounded-3xl bg-white p-4 md:p-6 shadow-2xl`} onClick={(event) => event.stopPropagation()}>
            <div className="mb-4 flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-base font-black text-gray-900 break-words">{title}</h3>
                    {subtitle ? <p className="text-xs font-semibold text-gray-500 break-words">{subtitle}</p> : null}
                </div>
                <button type="button" onClick={onClose} className="shrink-0 rounded-full p-2 text-gray-400 hover:bg-gray-100"><MdClose size={22} /></button>
            </div>
            {children}
        </div>
    </div>
);

const PhoneLink = ({ phone }) => (phone ? (
    <a href={`tel:${phone}`} onClick={(event) => event.stopPropagation()} className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-xs font-black text-emerald-700 hover:bg-emerald-100">
        <MdPhone size={13} /> {phone}
    </a>
) : null);

// Who did one action (e.g. added to cart) on one product.
export const PeopleModal = ({ productId, type, startDate, endDate, stateFilter, onClose, onOpenCustomer }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [onlyNotOrdered, setOnlyNotOrdered] = useState(false);
    const [search, setSearch] = useState('');

    useEffect(() => {
        let active = true;
        const params = { type, ...(startDate ? { start: startDate } : {}), ...(endDate ? { end: endDate } : {}), ...(stateFilter ? { state: stateFilter } : {}) };
        API.get(`/shop-events/product/${productId}/people`, { params })
            .then(({ data: result }) => { if (active) setData(result); })
            .catch(() => { if (active) setError('Could not load this list.'); });
        return () => { active = false; };
    }, [productId, type, startDate, endDate, stateFilter]);

    const people = useMemo(() => (data?.people || []).filter((person) => (
        (!onlyNotOrdered || person.status !== 'ordered')
        && (!search || `${person.name} ${person.phone} ${person.states.join(' ')}`.toLowerCase().includes(search.toLowerCase()))
    )), [data, onlyNotOrdered, search]);

    return (
        <Modal
            wide
            title={`${ACTION_LABELS[type] || type}: ${data?.name || '…'}`}
            subtitle={stateFilter ? `Only ${stateFilter}` : 'Everyone in the selected dates'}
            onClose={onClose}
        >
            {error ? <p className="text-sm font-semibold text-red-600">{error}</p> : null}
            {data ? (
                <>
                    <div className="mb-4 flex flex-wrap gap-2 text-xs font-bold">
                        <span className="rounded-xl bg-gray-100 px-3 py-1.5 text-gray-800">{data.summary.people} people</span>
                        <span className="rounded-xl bg-gray-100 px-3 py-1.5 text-gray-800">{data.summary.customers} logged in · {data.summary.guests} guests</span>
                        <span className="rounded-xl bg-emerald-50 px-3 py-1.5 text-emerald-700">{data.summary.ordered} ordered</span>
                        <span className="rounded-xl bg-blue-50 px-3 py-1.5 text-blue-700">{data.summary.inCart} still in cart</span>
                        <span className="rounded-xl bg-rose-50 px-3 py-1.5 text-rose-700">{data.summary.removed} removed</span>
                    </div>
                    <div className="mb-3 flex flex-wrap items-center gap-3">
                        <label className="relative">
                            <MdSearch className="absolute left-2.5 top-2.5 text-gray-400" size={16} />
                            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, phone or state" className="w-56 rounded-xl border border-gray-200 py-2 pl-8 pr-3 text-xs font-semibold outline-none focus:border-blue-400" />
                        </label>
                        {type !== 'order' ? (
                            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-bold text-gray-700">
                                <input type="checkbox" checked={onlyNotOrdered} onChange={(event) => setOnlyNotOrdered(event.target.checked)} />
                                Only people who didn&apos;t order (call list)
                            </label>
                        ) : null}
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full min-w-[820px] text-xs text-gray-800">
                            <thead>
                                <tr className="border-b border-gray-100 text-left text-[10px] font-black uppercase tracking-widest text-gray-400">
                                    <th className="py-2 pr-2">Customer</th>
                                    <th className="px-2">Phone</th>
                                    <th className="px-2">State · device</th>
                                    <th className="px-2">Variant</th>
                                    <th className="px-2 text-right">Times</th>
                                    <th className="px-2">When</th>
                                    <th className="pl-2">Result</th>
                                </tr>
                            </thead>
                            <tbody>
                                {people.length ? people.map((person, index) => {
                                    const status = STATUS_META[person.status] || STATUS_META.guest;
                                    return (
                                        <tr key={person.userId || `guest-${index}`} className="border-b border-gray-50 align-top">
                                            <td className="py-2 pr-2">
                                                {person.isGuest ? (
                                                    <span className="font-bold text-gray-500">Guest</span>
                                                ) : (
                                                    <button type="button" onClick={() => onOpenCustomer(person.userId)} className="text-left font-black text-blue-700 hover:underline">{person.name}</button>
                                                )}
                                                {person.email ? <span className="block text-[11px] font-semibold text-gray-400 break-all">{person.email}</span> : null}
                                            </td>
                                            <td className="px-2"><PhoneLink phone={person.phone} /></td>
                                            <td className="px-2 font-semibold text-gray-700">{person.states.join(', ') || 'Unknown'}<span className="block text-gray-400">{person.devices.join(', ')}</span></td>
                                            <td className="px-2 font-semibold text-gray-700">{person.variants.join(' | ') || '—'}{person.quantity > person.times ? <span className="block text-gray-400">qty {person.quantity}</span> : null}</td>
                                            <td className="px-2 text-right font-bold">{person.times}</td>
                                            <td className="px-2 font-semibold text-gray-700">{formatWhen(person.lastAt)}{person.times > 1 ? <span className="block text-gray-400">first {formatWhen(person.firstAt)}</span> : null}</td>
                                            <td className="pl-2">
                                                <span className={`inline-block rounded-lg border px-2 py-1 text-[11px] font-black ${status.tone}`}>
                                                    {status.label}{person.status === 'in_cart' && person.cartQuantity > 1 ? ` ×${person.cartQuantity}` : ''}
                                                </span>
                                                {person.orders.map((order) => (
                                                    <Link key={order.id} to={`/admin/orders/${order.id}`} className="mt-1 block text-[11px] font-bold text-blue-600 hover:underline">
                                                        {order.displayId} · {order.status} · {rupees(order.total)}
                                                    </Link>
                                                ))}
                                            </td>
                                        </tr>
                                    );
                                }) : (
                                    <tr><td colSpan="7" className="py-8 text-center text-sm text-gray-400">Nobody matches.</td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </>
            ) : (!error ? <p className="py-8 text-center text-sm text-gray-400">Loading…</p> : null)}
        </Modal>
    );
};

// Everything one customer did.
export const CustomerModal = ({ userId, onClose, onOpenProduct }) => {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [filter, setFilter] = useState('all');

    useEffect(() => {
        let active = true;
        API.get(`/shop-events/customer/${userId}`)
            .then(({ data: result }) => { if (active) setData(result); })
            .catch(() => { if (active) setError('Could not load this customer.'); });
        return () => { active = false; };
    }, [userId]);

    const timeline = useMemo(() => (data?.timeline || []).filter((event) => (
        filter === 'all' ? true : filter === 'no_views' ? event.type !== 'view' : event.type === filter
    )), [data, filter]);

    const groupedTimeline = useMemo(() => {
        const groups = [];
        timeline.forEach((event) => {
            const day = new Date(event.createdAt).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
            const last = groups[groups.length - 1];
            if (last && last.day === day) last.events.push(event);
            else groups.push({ day, events: [event] });
        });
        return groups;
    }, [timeline]);

    const customer = data?.customer;
    return (
        <Modal wide title={customer?.name || 'Customer'} subtitle={customer?.address || ''} onClose={onClose}>
            {error ? <p className="text-sm font-semibold text-red-600">{error}</p> : null}
            {data ? (
                <div className="space-y-5">
                    <div className="flex flex-wrap items-center gap-2">
                        <PhoneLink phone={customer.phone} />
                        {customer.email ? <span className="inline-flex items-center gap-1 rounded-lg bg-gray-100 px-2 py-1 text-xs font-bold text-gray-700 break-all"><MdEmail size={13} /> {customer.email}</span> : null}
                        {customer.joinedAt ? <span className="rounded-lg bg-gray-100 px-2 py-1 text-xs font-bold text-gray-700">Customer since {new Date(customer.joinedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</span> : null}
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                        {['view', 'add_to_cart', 'remove_from_cart', 'wishlist_add', 'buy_now', 'checkout_start', 'order'].map((type) => (
                            <div key={type} className="rounded-2xl border border-gray-100 bg-gray-50/60 p-3">
                                <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">{ACTION_LABELS[type]}</p>
                                <p className="mt-1 text-xl font-black text-gray-900">{data.counts[type] || 0}</p>
                            </div>
                        ))}
                    </div>

                    <div className="grid gap-4 lg:grid-cols-2">
                        <div className="min-w-0 rounded-2xl border border-gray-100 p-3">
                            <p className="mb-2 text-[10px] font-black uppercase tracking-widest text-gray-500">
                                In cart now ({data.cart.length}){data.cartUpdatedAt ? ` · updated ${timeAgo(data.cartUpdatedAt)}` : ''}
                            </p>
                            {data.cart.length ? data.cart.map((item, index) => (
                                <button type="button" key={`${item.productId}-${index}`} onClick={() => onOpenProduct(item.productId)} className="flex w-full items-center gap-2 py-1.5 text-left hover:bg-gray-50">
                                    {item.image ? <img src={item.image} alt="" className="h-9 w-9 shrink-0 rounded-lg border border-gray-100 object-contain" /> : <div className="h-9 w-9 shrink-0 rounded-lg bg-gray-100" />}
                                    <span className="min-w-0 flex-1 text-xs font-semibold text-gray-800 break-words">
                                        {item.name}{item.variant ? ` (${item.variant})` : ''} ×{item.quantity}
                                        {item.addedAt ? <span className="block text-gray-400">added {timeAgo(item.addedAt)}</span> : null}
                                    </span>
                                    <span className="text-xs font-black text-gray-900">{rupees(item.price * item.quantity)}</span>
                                </button>
                            )) : <p className="text-xs text-gray-400">Cart is empty.</p>}
                            {data.wishlist.length ? (
                                <p className="mt-2 text-xs font-semibold text-gray-500">Wishlist: {data.wishlist.map((item) => item.name).join(', ')}</p>
                            ) : null}
                        </div>
                        <div className="min-w-0 rounded-2xl border border-gray-100 p-3">
                            <p className="mb-2 text-[10px] font-black uppercase tracking-widest text-gray-500">Orders ({data.orders.length})</p>
                            {data.orders.length ? data.orders.map((order) => (
                                <Link key={order.id} to={`/admin/orders/${order.id}`} className="block rounded-lg py-1.5 text-xs hover:bg-gray-50">
                                    <span className="font-black text-blue-700">{order.displayId}</span>
                                    <span className="font-semibold text-gray-600"> · {order.status} · {order.paymentMethod} · {rupees(order.total)} · {formatWhen(order.createdAt)}</span>
                                    <span className="block font-semibold text-gray-500 break-words">{order.items}</span>
                                </Link>
                            )) : <p className="text-xs text-gray-400">No orders yet.</p>}
                        </div>
                    </div>

                    <div>
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                            <p className="text-[10px] font-black uppercase tracking-widest text-gray-500">Activity history (latest {data.timeline.length})</p>
                            <select value={filter} onChange={(event) => setFilter(event.target.value)} className="rounded-xl border border-gray-200 px-2 py-1.5 text-xs font-bold outline-none">
                                <option value="all">Everything</option>
                                <option value="no_views">Everything except views</option>
                                {Object.entries(ACTION_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                            </select>
                        </div>
                        <div className="max-h-[380px] space-y-3 overflow-y-auto pr-1">
                            {groupedTimeline.length ? groupedTimeline.map((group) => (
                                <div key={group.day}>
                                    <p className="sticky top-0 bg-white py-1 text-[11px] font-black text-gray-500">{group.day}</p>
                                    {group.events.map((event) => (
                                        <button type="button" key={event.id} onClick={() => onOpenProduct(event.productId)} className="flex w-full items-start gap-2 rounded-lg px-1 py-1 text-left text-xs hover:bg-gray-50">
                                            <span className="w-12 shrink-0 font-bold text-gray-400">{new Date(event.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
                                            <span className="min-w-0 flex-1 font-semibold text-gray-800 break-words">
                                                <b>{ACTION_LABELS[event.type] || event.type}</b> · {event.productName}{event.variant ? ` (${event.variant})` : ''}{event.quantity > 1 ? ` ×${event.quantity}` : ''}
                                                <span className="text-gray-400"> · {event.state} · {event.device}</span>
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            )) : <p className="text-xs text-gray-400">Nothing recorded.</p>}
                        </div>
                    </div>
                </div>
            ) : (!error ? <p className="py-8 text-center text-sm text-gray-400">Loading…</p> : null)}
        </Modal>
    );
};

// Every state with its own funnel. Clicking a row filters the whole page.
export const StatesTable = ({ states = [], stateFilter, onSelect }) => {
    const maxViews = Math.max(1, ...states.map((row) => row.view));
    return (
        <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm text-gray-800">
                <thead>
                    <tr className="border-b border-gray-100 text-left text-[10px] font-black uppercase tracking-widest text-gray-400">
                        <th className="py-2 pr-2">State</th>
                        <th className="px-2">Share of views</th>
                        <th className="px-2 text-right">Visitors</th>
                        <th className="px-2 text-right">Views</th>
                        <th className="px-2 text-right">Cart adds</th>
                        <th className="px-2 text-right">Buy Now</th>
                        <th className="px-2 text-right">Checkout</th>
                        <th className="px-2 text-right">Orders</th>
                        <th className="px-2 text-right">Order rate</th>
                        <th className="pl-2 text-right">Order value</th>
                    </tr>
                </thead>
                <tbody>
                    {states.length ? states.map((row) => {
                        const active = stateFilter === row.state;
                        return (
                            <tr key={row.state} onClick={() => onSelect(active ? '' : row.state)} className={`cursor-pointer border-b border-gray-50 ${active ? 'bg-blue-50' : 'hover:bg-gray-50'}`}>
                                <td className="py-2 pr-2 font-black text-gray-900">{row.state}{active ? <span className="ml-2 text-[10px] font-black uppercase text-blue-600">filtered</span> : null}</td>
                                <td className="px-2">
                                    <div className="flex items-center gap-2">
                                        <div className="h-2 w-28 rounded-full bg-gray-100"><div className="h-2 rounded-full bg-blue-600" style={{ width: `${(row.view / maxViews) * 100}%` }} /></div>
                                        <span className="text-xs font-bold text-gray-600">{row.viewShare}%</span>
                                    </div>
                                </td>
                                <td className="px-2 text-right">{row.visitors}</td>
                                <td className="px-2 text-right font-bold">{row.view}</td>
                                <td className="px-2 text-right font-bold text-blue-700">{row.add_to_cart}</td>
                                <td className="px-2 text-right">{row.buy_now}</td>
                                <td className="px-2 text-right">{row.checkout_start}</td>
                                <td className="px-2 text-right font-bold text-emerald-700">{row.order}</td>
                                <td className="px-2 text-right">{row.orderRate}%</td>
                                <td className="pl-2 text-right font-bold">{rupees(row.orderValue)}</td>
                            </tr>
                        );
                    }) : <tr><td colSpan="10" className="py-6 text-center text-sm text-gray-400">No data yet.</td></tr>}
                </tbody>
            </table>
        </div>
    );
};
