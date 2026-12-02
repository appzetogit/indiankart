import mongoose from 'mongoose';
import Razorpay from 'razorpay';
import Order from '../models/Order.js';
import { isAdminUser } from '../middleware/authMiddleware.js';
import Counter from '../models/Counter.js';
import PaymentClaim from '../models/PaymentClaim.js';
import Product, { DEFAULT_GST_RATE } from '../models/Product.js';
import PinCode from '../models/PinCode.js';
import Notification from '../models/Notification.js';
import Setting from '../models/Setting.js';
import { recordShopEvents, requestContext, formatVariant } from '../utils/shopEvents.js';
import Agent from '../models/Agent.js';
import { refundCancelledRazorpayOrder, restoreOrderStock } from '../utils/orderCancellation.js';
import { cancelDelhiveryShipment, createDelhiveryShipment, fetchDelhiveryTracking } from '../utils/delhiveryService.js';
import { cancelEkartShipment, createEkartShipment, fetchEkartTracking } from '../utils/ekartService.js';
import { cancelShadowfaxShipment, createShadowfaxShipment, fetchShadowfaxTracking } from '../utils/shadowfaxService.js';
import {
    calculateOrderPrices,
    findMatchingSkuForVariant,
    findMatchingSkuIndexForVariant,
    normalizeVariantObject
} from '../utils/priceCalculator.js';
import { mapWithConcurrency } from '../utils/asyncUtils.js';
import {
    applyCurrentProductNames,
    applyCurrentProductNamesSync,
    findProductIdsByName,
    getProductNameMap
} from '../utils/orderProductNames.js';
import { paymentError, recordRejectedPayment, REJECTED_PAYMENT_CODES } from '../utils/paymentRejection.js';
import { splitCheckoutAmounts } from '../utils/orderSplit.js';

const DELHIVERY_SYNC_TRIGGER_STATUSES = new Set([
    'Confirmed',
    'Packed',
    'Dispatched',
    'Out for Delivery',
    'Delivered'
]);

const MANUAL_TRACKING_STATUSES = new Set([
    'Pending',
    'Confirmed',
    'Packed',
    'Dispatched',
    'Out for Delivery',
    'Delivered',
    'Cancelled',
    'Cancellation Requested'
]);

const ORDER_LIST_SELECT = [
    'displayId',
    'invoiceNumber',
    'transactionId',
    'checkoutGroupId',
    'groupIndex',
    'groupSize',
    'createdAt',
    'updatedAt',
    'status',
    'paymentMethod',
    'paymentResult',
    'itemsPrice',
    'shippingPrice',
    'taxPrice',
    'totalPrice',
    'shippingAddress',
    'retailerDetails',
    'orderItems',
    'referral',
    'fulfillment',
    'user',
    'delhivery.waybill',
    'delhivery.providerOrderId',
    'delhivery.pickupLocation',
    'delhivery.syncedAt',
    'delhivery.cancelledAt',
    'delhivery.lastError',
    'ekart.trackingNumber',
    'ekart.providerOrderId',
    'ekart.pickupLocation',
    'ekart.syncedAt',
    'ekart.cancelledAt',
    'ekart.lastError',
    'shadowfax.awbNumber',
    'shadowfax.providerOrderId',
    'shadowfax.pickupLocation',
    'shadowfax.syncedAt',
    'shadowfax.cancelledAt',
    'shadowfax.lastError'
].join(' ');
const ORDER_SYNC_CONCURRENCY = 10;

const normalizeReferralCode = (value = '') =>
    String(value || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .trim();

const getEffectivePurchaseLimit = (product, availableStock) => {
    const stockLimit = Math.max(0, Number(availableStock) || 0);
    const configuredLimit = Number(product?.maxOrderQuantity);

    if (!Number.isFinite(configuredLimit) || configuredLimit <= 0) {
        return stockLimit;
    }

    return Math.min(stockLimit, configuredLimit);
};

const getProductVariantHeadings = (product) => (
    Array.isArray(product?.variantHeadings)
        ? product.variantHeadings.filter((heading) => String(heading?.name || '').trim())
        : []
);

// Payment methods the checkout may send, mapped to how they are stored.
const PAYMENT_METHODS = {
    COD: 'COD',
    UPI: 'UPI',
    CARD: 'Card',
    NETBANKING: 'NetBanking',
    WALLET: 'Wallet',
    EMI: 'EMI',
    ONLINE: 'ONLINE',
    RAZORPAY: 'RAZORPAY',
};

// Every image URL that legitimately belongs to a product (main, gallery,
// variant SKUs and variant options), so an order line can keep the variant
// picture the buyer saw but never an arbitrary URL.
const collectProductImages = (product) => {
    const images = new Set();
    const add = (value) => { if (typeof value === 'string' && value) images.add(value); };
    add(product?.image);
    (product?.images || []).forEach(add);
    (product?.skus || []).forEach((sku) => { add(sku?.image); (sku?.images || []).forEach(add); });
    (product?.variantHeadings || []).forEach((heading) => (heading?.options || []).forEach((option) => {
        add(option?.image);
        (option?.images || []).forEach(add);
    }));
    return images;
};

const validateAndResolveOrderItemVariant = (product, item) => {
    const productVariantHeadings = getProductVariantHeadings(product);
    const normalizedVariant = normalizeVariantObject(item?.variant);
    const hasVariantProduct = productVariantHeadings.length > 0;

    if (!hasVariantProduct) {
        return {
            normalizedVariant,
            matchingSku: null
        };
    }

    if (!Object.keys(normalizedVariant).length) {
        const error = new Error(`Please reselect the variant for ${item?.name || product?.name || 'this product'} before placing the order.`);
        error.statusCode = 400;
        throw error;
    }

    for (const heading of productVariantHeadings) {
        const headingName = String(heading?.name || '').trim();
        const selectedValue = normalizedVariant[headingName];
        const validOptions = Array.isArray(heading?.options)
            ? heading.options.map((option) => String(option?.name || '').trim()).filter(Boolean)
            : [];

        if (!selectedValue) {
            const error = new Error(`Please select ${headingName} for ${item?.name || product?.name || 'this product'}.`);
            error.statusCode = 400;
            throw error;
        }

        if (validOptions.length > 0 && !validOptions.includes(selectedValue)) {
            const error = new Error(`The selected ${headingName} for ${item?.name || product?.name || 'this product'} is no longer available.`);
            error.statusCode = 400;
            throw error;
        }
    }

    const matchingSku = findMatchingSkuForVariant(product, normalizedVariant);
    if (!matchingSku) {
        const error = new Error(`The selected variant for ${item?.name || product?.name || 'this product'} is invalid or unavailable.`);
        error.statusCode = 400;
        throw error;
    }

    return {
        normalizedVariant,
        matchingSku
    };
};

const isOrderAccessibleByUser = (order, user) => {
    const orderUserId = order?.user?.toString();
    const currentUserId = user?._id?.toString();
    // Same rule as the `admin` middleware: only an Admin account.
    const isAdmin = isAdminUser(user);

    return {
        orderUserId,
        currentUserId,
        isAdmin,
        isAllowed: orderUserId === currentUserId || isAdmin
    };
};

const buildOrderListFilter = async ({ search, status, user, userId, startDate, endDate }) => {
    const filter = {};

    const normalizedSearch = String(search || '').trim();
    if (normalizedSearch) {
        const searchPattern = normalizedSearch
            .split(/\s+/)
            .filter(Boolean)
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('\\s*');
        const searchRegex = { $regex: searchPattern, $options: 'i' };

        const searchConditions = [
            { displayId: searchRegex },
            { checkoutGroupId: searchRegex },
            { 'shippingAddress.name': searchRegex },
            { 'shippingAddress.email': searchRegex },
            { 'shippingAddress.phone': searchRegex },
            { 'orderItems.name': searchRegex }
        ];

        const renamedProductIds = await findProductIdsByName(searchRegex);
        if (renamedProductIds.length) {
            searchConditions.push({ 'orderItems.product': { $in: renamedProductIds } });
        }

        if (mongoose.Types.ObjectId.isValid(normalizedSearch)) {
            searchConditions.push({ _id: normalizedSearch });
        }

        filter.$or = searchConditions;
    }

    const normalizedStatus = String(status || '').trim();
    if (normalizedStatus && normalizedStatus !== 'All') {
        filter.status = normalizedStatus;
    }

    const normalizedUser = String(user || '').trim();
    if (normalizedUser) {
        filter['shippingAddress.email'] = {
            $regex: `^${normalizedUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
            $options: 'i'
        };
    }

    const normalizedUserId = String(userId || '').trim();
    if (normalizedUserId && mongoose.Types.ObjectId.isValid(normalizedUserId)) {
        filter.user = normalizedUserId;
    }

    // Date range (inclusive). Accepts ISO date or datetime; endDate covers the whole day.
    const from = startDate ? new Date(startDate) : null;
    const to = endDate ? new Date(endDate) : null;
    const createdAt = {};
    if (from && !Number.isNaN(from.getTime())) createdAt.$gte = from;
    if (to && !Number.isNaN(to.getTime())) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(endDate).trim())) to.setHours(23, 59, 59, 999);
        createdAt.$lte = to;
    }
    if (Object.keys(createdAt).length) filter.createdAt = createdAt;

    return filter;
};

const getFulfillmentMode = (order) => {
    const explicitMode = String(order?.fulfillment?.mode || '').trim();
    if (explicitMode && explicitMode !== 'unassigned') {
        return explicitMode;
    }

    if (order?.delhivery?.waybill) return 'delhivery';
    if (order?.ekart?.trackingNumber) return 'ekart';
    if (order?.shadowfax?.awbNumber) return 'shadowfax';
    return explicitMode || 'unassigned';
};

// Couriers whose shipments are booked and tracked through an API.
const COURIER_PROVIDERS = ['delhivery', 'ekart', 'shadowfax'];
const COURIER_TRACKING_ID_LABELS = { delhivery: 'Delhivery waybill', ekart: 'Ekart tracking number', shadowfax: 'Shadowfax AWB' };

// Records a successful tracking check so the sync's rate limit applies.
const markProviderSynced = (order, provider) => {
    if (COURIER_PROVIDERS.includes(provider) && order?.[provider]) {
        order[provider].syncedAt = new Date();
        return true;
    }
    return false;
};

const PROVIDER_SYNC_TRIGGER_STATUSES = new Set([
    'Confirmed',
    'Packed',
    'Dispatched',
    'Out for Delivery',
    'Delivered'
]);

const INVOICE_PREFIX = 'AEPL26IKRT';
const INVOICE_PAD_LENGTH = 6;
const INVOICE_COUNTER_KEY = 'orderInvoice';
const INVOICE_SEQUENCE_FLOOR = 9;
const INVOICE_NUMBER_PATTERN = new RegExp(`^${INVOICE_PREFIX}(\\d+)$`);

const formatInvoiceNumber = (sequence) => {
    const safeSequence = Math.max(1, Number(sequence) || 1);
    return `${INVOICE_PREFIX}${String(safeSequence).padStart(INVOICE_PAD_LENGTH, '0')}`;
};

const parseInvoiceSequence = (invoiceNumber = '') => {
    const match = String(invoiceNumber || '').trim().match(INVOICE_NUMBER_PATTERN);
    if (!match) return null;

    const parsed = Number(match[1]);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const getHighestExistingInvoiceSequence = async () => {
    const latestOrderWithInvoice = await Order.findOne({
        invoiceNumber: { $regex: `^${INVOICE_PREFIX}\\d+$` }
    })
        .sort({ invoiceNumber: -1 })
        .select('invoiceNumber')
        .lean();

    return parseInvoiceSequence(latestOrderWithInvoice?.invoiceNumber) || INVOICE_SEQUENCE_FLOOR;
};

const reserveNextInvoiceNumber = async () => {
    let counter = await Counter.findById(INVOICE_COUNTER_KEY);

    if (!counter) {
        const highestExistingSequence = await getHighestExistingInvoiceSequence();

        try {
            counter = await Counter.create({
                _id: INVOICE_COUNTER_KEY,
                seq: highestExistingSequence
            });
        } catch (error) {
            if (error?.code !== 11000) {
                throw error;
            }

            counter = await Counter.findById(INVOICE_COUNTER_KEY);
        }
    }

    const updatedCounter = await Counter.findByIdAndUpdate(
        INVOICE_COUNTER_KEY,
        { $inc: { seq: 1 } },
        { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    return formatInvoiceNumber(updatedCounter?.seq);
};

const ensureOrderInvoiceNumber = async (order) => {
    if (!order) return '';

    const existingInvoiceNumber = String(order.invoiceNumber || '').trim();
    if (existingInvoiceNumber) {
        return existingInvoiceNumber;
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            order.invoiceNumber = await reserveNextInvoiceNumber();
            await order.save();
            return order.invoiceNumber;
        } catch (error) {
            if (error?.code === 11000 && error?.keyPattern?.invoiceNumber) {
                order.invoiceNumber = undefined;
                continue;
            }

            throw error;
        }
    }

    throw new Error('Failed to assign invoice number to order');
};

const getProviderTrackingIdentifier = (order, provider) => {
    if (provider === 'delhivery') return String(order?.delhivery?.waybill || '').trim();
    if (provider === 'ekart') return String(order?.ekart?.trackingNumber || '').trim();
    if (provider === 'shadowfax') return String(order?.shadowfax?.awbNumber || '').trim();
    return '';
};

const clearInactiveProviderErrors = (order, activeProvider) => {
    order.delhivery = {
        ...order.delhivery,
        lastError: activeProvider === 'delhivery' ? String(order?.delhivery?.lastError || '') : ''
    };
    order.ekart = {
        ...order.ekart,
        lastError: activeProvider === 'ekart' ? String(order?.ekart?.lastError || '') : ''
    };
    order.shadowfax = {
        ...order.shadowfax,
        lastError: activeProvider === 'shadowfax' ? String(order?.shadowfax?.lastError || '') : ''
    };
};

const createShipmentForProvider = async (order, provider, options = {}) => {
    if (provider === 'delhivery') {
        const shipment = await createDelhiveryShipment(order, {
            pickupLocationName: options?.pickupLocationName || ''
        });
        order.delhivery = {
            ...order.delhivery,
            waybill: shipment.waybill || '',
            providerOrderId: shipment.providerOrderId,
            pickupLocation: shipment.pickupLocation,
            // Persisted so a re-book after cancellation uses a fresh reference;
            // Delhivery never releases one it has already issued against.
            shipmentAttempts: shipment.shipmentAttempts,
            syncedAt: new Date(),
            requestPayload: shipment.requestPayload,
            responsePayload: shipment.responsePayload,
            lastError: ''
        };
        order.ekart = {
            ...order.ekart,
            lastError: ''
        };
        return;
    }

    if (provider === 'ekart') {
        const shipment = await createEkartShipment(order, {
            pickupLocationName: options?.pickupLocationName || ''
        });
        order.ekart = {
            ...order.ekart,
            trackingNumber: shipment.trackingNumber || '',
            providerOrderId: shipment.providerOrderId,
            shipmentAttempts: shipment.shipmentAttempts,
            pickupLocation: shipment.pickupLocation,
            syncedAt: new Date(),
            requestPayload: shipment.requestPayload,
            responsePayload: shipment.responsePayload,
            lastError: ''
        };
        order.delhivery = {
            ...order.delhivery,
            lastError: ''
        };
        return;
    }

    if (provider === 'shadowfax') {
        const shipment = await createShadowfaxShipment(order, {
            pickupLocationName: options?.pickupLocationName || ''
        });
        order.shadowfax = {
            ...order.shadowfax,
            awbNumber: shipment.awbNumber,
            providerOrderId: shipment.providerOrderId,
            shipmentAttempts: shipment.shipmentAttempts,
            pickupLocation: shipment.pickupLocation,
            environment: shipment.environment,
            syncedAt: new Date(),
            requestPayload: shipment.requestPayload,
            responsePayload: shipment.responsePayload,
            lastError: ''
        };
        clearInactiveProviderErrors(order, 'shadowfax');
    }
};

const setProviderCreationError = (order, provider, errorMessage) => {
    if (provider === 'delhivery') {
        order.delhivery = {
            ...order.delhivery,
            waybill: '',
            lastError: errorMessage
        };
        return;
    }

    if (provider === 'ekart') {
        order.ekart = {
            ...order.ekart,
            trackingNumber: '',
            lastError: errorMessage
        };
        return;
    }

    if (provider === 'shadowfax') {
        order.shadowfax = {
            ...order.shadowfax,
            awbNumber: '',
            lastError: errorMessage
        };
    }
};

const cancelShipmentForProvider = async (order, provider) => {
    if (provider === 'delhivery' && order?.delhivery?.waybill) {
        const cancellation = await cancelDelhiveryShipment(order);
        order.delhivery = {
            ...order.delhivery,
            cancelledAt: new Date(),
            cancelResponsePayload: cancellation.responsePayload,
            lastError: ''
        };
        return;
    }

    if (provider === 'ekart' && order?.ekart?.trackingNumber) {
        const cancellation = await cancelEkartShipment(order);
        order.ekart = {
            ...order.ekart,
            cancelledAt: new Date(),
            cancelResponsePayload: cancellation.responsePayload,
            lastError: ''
        };
        return;
    }

    if (provider === 'shadowfax' && order?.shadowfax?.awbNumber) {
        const cancellation = await cancelShadowfaxShipment(order);
        order.shadowfax = {
            ...order.shadowfax,
            cancelledAt: new Date(),
            cancelResponsePayload: cancellation.responsePayload,
            lastError: ''
        };
    }
};

const setProviderCancellationError = (order, provider, errorMessage) => {
    if (provider === 'delhivery') {
        order.delhivery = {
            ...order.delhivery,
            lastError: errorMessage
        };
        return;
    }

    if (provider === 'ekart' || provider === 'shadowfax') {
        order[provider] = {
            ...order[provider],
            lastError: errorMessage
        };
    }
};

const getRazorpayCredentials = async () => {
    const settings = await Setting.findOne().select('+razorpayKeySecret razorpayKeyId').lean();
    return {
        keyId: settings?.razorpayKeyId?.trim() || '',
        keySecret: settings?.razorpayKeySecret?.trim() || ''
    };
};

const verifyCapturedOnlinePayment = async (paymentMethod, paymentResult = {}, expectedAmount) => {
    const normalizedPaymentMethod = String(paymentMethod || '').trim().toUpperCase();
    if (!normalizedPaymentMethod || normalizedPaymentMethod === 'COD') {
        return { isPaid: false, paidAt: null, paymentResult: null };
    }

    const paymentId = String(paymentResult?.razorpay_payment_id || paymentResult?.id || '').trim();
    const orderId = String(paymentResult?.razorpay_order_id || '').trim();

    if (!paymentId || !orderId) {
        throw paymentError('PAYMENT_INCOMPLETE', 'Online payment confirmation is incomplete. Please try again.');
    }

    const { keyId, keySecret } = await getRazorpayCredentials();
    if (!keyId || !keySecret) {
        throw new Error('Razorpay credentials are not configured');
    }

    const instance = new Razorpay({
        key_id: keyId,
        key_secret: keySecret
    });

    const payment = await instance.payments.fetch(paymentId);
    const gatewayStatus = String(payment?.status || '').trim().toLowerCase();
    const fetchedOrderId = String(payment?.order_id || '').trim();
    const isCaptured = payment?.captured === true || gatewayStatus === 'captured';

    const paidAmount = Number(payment?.amount) / 100;
    const details = { paymentId, razorpayOrderId: orderId, paidAmount, expectedAmount };

    if (fetchedOrderId && fetchedOrderId !== orderId) {
        throw paymentError('PAYMENT_ORDER_MISMATCH', 'Payment not confirmed: this payment belongs to a different checkout. Order was not created.', details);
    }

    if (!isCaptured) {
        // The bank may still confirm it; the reconciler keeps checking.
        throw paymentError('PAYMENT_NOT_CAPTURED', 'Payment is not captured. Order was not created.', details);
    }

    if (expectedAmount !== undefined) {
        // Razorpay payment.amount is in paise (e.g. 100 paise = 1 INR)
        const expectedAmountInPaise = Math.round(expectedAmount * 100);
        if (Math.abs(Number(payment.amount) - expectedAmountInPaise) > 1) {
            throw paymentError('PAYMENT_AMOUNT_MISMATCH', `Payment amount mismatch: Rs ${paidAmount} was paid but the order total is Rs ${expectedAmount}. Order was not created.`, details);
        }
    }

    return {
        isPaid: true,
        paidAt: payment?.captured_at
            ? new Date(Number(payment.captured_at) * 1000)
            : new Date(),
        paymentResult: {
            ...paymentResult,
            id: paymentId,
            razorpay_payment_id: paymentId,
            razorpay_order_id: orderId,
            status: gatewayStatus || 'captured',
            update_time: new Date().toISOString(),
            card_network: payment?.card?.network,
            card_last4: payment?.card?.last4,
            card_type: payment?.card?.type
        }
    };
};

const findExistingOnlineOrder = async (paymentMethod, paymentResult = {}) => {
    const normalizedPaymentMethod = String(paymentMethod || '').trim().toUpperCase();
    if (!normalizedPaymentMethod || normalizedPaymentMethod === 'COD') {
        return null;
    }

    const paymentId = String(paymentResult?.razorpay_payment_id || paymentResult?.id || '').trim();
    const orderId = String(paymentResult?.razorpay_order_id || '').trim();

    if (!paymentId && !orderId) {
        return null;
    }

    const conditions = [];
    if (paymentId) {
        conditions.push(
            { transactionId: paymentId },
            { 'paymentResult.id': paymentId },
            { 'paymentResult.razorpay_payment_id': paymentId }
        );
    }
    if (orderId) {
        conditions.push({ 'paymentResult.razorpay_order_id': orderId });
    }

    if (!conditions.length) {
        return null;
    }

    return Order.findOne({ $or: conditions });
};

const toPlainOrder = (order) => (typeof order?.toJSON === 'function' ? order.toJSON() : order);

// POST /orders answers with the first order of the checkout (older clients
// read it as "the order") plus every order of the checkout in checkoutGroup.
const checkoutResponse = (orders) => {
    const sorted = orders.map(toPlainOrder).sort((a, b) => (a.groupIndex ?? 0) - (b.groupIndex ?? 0));
    return {
        ...sorted[0],
        checkoutGroup: {
            id: sorted[0]?.checkoutGroupId || '',
            orders: sorted
        }
    };
};

const findCheckoutGroupOrders = async (order) => {
    if (!order?.checkoutGroupId) return [order];
    const siblings = await Order.find({ checkoutGroupId: order.checkoutGroupId, user: order.user })
        .sort({ groupIndex: 1 });
    return siblings.length ? siblings : [order];
};

const buildCheckoutResponse = async (order) => checkoutResponse(await findCheckoutGroupOrders(order));

const claimOnlinePayment = async (paymentMethod, paymentResult = {}) => {
    const normalizedPaymentMethod = String(paymentMethod || '').trim().toUpperCase();
    if (!normalizedPaymentMethod || normalizedPaymentMethod === 'COD') {
        return { claimed: false, claim: null };
    }

    const paymentId = String(paymentResult?.razorpay_payment_id || paymentResult?.id || '').trim();
    const razorpayOrderId = String(paymentResult?.razorpay_order_id || '').trim();

    if (!paymentId) {
        return { claimed: false, claim: null };
    }

    try {
        const claim = await PaymentClaim.create({
            paymentId,
            razorpayOrderId
        });
        return { claimed: true, claim };
    } catch (error) {
        if (error?.code !== 11000) {
            throw error;
        }

        const claim = await PaymentClaim.findOne({
            $or: [
                { paymentId },
                ...(razorpayOrderId ? [{ razorpayOrderId }] : [])
            ]
        });

        return { claimed: false, claim };
    }
};

const syncOrderPaymentFromGateway = async (order) => {
    // 1. If order is already paid, no need to sync from gateway again!
    if (order?.isPaid) {
        return order;
    }

    const normalizedPaymentMethod = String(order?.paymentMethod || '').trim().toUpperCase();
    if (!normalizedPaymentMethod || normalizedPaymentMethod === 'COD') {
        return order;
    }

    const paymentId = String(
        order?.paymentResult?.razorpay_payment_id
        || order?.paymentResult?.id
        || order?.transactionId
        || ''
    ).trim();

    if (!paymentId) {
        return order;
    }

    // 2. Rate limit: If sync happened within the last 2 minutes, do not sync from gateway again!
    const lastUpdated = order?.paymentResult?.update_time;
    if (lastUpdated && (Date.now() - new Date(lastUpdated).getTime() < 2 * 60 * 1000)) {
        return order;
    }

    const { keyId, keySecret } = await getRazorpayCredentials();
    if (!keyId || !keySecret) {
        return order;
    }

    try {
        const instance = new Razorpay({
            key_id: keyId,
            key_secret: keySecret
        });

        const payment = await instance.payments.fetch(paymentId);
        const gatewayStatus = String(payment?.status || '').trim().toLowerCase();
        const refundStatus = String(payment?.refund_status || '').trim().toLowerCase();
        const isCaptured = payment?.captured === true || gatewayStatus === 'captured';
        const nextPaidAt = payment?.captured_at
            ? new Date(Number(payment.captured_at) * 1000)
            : (order?.paidAt || null);

        const nextPaymentResult = {
            ...(order?.paymentResult || {}),
            id: payment.id || paymentId,
            razorpay_payment_id: payment.id || paymentId,
            razorpay_order_id: payment.order_id || order?.paymentResult?.razorpay_order_id || '',
            status: gatewayStatus || order?.paymentResult?.status || '',
            refund_status: refundStatus || order?.paymentResult?.refund_status || '',
            method: payment.method || order?.paymentResult?.method || '',
            update_time: new Date().toISOString(),
            email_address: payment.email || order?.paymentResult?.email_address || '',
            card_network: payment?.card?.network || order?.paymentResult?.card_network || '',
            card_last4: payment?.card?.last4 || order?.paymentResult?.card_last4 || '',
            card_type: payment?.card?.type || order?.paymentResult?.card_type || ''
        };

        const nextTransactionId = payment.id || order?.transactionId || paymentId;

        if (typeof order?.set === 'function') {
            order.set({
                transactionId: nextTransactionId,
                isPaid: isCaptured,
                paidAt: isCaptured ? nextPaidAt : null,
                paymentResult: nextPaymentResult
            });
            return order;
        }

        return {
            ...order,
            transactionId: nextTransactionId,
            isPaid: isCaptured,
            paidAt: isCaptured ? nextPaidAt : null,
            paymentResult: nextPaymentResult
        };
    } catch (error) {
        return {
            ...(typeof order?.toObject === 'function' ? order.toObject() : order),
            paymentResult: {
                ...(order?.paymentResult || {}),
                gateway_sync_error: error.message || 'Unable to sync payment status'
            }
        };
    }
};

const annotateDuplicatePayments = async (orders = []) => {
    const onlineOrders = orders.filter((order) => String(order?.paymentMethod || '').trim().toUpperCase() !== 'COD');

    if (!onlineOrders.length) {
        return orders;
    }

    const paymentIds = [
        ...new Set(
            onlineOrders
                .map((order) => String(
                    order?.paymentResult?.razorpay_payment_id
                    || order?.paymentResult?.id
                    || order?.transactionId
                    || ''
                ).trim())
                .filter(Boolean)
        )
    ];

    if (!paymentIds.length) {
        return orders;
    }

    const duplicateGroups = await Order.aggregate([
        {
            $match: {
                paymentMethod: { $ne: 'COD' },
                transactionId: { $in: paymentIds }
            }
        },
        {
            $group: {
                _id: '$transactionId',
                count: { $sum: 1 },
                // Orders of one checkout share a payment legitimately; only a
                // payment spread over different checkouts is a duplicate.
                checkouts: { $addToSet: { $ifNull: ['$checkoutGroupId', '$_id'] } },
                orderIds: { $push: '$_id' },
                displayIds: { $push: '$displayId' }
            }
        },
        {
            $match: {
                'checkouts.1': { $exists: true }
            }
        }
    ]);

    const duplicateMap = new Map(
        duplicateGroups.map((group) => [
            String(group._id || '').trim(),
            {
                count: group.count,
                orderIds: group.orderIds.map((id) => String(id)),
                displayIds: group.displayIds
            }
        ])
    );

    return orders.map((order) => {
        const paymentId = String(
            order?.paymentResult?.razorpay_payment_id
            || order?.paymentResult?.id
            || order?.transactionId
            || ''
        ).trim();

        const duplicateInfo = duplicateMap.get(paymentId);
        if (!duplicateInfo) {
            return order;
        }

        if (typeof order?.set === 'function') {
            order.set('paymentAudit', {
                hasDuplicatePayment: true,
                duplicateCount: duplicateInfo.count,
                duplicateOrderIds: duplicateInfo.orderIds,
                duplicateDisplayIds: duplicateInfo.displayIds
            });
            return order;
        }

        return {
            ...order,
            paymentAudit: {
                hasDuplicatePayment: true,
                duplicateCount: duplicateInfo.count,
                duplicateOrderIds: duplicateInfo.orderIds,
                duplicateDisplayIds: duplicateInfo.displayIds
            }
        };
    });
};

const fetchTrackingForProvider = async (order, provider) => {
    if (provider === 'delhivery') {
        return fetchDelhiveryTracking(order);
    }

    if (provider === 'ekart') {
        return fetchEkartTracking(order);
    }

    if (provider === 'shadowfax') {
        return fetchShadowfaxTracking(order);
    }

    throw new Error('Tracking is available only for courier-based fulfillment providers.');
};

// @desc    Create new order
// @route   POST /api/orders

// @desc    Create new order
// @route   POST /api/orders
// @access  Private
export const addOrderItems = async (req, res) => {
    let claimedPayment = null;
    let createdOrderIds = [];
    try {
        const {
            orderItems: rawOrderItems,
            shippingAddress,
            retailerDetails,
            paymentMethod: rawPaymentMethod,
            coupon,
            referral,
        } = req.body;

        // Strict list. A blank or unknown method used to skip the payment check
        // (not "online") and the COD advance (not "COD"), and couriers then
        // shipped it as prepaid with nothing to collect.
        const normalizedPaymentMethod = typeof rawPaymentMethod === 'string' ? rawPaymentMethod.trim().toUpperCase() : '';
        const paymentMethod = PAYMENT_METHODS[normalizedPaymentMethod];
        if (!paymentMethod) {
            return res.status(400).json({ message: 'Please choose a valid payment method.' });
        }
        const isOnlinePayment = normalizedPaymentMethod !== 'COD';

        if (!shippingAddress || typeof shippingAddress !== 'object') {
            return res.status(400).json({ message: 'Shipping address is required' });
        }

        // Calculate prices securely on the backend from database values.
        // This also validates and normalizes the order lines (see normalizeOrderItems).
        const calculatedPrices = await calculateOrderPrices({
            orderItems: rawOrderItems,
            shippingAddress,
            coupon
        });
        const orderItems = calculatedPrices.orderItems;

        const itemsPrice = calculatedPrices.itemsPrice;
        const shippingPrice = calculatedPrices.shippingPrice;
        const taxPrice = calculatedPrices.taxPrice;
        const totalPrice = calculatedPrices.totalPrice;
        const resolvedCoupon = calculatedPrices.coupon;
        const productsById = calculatedPrices.productsById;

        const settings = calculatedPrices.settings;
        const codAdvancedActive = normalizedPaymentMethod === 'COD' && 
            settings?.codAdvancedPaymentEnabled && 
            settings?.codAdvancedPaymentAmount > 0;

        let verifiedPayment;
        if (codAdvancedActive) {
            const expectedCodAdvancedAmount = Math.min(totalPrice, settings.codAdvancedPaymentAmount);
            if (expectedCodAdvancedAmount > 0) {
                if (!req.body.paymentResult) {
                    return res.status(400).json({ message: 'COD advanced pre-payment details are required.' });
                }
                verifiedPayment = await verifyCapturedOnlinePayment('ONLINE', req.body.paymentResult, expectedCodAdvancedAmount);
            } else {
                verifiedPayment = { isPaid: false, paidAt: null, paymentResult: null };
            }
        } else {
            verifiedPayment = await verifyCapturedOnlinePayment(paymentMethod, req.body.paymentResult, totalPrice);
        }

        const existingOnlineOrder = await findExistingOnlineOrder(
            codAdvancedActive ? 'ONLINE' : paymentMethod, 
            verifiedPayment.paymentResult
        );

        if (existingOnlineOrder) {
            // Same customer retrying: hand back their order. Anyone else is
            // trying to reuse a payment that already bought something.
            if (String(existingOnlineOrder.user) !== String(req.user._id)) {
                throw paymentError('PAYMENT_ALREADY_USED', 'Payment not confirmed: this payment was already used for another order.', {
                    paymentId: verifiedPayment.paymentResult?.razorpay_payment_id,
                    razorpayOrderId: verifiedPayment.paymentResult?.razorpay_order_id,
                }, 409);
            }
            return res.status(200).json(await buildCheckoutResponse(existingOnlineOrder));
        }

        // Validate Pincode Serviceability
        const pincode = String(shippingAddress.postalCode ?? '').trim();
        if (pincode && !/^\d{6}$/.test(pincode)) {
            return res.status(400).json({ message: 'Please enter a valid 6-digit pincode' });
        }
        if (pincode) {
            const pinCodeRecord = await PinCode.findOne({ code: pincode, isActive: true });
            if (!pinCodeRecord) {
                return res.status(400).json({ message: `Delivery not available for pincode ${pincode}` });
            }
        } else {
            return res.status(400).json({ message: 'Shipping pincode is required' });
        }

        const isRetailer = Boolean(retailerDetails?.isRetailer);
        const normalizedShopName = isRetailer ? String(retailerDetails?.shopName || '').trim() : '';
        const normalizedGstNumber = isRetailer
            ? String(retailerDetails?.gstNumber || '').replace(/\s+/g, '').toUpperCase()
            : '';

        if (isRetailer) {
            if (!normalizedShopName || !normalizedGstNumber) {
                return res.status(400).json({ message: 'Shop name and GST number are required for retailer orders' });
            }
            if (normalizedGstNumber.length !== 15) {
                return res.status(400).json({ message: 'Invalid GST number' });
            }
        }

        // Generate Unique Human-Readable Order ID
        const generateDisplayId = () => {
            const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Exclude ambiguous 0, O, 1, I
            let result = 'ORD-';
            for (let i = 0; i < 6; i++) {
                result += characters.charAt(Math.floor(Math.random() * characters.length));
            }
            return result;
        };

        // One order per cart line, so one display id per line.
        const generateUniqueDisplayIds = async (count) => {
            const ids = new Set();
            for (let attempts = 0; ids.size < count && attempts < 10; attempts++) {
                const candidates = [];
                while (ids.size + candidates.length < count) {
                    const candidate = generateDisplayId();
                    if (!ids.has(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
                }
                const taken = new Set(
                    (await Order.find({ displayId: { $in: candidates } }).select('displayId').lean())
                        .map((existing) => existing.displayId)
                );
                candidates.filter((candidate) => !taken.has(candidate)).forEach((candidate) => ids.add(candidate));
            }
            if (ids.size < count) {
                throw new Error('Could not generate order ids. Please try again.');
            }
            return [...ids];
        };

        const resolvedOrderItems = [];

        // 1. Initial Stock Validation (Pre-creation)
        for (const item of orderItems) {
            const product = productsById.get(Number(item.product || item._id));
            if (!product) {
                return res.status(404).json({ message: `Product not found: ${item.name}` });
            }

            const { normalizedVariant, matchingSku } = validateAndResolveOrderItemVariant(product, item);

            // Check Variant Stock if applicable
            if (matchingSku) {
                const purchaseLimit = getEffectivePurchaseLimit(product, matchingSku.stock);

                if (purchaseLimit < item.qty) {
                    return res.status(400).json({ 
                        message: purchaseLimit <= 0
                            ? `Insufficient stock for ${item.name} (${Object.values(normalizedVariant).join(', ')})`
                            : `Maximum allowed quantity for ${item.name} is ${purchaseLimit}`,
                        available: purchaseLimit
                    });
                }
            } else if (getEffectivePurchaseLimit(product, product.stock) < item.qty) {
                // Check Overall Stock
                const purchaseLimit = getEffectivePurchaseLimit(product, product.stock);
                return res.status(400).json({ 
                    message: purchaseLimit <= 0
                        ? `Insufficient stock for ${item.name}`
                        : `Maximum allowed quantity for ${item.name} is ${purchaseLimit}`,
                    available: purchaseLimit
                });
            }

            // Every stored field comes from the database. Copying the client's
            // line ({...item}) let a buyer set the unit price, name, IMEI or
            // status that invoices, returns and courier values later read.
            const knownImages = collectProductImages(product);
            const fallbackImage = matchingSku?.image || product.image || (Array.isArray(product.images) ? product.images[0] : '') || '';
            resolvedOrderItems.push({
                product: Number(product.id),
                name: product.name,
                qty: item.qty,
                price: Number(matchingSku?.price ?? product.price),
                image: knownImages.has(item.image) ? item.image : (fallbackImage || item.image || 'no-image'),
                variant: Object.keys(normalizedVariant).length > 0 ? normalizedVariant : undefined,
                // Snapshot from the DB, never the client, so invoices stay fixed if the rate changes later.
                gstRate: Number.isFinite(Number(product.gstRate)) ? Number(product.gstRate) : DEFAULT_GST_RATE,
            });
        }

        const shouldClaimPayment = isOnlinePayment || (codAdvancedActive && Math.min(totalPrice, settings.codAdvancedPaymentAmount) > 0);
        if (shouldClaimPayment) {
            const claimMethod = codAdvancedActive ? 'ONLINE' : paymentMethod;
            const paymentClaimResult = await claimOnlinePayment(claimMethod, verifiedPayment.paymentResult);
            claimedPayment = paymentClaimResult.claim;

            if (!paymentClaimResult.claimed) {
                const claimedExistingOrder = await findExistingOnlineOrder(claimMethod, verifiedPayment.paymentResult);
                if (claimedExistingOrder) {
                    if (String(claimedExistingOrder.user) !== String(req.user._id)) {
                        throw paymentError('PAYMENT_ALREADY_USED', 'Payment not confirmed: this payment was already used for another order.', {
                            paymentId: verifiedPayment.paymentResult?.razorpay_payment_id,
                            razorpayOrderId: verifiedPayment.paymentResult?.razorpay_order_id,
                        }, 409);
                    }
                    return res.status(200).json(await buildCheckoutResponse(claimedExistingOrder));
                }

                return res.status(409).json({
                    message: 'This payment is already being processed. Please refresh and check your orders.'
                });
            }
        }

        const expectedCodAdvancedAmount = codAdvancedActive ? Math.min(totalPrice, settings.codAdvancedPaymentAmount) : 0;
        const normalizedReferralCode = normalizeReferralCode(referral?.code);
        let resolvedReferral = null;

        if (normalizedReferralCode) {
            const agent = await Agent.findOne({
                referralCode: normalizedReferralCode,
                isActive: true
            }).lean();

            if (!agent) {
                return res.status(400).json({ message: 'Invalid or inactive referral code' });
            }

            const commissionPercent = Math.max(0, Number(agent.commissionPercent) || 0);
            const referralBaseAmount = Math.max(0, Number(itemsPrice) || 0);
            const commissionAmount = Number(((referralBaseAmount * commissionPercent) / 100).toFixed(2));

            resolvedReferral = {
                code: agent.referralCode,
                agent: agent._id,
                agentName: agent.name,
                commissionPercent,
                commissionAmount
            };
        }

        // Each cart line becomes its own order with its own id, invoice,
        // shipment and refund. Checkout-wide amounts are shared out by value.
        const lineAmounts = splitCheckoutAmounts({
            lines: resolvedOrderItems,
            shippingPrice,
            coupon: resolvedCoupon,
            codAdvancedAmount: expectedCodAdvancedAmount,
            codAdvancedActive,
            referral: resolvedReferral
        });
        const displayIds = await generateUniqueDisplayIds(resolvedOrderItems.length);
        const checkoutGroupId = `GRP-${displayIds[0].slice(4)}`;
        const invoiceNumbers = [];
        for (let i = 0; i < resolvedOrderItems.length; i++) {
            invoiceNumbers.push(await reserveNextInvoiceNumber());
        }

        // insertMany can stop part-way (e.g. on a duplicate key), so any orders
        // it did write for this checkout are removed before the error goes on.
        const createdOrders = await Order.insertMany(resolvedOrderItems.map((item, index) => {
            const amounts = lineAmounts[index];
            return {
                displayId: displayIds[index],
                invoiceNumber: invoiceNumbers[index],
                checkoutGroupId,
                groupIndex: index,
                groupSize: resolvedOrderItems.length,
                transactionId: verifiedPayment.paymentResult?.razorpay_payment_id || verifiedPayment.paymentResult?.id || null,
                orderItems: [item],
                user: req.user._id,
                shippingAddress,
                retailerDetails: {
                    isRetailer,
                    shopName: normalizedShopName,
                    gstNumber: normalizedGstNumber
                },
                paymentMethod,
                itemsPrice: amounts.itemsPrice,
                taxPrice: amounts.taxPrice,
                shippingPrice: amounts.shippingPrice,
                totalPrice: amounts.totalPrice,
                coupon: amounts.coupon,
                referral: amounts.referral,
                isPaid: codAdvancedActive ? false : verifiedPayment.isPaid,
                paidAt: codAdvancedActive ? null : verifiedPayment.paidAt,
                isCodAdvancedPaid: codAdvancedActive && amounts.codAdvancedAmount > 0,
                codAdvancedAmount: amounts.codAdvancedAmount,
                remainingCodBalance: amounts.remainingCodBalance,
                paymentResult: verifiedPayment.paymentResult
            };
        })).catch(async (insertError) => {
            await Order.deleteMany({ checkoutGroupId }).catch(() => {});
            throw insertError;
        });
        createdOrderIds = createdOrders.map((createdOrder) => createdOrder._id);

        if (claimedPayment?._id) {
            await PaymentClaim.findByIdAndUpdate(claimedPayment._id, {
                $set: { order: createdOrderIds[0], orders: createdOrderIds }
            });
        }

        // Reduce stock concurrently; all items were validated before order creation.
        const stockResults = await Promise.all(createdOrders.flatMap((createdOrder) => createdOrder.orderItems).map(async (item) => {
            const product = productsById.get(Number(item.product));
            if (product) {
                const update = { $inc: { stock: -item.qty } };
                // Guard so a concurrent order can never push stock below zero.
                const filter = { _id: product._id, stock: { $gte: item.qty } };

                // If variant exists, find its index for atomic array update.
                // Must use the same matcher as the pre-creation validation.
                const skuIndex = findMatchingSkuIndexForVariant(product, item.variant);
                if (skuIndex !== -1) {
                    update.$inc[`skus.${skuIndex}.stock`] = -item.qty;
                    filter[`skus.${skuIndex}.stock`] = { $gte: item.qty };
                }

                // Atomic conditional update: null means someone else took the stock first.
                const updatedProduct = await Product.findOneAndUpdate(
                    filter,
                    update,
                    { new: true }
                );

                if (!updatedProduct) {
                    return { ok: false, item, alerts: [] };
                }

                const alerts = [];
                {
                    if (updatedProduct.stock <= 5) {
                        alerts.push({
                            type: 'stock',
                            title: 'Low Stock Alert',
                            message: `Product "${updatedProduct.name}" is running low on stock (${updatedProduct.stock} remaining).`,
                            relatedId: updatedProduct._id
                        });
                    }

                    // Variant Low Stock Alert (Check updated SKU stock)
                    if (skuIndex !== -1) {
                        const updatedSku = updatedProduct.skus[skuIndex];
                        if (updatedSku && updatedSku.stock <= 5) {
                            alerts.push({
                                type: 'stock',
                                title: 'Low Stock Alert (Variant)',
                                message: `Product "${updatedProduct.name}" variant has low stock (${updatedSku.stock} remaining).`,
                                relatedId: updatedProduct._id
                            });
                        }
                    }
                }
                return { ok: true, item, alerts };
            }
            return { ok: true, item, alerts: [] };
        }));

        const failed = stockResults.filter((r) => !r.ok);
        if (failed.length) {
            // Roll back the items that did succeed, then drop every order of the checkout.
            await restoreOrderStock({ orderItems: stockResults.filter((r) => r.ok).map((r) => r.item) });
            await Order.deleteMany({ _id: { $in: createdOrderIds } }).catch(() => {});
            if (claimedPayment?._id) {
                await PaymentClaim.findByIdAndUpdate(claimedPayment._id, { $unset: { order: 1, orders: 1 } }).catch(() => {});
            }
            return res.status(409).json({
                message: `Insufficient stock for ${failed.map((r) => r.item.name).join(', ')}. Please try again.`
            });
        }

        const notifications = stockResults.flatMap((r) => r.alerts);
        notifications.push({
            type: 'order',
            title: createdOrders.length > 1 ? `${createdOrders.length} New Orders Received` : 'New Order Received',
            message: `Order ${displayIds.join(', ')} placed by ${req.user.name} for ₹${totalPrice}`,
            relatedId: createdOrders[0]._id
        });

        res.status(201).json(checkoutResponse(createdOrders));

        // Shopping activity: one "order" event per ordered line (best effort).
        try {
            const context = requestContext(req, shippingAddress?.state);
            recordShopEvents(createdOrders.flatMap((createdOrder) => (createdOrder.orderItems || []).map((item) => ({
                type: 'order',
                productId: Number(item.product),
                productName: item.name,
                variant: formatVariant(item.variant),
                quantity: Number(item.qty) || 1,
                price: Number(item.price) || 0,
                orderId: createdOrder._id,
                ...context
            }))));
        } catch (eventError) {
            console.warn('[shop-events] order not recorded:', eventError.message);
        }

        // Notifications are best-effort side effects and must not hold checkout open.
        Notification.insertMany(notifications).catch((notificationError) => {
            console.error(`[${req.requestId || 'no-request-id'}] Order notification error:`, notificationError);
        });
    } catch (error) {
        if (claimedPayment?._id && !createdOrderIds.length) {
            await PaymentClaim.findByIdAndDelete(claimedPayment._id).catch(() => {});
        }
        console.error('Order creation error:', error);
        if (REJECTED_PAYMENT_CODES.has(error.code)) {
            await recordRejectedPayment({ code: error.code, details: error.details, user: req.user, orderItems: req.body?.orderItems });
        }
        res.status(error.statusCode || 500).json({
            message: error.message || 'Order creation failed',
            ...(error.code ? { code: error.code } : {}),
            ...(error.details ? {
                details: {
                    paymentId: error.details.paymentId,
                    paidAmount: error.details.paidAmount,
                    expectedAmount: error.details.expectedAmount,
                },
            } : {}),
        });
    }
};

// @desc    Get logged in user orders
// @route   GET /api/orders/myorders
// @access  Private
// Razorpay / courier lookups used to run while the customer waited, with
// courier timeouts of 20-45 s, so order pages took up to 13 s. Now a page waits
// at most this long for them, then answers with what is stored; the lookups
// carry on in the background and save, and refreshActiveOrderStatuses keeps
// open orders current on a timer.
const ORDER_SYNC_WAIT_MS = 1500;

const syncOrdersWithDeadline = async (orders, { payment = true, fulfillment = true } = {}) => {
    const work = (async () => {
        const paid = payment
            ? await mapWithConcurrency(orders, (order) => syncOrderPaymentFromGateway(order), ORDER_SYNC_CONCURRENCY)
            : orders;
        return fulfillment
            ? await mapWithConcurrency(paid, (order) => syncOrderFulfillmentStatus(order), ORDER_SYNC_CONCURRENCY)
            : paid;
    })().catch((error) => {
        console.error('Order status sync failed:', error.message);
        return orders;
    });
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(orders), ORDER_SYNC_WAIT_MS); });
    const result = await Promise.race([work, deadline]);
    clearTimeout(timer);
    return result;
};

/**
 * Background refresh of orders still in progress: courier status for shipped
 * orders and gateway status for unpaid online orders. Runs on one instance.
 */
export const refreshActiveOrderStatuses = async ({ limit = 40 } = {}) => {
    const staleBefore = new Date(Date.now() - 20 * 60 * 1000);
    const active = await Order.find({
        $and: [{ $or: [
            { status: { $nin: ['Delivered', 'Cancelled'] }, isDelivered: { $ne: true } },
            { status: 'Delivered', deliveredVia: 'courier', deliveredAt: { $gte: new Date(Date.now() - COURIER_DELIVERED_RECHECK_MS) } },
        ] }],
        createdAt: { $gte: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000) },
        $or: [
            { 'delhivery.waybill': { $exists: true, $ne: '' }, $or: [{ 'delhivery.syncedAt': { $exists: false } }, { 'delhivery.syncedAt': { $lt: staleBefore } }] },
            { 'ekart.trackingNumber': { $exists: true, $ne: '' }, $or: [{ 'ekart.syncedAt': { $exists: false } }, { 'ekart.syncedAt': { $lt: staleBefore } }] },
            { 'shadowfax.awbNumber': { $exists: true, $ne: '' }, $or: [{ 'shadowfax.syncedAt': { $exists: false } }, { 'shadowfax.syncedAt': { $lt: staleBefore } }] },
            { isPaid: false, paymentMethod: { $nin: ['COD', 'cod'] }, 'paymentResult.razorpay_payment_id': { $exists: true, $ne: '' } },
        ],
    }).sort({ updatedAt: 1 }).limit(limit);

    let updated = 0;
    for (const order of active) {
        try {
            const synced = await syncOrderPaymentFromGateway(order);
            if (typeof synced?.isModified === 'function' && synced.isModified()) {
                await synced.save();
                updated += 1;
            }
            await syncOrderFulfillmentStatus(synced);
        } catch (error) {
            console.error(`[order-sync] ${order.displayId || order._id}:`, error.message);
        }
    }
    return { checked: active.length, paymentUpdates: updated };
};

export const getMyOrders = async (req, res) => {
    try {
        const orders = await Order.find({ user: req.user._id }).sort({ createdAt: -1 });
        const fulfillmentReadyOrders = await syncOrdersWithDeadline(orders);
        const auditedOrders = await annotateDuplicatePayments(fulfillmentReadyOrders);
        res.json(await applyCurrentProductNames(auditedOrders));
    } catch (error) {
        console.error('Get my orders error:', error);
        res.status(500).json({ message: error.message });
    }
};

// How long an order the courier sync marked Delivered keeps being re-checked.
const COURIER_DELIVERED_RECHECK_MS = 3 * 24 * 60 * 60 * 1000;

const isRecentCourierDelivery = (order) => order?.status === 'Delivered'
    && order.deliveredVia === 'courier'
    && order.deliveredAt
    && Date.now() - new Date(order.deliveredAt).getTime() < COURIER_DELIVERED_RECHECK_MS;

/**
 * Applies a courier tracking result to the order; returns true if it changed.
 * Orders an admin or delivery agent marked Delivered are never touched. An
 * order this sync marked Delivered is put back if the courier no longer
 * reports it delivered (a failed attempt was once read as a delivery).
 */
export const applyCourierTracking = (order, tracking) => {
    const step = tracking?.mappedCurrentStep;
    if (!step || order.status === 'Cancelled') return false;
    const ownDelivery = isRecentCourierDelivery(order);
    if (order.status === 'Delivered' && !ownDelivery) return false;

    if (step === 'Delivered') {
        if (order.status === 'Delivered') return false;
        order.isDelivered = true;
        order.deliveredAt = tracking.lastUpdatedAt ? new Date(tracking.lastUpdatedAt) : new Date();
        order.deliveredVia = 'courier';
        order.status = 'Delivered';
        return true;
    }

    if (step === 'Cancelled') {
        // Do NOT cancel the order here. This sync runs on admin page
        // loads, so a courier reporting Cancelled would silently void a
        // live order and restore its stock with nobody in the loop.
        // Flag it instead and let an admin confirm.
        if (order.courierCancellation?.reportedAt) return false;
        order.courierCancellation = {
            provider: getFulfillmentMode(order),
            rawStatus: String(tracking.currentStatus || step),
            reportedAt: new Date(),
            acknowledged: false
        };
        console.warn(`[courier-cancel] ${order.displayId || order._id} reported Cancelled by ${getFulfillmentMode(order)} — flagged for review, order left as ${order.status}`);
        return true;
    }

    const moving = ['Dispatched', 'Out for Delivery', 'RTO'].includes(step)
        || (ownDelivery && ['In Transit', 'Picked Up'].includes(step));
    if (!moving) return false;
    const next = ['In Transit', 'Picked Up'].includes(step) ? 'Dispatched' : step;

    if (ownDelivery) {
        order.isDelivered = false;
        order.deliveredAt = undefined;
        order.deliveredVia = undefined;
        console.warn(`[courier-sync] ${order.displayId || order._id} was marked Delivered but courier now reports "${tracking.currentStatus}" — set back to ${next}`);
    }
    if (order.status !== next) {
        order.status = next;
        return true;
    }
    return ownDelivery;
};

const syncOrderFulfillmentStatus = async (order) => {
    if (!order) return order;

    // If order is already in a final state, do not query tracking API
    if ((order.isDelivered || ['Delivered', 'Cancelled'].includes(order.status)) && !isRecentCourierDelivery(order)) {
        return order;
    }

    const provider = getFulfillmentMode(order);
    if (!COURIER_PROVIDERS.includes(provider)) {
        return order;
    }

    const trackingIdentifier = getProviderTrackingIdentifier(order, provider);
    if (!trackingIdentifier) {
        return order;
    }

    // Rate-limit sync to avoid overloading courier APIs (e.g. max once per 5 minutes)
    const lastSyncedAt = order?.[provider]?.syncedAt;
    if (lastSyncedAt && (Date.now() - new Date(lastSyncedAt).getTime() < 5 * 60 * 1000)) {
        return order;
    }

    try {
        const tracking = await fetchTrackingForProvider(order, provider);
        if (tracking && tracking.mappedCurrentStep) {
            let statusChanged = applyCourierTracking(order, tracking);

            // Always update syncedAt on successful tracking check to enforce rate limit
            if (markProviderSynced(order, provider)) statusChanged = true;

            if (statusChanged) {
                await order.save();
            }
        }
    } catch (error) {
        console.error(`Fulfillment status sync failed for order ${order._id} (provider: ${provider}):`, error);
        // Silently catch and log so order retrieval is not broken
    }

    return order;
};

// @desc    Get order by ID
// @route   GET /api/orders/:id
// @access  Private
export const getOrderById = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        
        if (order) {
            // Authorize against the raw stored owner id before attempting population.
            // This keeps ownership checks working even for special/bypass users
            // whose referenced user document may not exist in the Users collection.
            const { orderUserId, currentUserId, isAdmin, isAllowed } = isOrderAccessibleByUser(order, req.user);

            console.log(`Checking Order Auth: OrderOwner=${orderUserId}, RequestUser=${currentUserId}, isAdmin=${isAdmin}`);

            // Check if it's the owner or an admin
            if (isAllowed) {
                const shouldEnsureInvoice = String(req.query.ensureInvoice ?? 'true') !== 'false';
                const shouldSyncPayment = String(req.query.syncPayment ?? 'true') !== 'false';
                const shouldSyncFulfillment = String(req.query.syncFulfillment ?? 'true') === 'true';
                const shouldIncludePaymentAudit = String(req.query.includePaymentAudit ?? 'true') === 'true';

                if (shouldEnsureInvoice) {
                    await ensureOrderInvoiceNumber(order);
                }

                const [fulfillmentReadyOrder] = await syncOrdersWithDeadline([order], {
                    payment: shouldSyncPayment,
                    fulfillment: shouldSyncFulfillment,
                });
                const [finalOrder] = shouldIncludePaymentAudit
                    ? await annotateDuplicatePayments([fulfillmentReadyOrder])
                    : [fulfillmentReadyOrder];
                await finalOrder.populate('user', 'name email phone');
                await applyCurrentProductNames([finalOrder]);
                if ((finalOrder.groupSize || 0) > 1) {
                    // Link the other orders placed in the same checkout.
                    const siblings = await Order.find({
                        checkoutGroupId: finalOrder.checkoutGroupId,
                        _id: { $ne: finalOrder._id }
                    })
                        .sort({ groupIndex: 1 })
                        .select('displayId status totalPrice orderItems.name orderItems.image orderItems.qty orderItems.variant')
                        .lean();
                    return res.json({
                        ...toPlainOrder(finalOrder),
                        checkoutGroup: { id: finalOrder.checkoutGroupId, orders: siblings }
                    });
                }
                res.json(finalOrder);
            } else {
                res.status(401).json({ 
                    message: 'Not authorized to view this order',
                    details: `Current: ${currentUserId}, Owner: ${orderUserId}`
                });
            }
        } else {
            res.status(404).json({ message: 'Order not found' });
        }
    } catch (error) {
        console.error(`Get order by ID error [ID: ${req.params.id}]:`, error);
        if (error.kind === 'ObjectId') {
            return res.status(400).json({ message: 'Invalid order ID format' });
        }
        res.status(500).json({ message: error.message });
    }
};

// @desc    Get live Delhivery tracking for an order
// @route   GET /api/orders/:id/delhivery-tracking
// @access  Private
export const getOrderDelhiveryTracking = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        const { isAllowed } = isOrderAccessibleByUser(order, req.user);
        if (!isAllowed) {
            return res.status(401).json({ message: 'Not authorized to view this order tracking' });
        }

        if (!order.delhivery?.waybill) {
            return res.status(400).json({ message: 'Delhivery shipment has not been created for this order yet.' });
        }

        const tracking = await fetchDelhiveryTracking(order);

        return res.json({
            orderId: order._id,
            displayId: order.displayId,
            status: order.status,
            waybill: order.delhivery.waybill,
            tracking
        });
    } catch (error) {
        console.error(`Get order Delhivery tracking error [ID: ${req.params.id}]:`, error);
        return res.status(500).json({ message: error.message || 'Failed to fetch Delhivery tracking' });
    }
};

// @desc    Get live shipping tracking for an order
// @route   GET /api/orders/:id/shipping-tracking
// @access  Private
export const getOrderShippingTracking = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        const { isAllowed } = isOrderAccessibleByUser(order, req.user);
        if (!isAllowed) {
            return res.status(401).json({ message: 'Not authorized to view this order tracking' });
        }

        const provider = getFulfillmentMode(order);
        if (!COURIER_PROVIDERS.includes(provider)) {
            return res.status(400).json({ message: 'Tracking is available only after assigning a courier (Delhivery, Ekart or Shadowfax).' });
        }

        const trackingIdentifier = getProviderTrackingIdentifier(order, provider);
        if (!trackingIdentifier) {
            return res.status(400).json({ message: `${COURIER_TRACKING_ID_LABELS[provider]} has not been created for this order yet.` });
        }

        const tracking = await fetchTrackingForProvider(order, provider);

        // Sync fulfillment status on the fly with retrieved tracking
        if (tracking && tracking.mappedCurrentStep) {
            let statusChanged = applyCourierTracking(order, tracking);

            // Always update syncedAt when we query tracking explicitly
            if (markProviderSynced(order, provider)) statusChanged = true;

            if (statusChanged) {
                await order.save();
            }
        }

        return res.json({
            orderId: order._id,
            displayId: order.displayId,
            status: order.status,
            provider,
            trackingIdentifier,
            tracking
        });
    } catch (error) {
        console.error(`Get order shipping tracking error [ID: ${req.params.id}]:`, error);
        return res.status(500).json({ message: error.message || 'Failed to fetch shipping tracking' });
    }
};

// @desc    Shadowfax status webhook (set in shadowfax360.in > Settings > Integrations > Webhooks)
// @route   POST /api/orders/shadowfax-webhook
// @access  Public
// Shadowfax does not publish how its webhooks are signed, so the payload's
// status is never trusted: the call only says "this AWB changed", and the
// status is re-read from the Shadowfax API with our own token. A forged call
// can at most trigger one extra tracking check, and those are rate-limited.
const SHADOWFAX_WEBHOOK_MIN_INTERVAL_MS = 30 * 1000;
const findAwbInPayload = (body) => {
    if (!body || typeof body !== 'object') return '';
    const candidates = [
        body.awb_number, body.awb, body.awbNumber, body.request_id,
        body.data?.awb_number, body.data?.awb, body.order_details?.awb_number
    ];
    const found = candidates.map((value) => String(value || '').trim()).find(Boolean) || '';
    return /^[A-Za-z0-9-]{4,40}$/.test(found) ? found : '';
};

export const handleShadowfaxWebhook = async (req, res) => {
    const awbNumber = findAwbInPayload(req.body);
    // Always 200 so Shadowfax does not keep retrying events we can't use.
    if (!awbNumber) return res.status(200).json({ received: true, matched: false });

    try {
        const order = await Order.findOne({ 'shadowfax.awbNumber': awbNumber });
        if (!order) return res.status(200).json({ received: true, matched: false });

        const lastSyncedAt = order.shadowfax?.syncedAt ? new Date(order.shadowfax.syncedAt).getTime() : 0;
        if (Date.now() - lastSyncedAt < SHADOWFAX_WEBHOOK_MIN_INTERVAL_MS) {
            return res.status(200).json({ received: true, matched: true, skipped: 'recently synced' });
        }

        const tracking = await fetchShadowfaxTracking(order);
        if (tracking?.mappedCurrentStep) applyCourierTracking(order, tracking);
        markProviderSynced(order, 'shadowfax');
        await order.save();
        return res.status(200).json({ received: true, matched: true });
    } catch (error) {
        console.error(`[shadowfax-webhook] ${awbNumber}:`, error.message);
        return res.status(200).json({ received: true, matched: true, error: 'sync failed' });
    }
};

// @desc    Assign order fulfillment mode
// @route   PUT /api/orders/:id/fulfillment
// @access  Private/Admin
export const assignOrderFulfillment = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        const requestedMode = String(req.body?.mode || '').trim().toLowerCase();
        const requestedPickupLocation = String(req.body?.pickupLocation || '').trim();

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        if (!['manual', ...COURIER_PROVIDERS].includes(requestedMode)) {
            return res.status(400).json({ message: 'Invalid fulfillment mode' });
        }

        // Re-selecting the same courier is a retry, not a no-op: the first
        // attempt may have failed before a waybill existed (a wrong pickup
        // warehouse, for instance). Only short-circuit once a shipment actually
        // exists, otherwise the order is stuck on a mode it can never fulfil.
        const currentMode = getFulfillmentMode(order);
        // A shipment cancelled at the courier (e.g. from the Ekart dashboard)
        // leaves its tracking number behind; without this, choosing the courier
        // again would just return the dead shipment. Re-book it instead and keep
        // the old tracking number in the order's history.
        if (requestedMode === 'ekart' && getProviderTrackingIdentifier(order, 'ekart')) {
            let cancelledAtCourier = Boolean(order.ekart?.cancelledAt)
                || Boolean(order.courierCancellation?.reportedAt && order.courierCancellation?.provider === 'ekart');
            if (!cancelledAtCourier) {
                try {
                    const tracking = await fetchEkartTracking(order);
                    cancelledAtCourier = tracking?.mappedCurrentStep === 'Cancelled';
                } catch (error) {
                    // Can't confirm a cancellation: keep the existing shipment.
                }
            }
            if (cancelledAtCourier) {
                const previous = Array.isArray(order.ekart?.previousTrackingNumbers) ? order.ekart.previousTrackingNumbers : [];
                order.ekart = {
                    ...order.ekart,
                    previousTrackingNumbers: [...previous, order.ekart.trackingNumber],
                    shipmentAttempts: Math.max(Number(order.ekart?.shipmentAttempts) || 0, previous.length + 1),
                    trackingNumber: '',
                    cancelledAt: undefined,
                    cancelResponsePayload: null,
                    lastError: ''
                };
                if (order.courierCancellation?.provider === 'ekart') {
                    order.courierCancellation = undefined;
                }
            }
        }
        // Same for Shadowfax: a cancelled AWB is kept in history and re-booked.
        if (requestedMode === 'shadowfax' && getProviderTrackingIdentifier(order, 'shadowfax')) {
            let cancelledAtCourier = Boolean(order.shadowfax?.cancelledAt)
                || Boolean(order.courierCancellation?.reportedAt && order.courierCancellation?.provider === 'shadowfax');
            if (!cancelledAtCourier) {
                try {
                    const tracking = await fetchShadowfaxTracking(order);
                    cancelledAtCourier = tracking?.mappedCurrentStep === 'Cancelled';
                } catch (error) {
                    // Can't confirm a cancellation: keep the existing shipment.
                }
            }
            if (cancelledAtCourier) {
                const previous = Array.isArray(order.shadowfax?.previousAwbNumbers) ? order.shadowfax.previousAwbNumbers : [];
                order.shadowfax = {
                    ...order.shadowfax,
                    previousAwbNumbers: [...previous, order.shadowfax.awbNumber],
                    shipmentAttempts: Math.max(Number(order.shadowfax?.shipmentAttempts) || 0, previous.length + 1),
                    awbNumber: '',
                    cancelledAt: undefined,
                    cancelResponsePayload: null,
                    lastError: ''
                };
                if (order.courierCancellation?.provider === 'shadowfax') {
                    order.courierCancellation = undefined;
                }
            }
        }
        const alreadyShipped = COURIER_PROVIDERS.includes(requestedMode)
            ? Boolean(getProviderTrackingIdentifier(order, requestedMode))
            : true;
        if (currentMode === requestedMode && alreadyShipped) {
            await order.populate('user', 'name email phone');
            return res.json(order);
        }

        order.fulfillment = {
            ...order.fulfillment,
            mode: requestedMode,
            assignedAt: new Date(),
            assignedBy: req.user?._id || null
        };

        if (COURIER_PROVIDERS.includes(requestedMode)) {
            if (!getProviderTrackingIdentifier(order, requestedMode)) {
                // With several pickup addresses saved, the admin must choose one;
                // never fall back to the default without asking (an old or
                // half-loaded admin page could send no choice).
                if (!requestedPickupLocation) {
                    const field = `${requestedMode}Warehouses`;
                    const pickupSettings = await Setting.findOne().select(field).lean();
                    const savedCount = (pickupSettings?.[field] || []).filter((entry) => String(entry?.name || '').trim()).length;
                    if (savedCount > 1) {
                        return res.status(400).json({
                            code: 'PICKUP_REQUIRED',
                            message: 'Choose which pickup address to ship from. Refresh the page (Ctrl+F5) and assign again.'
                        });
                    }
                }
                try {
                    await createShipmentForProvider(order, requestedMode, {
                        pickupLocationName: requestedPickupLocation
                    });
                } catch (error) {
                    setProviderCreationError(order, requestedMode, error.message || `Failed to create ${requestedMode} shipment`);
                    await order.save();
                    return res.status(400).json({
                        message: error.message || `Failed to create ${requestedMode} shipment`
                    });
                }
            }

            if (String(order.status || '').trim() === 'Pending') {
                order.status = 'Confirmed';
            }
        } else {
            clearInactiveProviderErrors(order, 'manual');
        }

        const updatedOrder = await order.save();
        await updatedOrder.populate('user', 'name email phone');
        return res.json(updatedOrder);
    } catch (error) {
        console.error('Assign order fulfillment error:', error);
        return res.status(500).json({ message: error.message || 'Failed to assign fulfillment mode' });
    }
};

// @desc    Count orders placed since this admin last opened the Orders page
// @route   GET /api/orders/new-count
// @access  Private/Admin
export const getNewOrderCount = async (req, res) => {
    try {
        const Admin = (await import('../models/Admin.js')).default;
        const admin = await Admin.findById(req.user._id).select('ordersLastSeenAt').lean();

        // First ever visit: treat the account's own creation as the baseline so
        // a new admin is not greeted by every historical order.
        const since = admin?.ordersLastSeenAt || req.user.createdAt || new Date(0);

        const count = await Order.countDocuments({ createdAt: { $gt: since } });
        res.json({ count, since });
    } catch (error) {
        console.error('New order count error:', error);
        res.status(500).json({ message: error.message });
    }
};

// @desc    Clear this admin's new-order badge
// @route   PUT /api/orders/mark-seen
// @access  Private/Admin
export const markOrdersSeen = async (req, res) => {
    try {
        const Admin = (await import('../models/Admin.js')).default;
        const seenAt = new Date();
        await Admin.findByIdAndUpdate(req.user._id, { $set: { ordersLastSeenAt: seenAt } });
        res.json({ count: 0, seenAt });
    } catch (error) {
        console.error('Mark orders seen error:', error);
        res.status(500).json({ message: error.message });
    }
};

// @desc    Get all orders
// @route   GET /api/orders
// @access  Private/Admin
export const getOrders = async (req, res) => {
    try {
        const { pageNumber, limit, search, status, user, userId, startDate, endDate } = req.query;
        const shouldSyncPayments = String(req.query.syncPayments || 'false') !== 'false';
        const shouldSyncFulfillment = String(req.query.syncFulfillment || 'false') === 'true';
        const shouldAuditPayments = String(req.query.includePaymentAudit || 'false') === 'true';
        const filter = await buildOrderListFilter({ search, status, user, userId, startDate, endDate });
        const hasPagination = pageNumber !== undefined || limit !== undefined;
        const pageSize = Math.min(100, Math.max(1, Number(limit) || 20));
        const page = Math.max(1, Number(pageNumber) || 1);

        let query = Order.find(filter)
            .select(ORDER_LIST_SELECT)
            .populate('user', 'name email phone')
            .sort({ createdAt: -1 });

        if (hasPagination) {
            query = query.limit(pageSize).skip(pageSize * (page - 1));
        }

        if (!shouldSyncFulfillment) {
            query = query.lean();
        }

        const [count, rawOrders] = await Promise.all([
            hasPagination ? Order.countDocuments(filter) : Promise.resolve(null),
            query
        ]);

        const fulfillmentReadyOrders = (shouldSyncPayments || shouldSyncFulfillment)
            ? await syncOrdersWithDeadline(rawOrders, { payment: shouldSyncPayments, fulfillment: shouldSyncFulfillment })
            : rawOrders;
        const finalOrders = shouldAuditPayments
            ? await annotateDuplicatePayments(fulfillmentReadyOrders)
            : fulfillmentReadyOrders;
        await applyCurrentProductNames(finalOrders);

        if (hasPagination) {
            return res.json({
                orders: finalOrders,
                page,
                pages: Math.max(1, Math.ceil((count || 0) / pageSize)),
                total: count || 0,
                limit: pageSize
            });
        }

        res.json(finalOrders);
    } catch (error) {
        console.error('Get all orders error:', error);
        res.status(500).json({ message: error.message });
    }
};

const CSV_TEXT_MARKER = /^="[A-Za-z0-9-]+"$/;

const escapeCsvCell = (value) => {
    if (value === null || value === undefined) return '';

    let stringValue = String(value).replace(/\r?\n/g, ' ');

    // Neutralise CSV formula injection: a cell opening with one of these is
    // executed by Excel/Sheets, and product names and addresses are user input.
    // The ="..." form emitted by asCsvText below is ours and stays as-is.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(stringValue) && !CSV_TEXT_MARKER.test(stringValue)) {
        stringValue = `'${stringValue}`;
    }

    return /[",]/.test(stringValue)
        ? `"${stringValue.replace(/"/g, '""')}"`
        : stringValue;
};

// Long digit strings (IMEI, serials, waybills, phone, account numbers) are
// parsed as numbers by Excel and rendered as 8.61234E+14. Marking them as
// text keeps every digit. Only applied to safe [A-Za-z0-9-] values so this
// never becomes a formula-injection vector.
const asCsvText = (value) => {
    const stringValue = String(value ?? '').trim();
    if (!stringValue || !/^[A-Za-z0-9-]+$/.test(stringValue)) return stringValue;
    return `="${stringValue}"`;
};

// Exactly what formatOrderExportRows reads.
const ORDER_EXPORT_SELECT = [
    'displayId',
    'invoiceNumber',
    'createdAt',
    'user',
    'status',
    'paymentMethod',
    'paymentResult.status',
    'paymentResult.id',
    'isPaid',
    'paidAt',
    'deliveredAt',
    'itemsPrice',
    'shippingPrice',
    'taxPrice',
    'coupon.code',
    'coupon.discount',
    'referral.code',
    'referral.agentName',
    'referral.commissionAmount',
    'totalPrice',
    'fulfillment.mode',
    'delhivery.waybill',
    'ekart.trackingNumber',
    'shadowfax.awbNumber',
    'shippingAddress',
    'retailerDetails',
    'transactionId',
    'orderItems.name',
    'orderItems.product',
    'orderItems.variant',
    'orderItems.qty',
    'orderItems.price',
    'orderItems.serialNumber',
    'orderItems.serialType'
].join(' ');

// One row per order item so Variant / Serial / IMEI get real columns.
const formatOrderExportRows = (order) => {
    const items = Array.isArray(order?.orderItems) ? order.orderItems : [];
    const fulfillmentMode = getFulfillmentMode(order);
    const trackingNumber = order?.delhivery?.waybill || order?.ekart?.trackingNumber || order?.shadowfax?.awbNumber || '';
    const isPaid = Boolean(order?.isPaid) || order?.paymentResult?.status === 'paid' || Boolean(order?.paidAt);
    const retailerDetails = order?.shippingAddress?.retailerDetails || order?.retailerDetails || {};
    const isRetailer = Boolean(retailerDetails?.isRetailer);
    const retailerShopName = isRetailer ? String(retailerDetails?.shopName || '').trim() : '';
    const retailerGstNumber = isRetailer
        ? String(retailerDetails?.gstNumber || '').replace(/\s+/g, '').toUpperCase()
        : '';

    const orderColumns = [
        order?._id || '',
        order?.displayId || '',
        order?.invoiceNumber || '',
        order?.createdAt ? new Date(order.createdAt).toISOString() : '',
        order?.user?.name || order?.shippingAddress?.name || '',
        order?.user?.email || order?.shippingAddress?.email || '',
        asCsvText(order?.user?.phone || order?.shippingAddress?.phone || ''),
        order?.status || '',
        order?.paymentMethod || '',
        order?.paymentResult?.status || '',
        isPaid ? 'Yes' : 'No',
        order?.paidAt ? new Date(order.paidAt).toISOString() : '',
        order?.deliveredAt ? new Date(order.deliveredAt).toISOString() : ''
    ];

    const orderTotals = [
        Number(order?.itemsPrice || 0),
        Number(order?.shippingPrice || 0),
        Number(order?.taxPrice || 0),
        order?.coupon?.code || '',
        Number(order?.coupon?.discount || 0),
        order?.referral?.code || '',
        order?.referral?.agentName || '',
        Number(order?.referral?.commissionAmount || 0),
        Number(order?.totalPrice || 0),
        fulfillmentMode,
        asCsvText(trackingNumber),
        isRetailer ? 'Yes' : 'No',
        retailerShopName,
        asCsvText(retailerGstNumber),
        order?.shippingAddress?.name || '',
        order?.shippingAddress?.street || '',
        order?.shippingAddress?.city || '',
        order?.shippingAddress?.state || '',
        asCsvText(order?.shippingAddress?.postalCode || ''),
        order?.shippingAddress?.country || '',
        asCsvText(order?.transactionId || order?.paymentResult?.id || '')
    ];

    const rowsForItems = (items.length ? items : [null]).map((item) => {
        const variant = item?.variant && typeof item.variant === 'object' && !Array.isArray(item.variant)
            ? item.variant
            : {};
        const variantText = Object.entries(variant)
            .filter(([key, value]) => key && value)
            .map(([key, value]) => `${key}: ${value}`)
            .join(', ');
        const serialType = String(item?.serialType || '').trim();

        return [
            ...orderColumns,
            item?.name || '',
            item?.product ?? '',
            variantText,
            Number(item?.qty) || 0,
            Number(item?.price) || 0,
            serialType === 'IMEI' ? '' : asCsvText(item?.serialNumber || ''),
            serialType === 'IMEI' ? asCsvText(item?.serialNumber || '') : '',
            ...orderTotals
        ];
    });

    return rowsForItems;
};

// @desc    Export orders as CSV
// @route   GET /api/orders/export
// @access  Private/Admin
export const exportOrdersCsv = async (req, res) => {
    let orderCursor = null;
    try {
        const { pageNumber, limit, search, status, user, userId, startDate, endDate } = req.query;
        const filter = await buildOrderListFilter({ search, status, user, userId, startDate, endDate });
        const hasPagination = pageNumber !== undefined || limit !== undefined;
        const pageSize = Math.min(100, Math.max(1, Number(limit) || 20));
        const page = Math.max(1, Number(pageNumber) || 1);

        const headers = [
            'Order ID',
            'Display ID',
            'Invoice Number',
            'Order Date',
            'Customer Name',
            'Customer Email',
            'Customer Phone',
            'Status',
            'Payment Method',
            'Payment Status',
            'Is Paid',
            'Paid At',
            'Delivered At',
            'Product Name',
            'Product ID',
            'Variant',
            'Quantity',
            'Unit Price',
            'Serial Number',
            'IMEI Number',
            'Items Price',
            'Shipping Price',
            'Tax Price',
            'Coupon Code',
            'Coupon Discount',
            'Referral Code',
            'Referral Agent',
            'Referral Commission',
            'Total Amount',
            'Fulfillment Mode',
            'Tracking/Waybill Number',
            'Is Retailer',
            'Shop Name',
            'GST Number',
            'Shipping Name',
            'Shipping Street',
            'Shipping City',
            'Shipping State',
            'Shipping Pincode',
            'Shipping Country',
            'Transaction ID'
        ];

        const fileDate = new Date().toISOString().split('T')[0];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="orders_export_${fileDate}.csv"`);

        res.flushHeaders?.();
        res.write(`\uFEFF${headers.map(escapeCsvCell).join(',')}\n`);

        let exportQuery = Order.find(filter)
            // Only the fields the CSV prints: the database link is slow (about
            // 100 KB/s), so the full order documents made "All time" take over
            // a minute and the proxy cut the download off.
            .select(ORDER_EXPORT_SELECT)
            .populate('user', 'name email phone')
            .sort({ createdAt: -1 })
            // Small batches keep rows flowing to the browser, so the proxy's
            // 60 s idle timeout never fires on a long export.
            .batchSize(100)
            .lean();

        if (hasPagination) {
            exportQuery = exportQuery.limit(pageSize).skip(pageSize * (page - 1));
        }

        const productNameMap = await getProductNameMap();
        orderCursor = exportQuery.cursor();

        for await (const order of orderCursor) {
            if (res.destroyed || req.destroyed) {
                break;
            }
            applyCurrentProductNamesSync([order], productNameMap);
            for (const row of formatOrderExportRows(order)) {
                res.write(`${row.map(escapeCsvCell).join(',')}\n`);
            }
        }

        res.end();
    } catch (error) {
        console.error('Export orders CSV error:', error);
        if (orderCursor) {
            try {
                await orderCursor.close();
            } catch {
                // Ignore cursor close errors after primary failure.
            }
        }

        if (!res.headersSent) {
            res.status(500).json({ message: error.message || 'Failed to export orders' });
            return;
        }

        if (!res.destroyed) {
            res.end();
        }
    }
};

// @desc    Update order to delivered
// @route   PUT /api/orders/:id/deliver
// @access  Private/Admin
export const updateOrderToDelivered = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);

        if (order) {
            order.isDelivered = true;
            order.deliveredAt = Date.now();
            order.deliveredVia = 'admin';
            order.status = 'Delivered'; // Syncing status field

            const updatedOrder = await order.save();
            res.json(updatedOrder);
        } else {
            res.status(404).json({ message: 'Order not found' });
        }
    } catch (error) {
        console.error('Update to delivered error:', error);
        res.status(500).json({ message: error.message });
    }
};

// @desc    Update order status (general)
// @route   PUT /api/orders/:id/status
// @access  Private/Admin
const applyOrderStatusUpdate = async (order, status, serialNumbers) => {
    const nextStatus = String(status || '').trim();
    const fulfillmentMode = getFulfillmentMode(order);
    const resolvedFulfillmentMode = fulfillmentMode === 'unassigned' ? 'manual' : fulfillmentMode;

    if (!nextStatus) {
        const error = new Error('Status is required');
        error.statusCode = 400;
        throw error;
    }

    if (resolvedFulfillmentMode === 'manual' && !MANUAL_TRACKING_STATUSES.has(nextStatus)) {
        const error = new Error('Invalid manual fulfillment status');
        error.statusCode = 400;
        throw error;
    }

    if (fulfillmentMode === 'unassigned' && resolvedFulfillmentMode === 'manual') {
        order.fulfillment = {
            ...order.fulfillment,
            mode: 'manual',
            assignedAt: order.fulfillment?.assignedAt || new Date(),
            assignedBy: order.fulfillment?.assignedBy || null
        };
    }

    if (nextStatus === 'Cancelled') {
        if (order.isDelivered || order.deliveredAt || order.status === 'Delivered') {
            const error = new Error('Delivered order cannot be cancelled');
            error.statusCode = 400;
            throw error;
        }

        if (COURIER_PROVIDERS.includes(resolvedFulfillmentMode) && getProviderTrackingIdentifier(order, resolvedFulfillmentMode)) {
            try {
                await cancelShipmentForProvider(order, resolvedFulfillmentMode);
            } catch (error) {
                setProviderCancellationError(order, resolvedFulfillmentMode, error.message || `Failed to cancel ${resolvedFulfillmentMode} shipment`);
                await order.save();
                error.statusCode = 400;
                throw error;
            }
        }

        if (order.status !== 'Cancelled') {
            await restoreOrderStock(order);
        }
    }

    order.status = nextStatus;
    if (nextStatus === 'Delivered') {
        order.isDelivered = true;
        order.deliveredAt = Date.now();
        order.deliveredVia = 'admin';
    }

    // serialNumbers expected to be array of objects: { itemId: "...", serial: "...", type: "..." }
    if (serialNumbers && Array.isArray(serialNumbers) && serialNumbers.length > 0) {
        serialNumbers.forEach(sItem => {
            const item = order.orderItems.find(i => i._id.toString() === sItem.itemId);
            if (item) {
                item.serialNumber = sItem.serial;
                item.serialType = sItem.type || 'Serial Number';
            }
        });
    }

    if (nextStatus === 'Cancelled') {
        await refundCancelledRazorpayOrder(order, 'Order cancelled before delivery');
    }

    const shouldCreateProviderShipment =
        COURIER_PROVIDERS.includes(resolvedFulfillmentMode) &&
        PROVIDER_SYNC_TRIGGER_STATUSES.has(nextStatus) &&
        !getProviderTrackingIdentifier(order, resolvedFulfillmentMode);

    if (shouldCreateProviderShipment) {
        try {
            await createShipmentForProvider(order, resolvedFulfillmentMode);
        } catch (error) {
            setProviderCreationError(order, resolvedFulfillmentMode, error.message || `Failed to create ${resolvedFulfillmentMode} shipment`);
            order.status = 'Pending';
            await order.save();
            error.statusCode = 400;
            throw error;
        }
    }

    const updatedOrder = await order.save();
    await updatedOrder.populate('user', 'name email phone');
    return updatedOrder;
};

export const updateOrderStatus = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        const { status, serialNumbers } = req.body;

        if (order) {
            const updatedOrder = await applyOrderStatusUpdate(order, status, serialNumbers);
            res.json(updatedOrder);
        } else {
            res.status(404).json({ message: 'Order not found' });
        }
    } catch (error) {
        console.error('Update order status error:', error);
        res.status(error.statusCode || 500).json({ message: error.message });
    }
};

// @desc    Update multiple order statuses using the same source-of-truth status path
// @route   PUT /api/orders/bulk-status
// @access  Private/Admin
export const updateBulkOrderStatus = async (req, res) => {
    try {
        const { orderIds, status } = req.body;
        const normalizedIds = Array.isArray(orderIds)
            ? [...new Set(orderIds.map((id) => String(id || '').trim()).filter(Boolean))]
            : [];

        if (!normalizedIds.length) {
            return res.status(400).json({ message: 'Select at least one order' });
        }

        if (!String(status || '').trim()) {
            return res.status(400).json({ message: 'Status is required' });
        }

        const updatedOrders = [];
        const failedOrders = [];

        for (const orderId of normalizedIds) {
            try {
                const order = await Order.findById(orderId);

                if (!order) {
                    failedOrders.push({ id: orderId, message: 'Order not found' });
                    continue;
                }

                const updatedOrder = await applyOrderStatusUpdate(order, status);
                updatedOrders.push(updatedOrder);
            } catch (error) {
                failedOrders.push({
                    id: orderId,
                    message: error.message || 'Failed to update order status'
                });
            }
        }

        res.json({
            message: `${updatedOrders.length} order${updatedOrders.length === 1 ? '' : 's'} updated`,
            updatedOrders,
            failedOrders
        });
    } catch (error) {
        console.error('Bulk update order status error:', error);
        res.status(500).json({ message: error.message });
    }
};


export const __testables = { escapeCsvCell, asCsvText };
