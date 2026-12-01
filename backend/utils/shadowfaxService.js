import axios from 'axios';
import Setting from '../models/Setting.js';

// Shadowfax forward-logistics (marketplace) API.
// Docs: https://developer.shadowfax.in/docs/api/forward-logistics
// Auth is a static token from the SFX 360 portal (Settings > Integrations),
// sent as "Authorization: Token <token>". Staging and production use
// different tokens and hosts.
const SHADOWFAX_BASE_URLS = {
    production: 'https://dale.shadowfax.in/api',
    staging: 'https://dale.staging.shadowfax.in/api'
};
const CREATE_PATH = '/v3/clients/orders/';
const CANCEL_PATH = '/v3/clients/orders/cancel/';
const TRACK_PATH = '/v4/clients/orders/{awb}/track/';

const sanitizeText = (value = '') => (
    String(value || '')
        .replace(/[&#%;\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
);

const normalizePhone = (value = '') => {
    const digits = String(value || '').replace(/\D/g, '');
    if (digits.length >= 10) return digits.slice(-10);
    return digits;
};

const toPincode = (value) => Number(String(value || '').replace(/\D/g, '')) || 0;

// Shadowfax answers rejections with HTTP 200 and message "Failure", so a 200
// alone never means success.
const isFailureResponse = (data) => String(data?.message || '').trim().toLowerCase() !== 'success';

const describeErrors = (errors) => {
    if (!errors) return '';
    if (typeof errors === 'string') return sanitizeText(errors);
    if (Array.isArray(errors)) return errors.map(describeErrors).filter(Boolean).join('; ');
    if (typeof errors === 'object') {
        return Object.entries(errors)
            .map(([key, value]) => `${key}: ${describeErrors(value)}`)
            .join('; ');
    }
    return sanitizeText(errors);
};

const getShadowfaxErrorMessage = (error, fallbackMessage) => {
    const data = error?.response?.data;
    const status = error?.response?.status;
    if (status === 401 || status === 403) {
        return 'Shadowfax rejected the API token. Check the token and environment (staging/production) in Settings > API Credentials > Shadowfax.';
    }
    const detail = describeErrors(data?.errors) || sanitizeText(data?.detail || data?.responseMsg || data?.message || '');
    return detail || error?.message || fallbackMessage || 'Shadowfax request failed.';
};

// Maps Shadowfax status_id values onto the steps the rest of the app uses
// (see applyCourierTracking in orderController). Full list:
// https://developer.shadowfax.in/docs/api/forward-logistics/~schemas
const STATUS_TO_STEP = {
    new: 'Processing',
    assigned_for_pickup: 'Scheduled',
    assigned_for_seller_pickup: 'Scheduled',
    ofp: 'Scheduled',
    seller_initiated_delay: 'Not Picked',
    seller_not_contactable: 'Not Picked',
    pickup_not_attempted: 'Not Picked',
    pickup_on_hold: 'Not Picked',
    qc_failed: 'Not Picked',
    picked: 'Picked Up',
    received_from_client_warehouse: 'Picked Up',
    recd_at_rev_hub: 'In Transit',
    recd_at_fwd_hub: 'In Transit',
    recd_at_fwd_dc: 'In Transit',
    pending_inscan: 'In Transit',
    pincode_updated: 'In Transit',
    ewb_on_hold: 'In Transit',
    assigned_for_delivery: 'Out for Delivery',
    ofd: 'Out for Delivery',
    // Failed attempts: the parcel stays with Shadowfax for another try.
    cid: 'Out for Delivery',
    nc: 'Out for Delivery',
    na: 'Out for Delivery',
    on_hold: 'Out for Delivery',
    reopen_ndr: 'Out for Delivery',
    delivered: 'Delivered',
    // Only part of the order reached the customer; not a full delivery.
    partially_delivered: 'Out for Delivery',
    cancelled_by_customer: 'Cancelled',
    cancelled: 'Cancelled',
    rts: 'RTO',
    rts_in_process: 'RTO',
    rts_d: 'RTO',
    rts_nd: 'RTO',
    rto: 'RTO',
    rto_d: 'RTO',
    rto_nd: 'RTO',
    lost: 'RTO'
};

const getMappedTrackingStep = (statusId = '') => {
    const key = String(statusId || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) return '';
    if (STATUS_TO_STEP[key]) return STATUS_TO_STEP[key];
    if (key.startsWith('cancel')) return 'Cancelled';
    return '';
};

const getShadowfaxSettings = async () => {
    const settings = await Setting.findOne()
        .select('+shadowfaxToken -categoryPageCatalog -subCategoryPageCatalog')
        .lean();
    const environment = settings?.shadowfaxEnvironment === 'production' ? 'production' : 'staging';
    return {
        settings,
        environment,
        baseUrl: SHADOWFAX_BASE_URLS[environment],
        token: String(settings?.shadowfaxToken || '').trim(),
        pickupLocation: String(settings?.shadowfaxPickupLocation || '').trim()
    };
};

const requireToken = (config) => {
    if (!config.token) {
        throw new Error('Shadowfax API token is missing. Save it in Settings > API Credentials > Shadowfax.');
    }
};

const authHeaders = (config) => ({
    Authorization: `Token ${config.token}`,
    'Content-Type': 'application/json'
});

// Shadowfax needs the full pickup address on every order, so the pickup must be
// one of the saved Shadowfax warehouses (with address, city, pin and phone).
const resolveShadowfaxPickup = (settings, requestedName = '') => {
    const saved = (Array.isArray(settings?.shadowfaxWarehouses) ? settings.shadowfaxWarehouses : [])
        .filter((entry) => String(entry?.name || '').trim());
    if (!saved.length) {
        throw new Error('Add a Shadowfax pickup address in Settings > API Credentials > Shadowfax first.');
    }
    const requested = String(requestedName || '').trim();
    if (requested) {
        const match = saved.find((entry) => String(entry.name).trim() === requested);
        if (!match) {
            throw new Error(`"${requested}" is not a saved Shadowfax pickup address.`);
        }
        return match;
    }
    const defaultName = String(settings?.shadowfaxPickupLocation || '').trim();
    return saved.find((entry) => String(entry.name).trim() === defaultName) || saved[0];
};

const buildAddressBlock = (pickup, sellerName) => {
    const missing = ['address', 'city', 'pin', 'phone'].filter((field) => !String(pickup?.[field] || '').trim());
    if (missing.length) {
        throw new Error(`Shadowfax pickup address "${pickup?.name}" is missing: ${missing.join(', ')}. Complete it in Settings > API Credentials > Shadowfax.`);
    }
    return {
        name: sanitizeText(sellerName || pickup.name),
        contact: normalizePhone(pickup.phone),
        address_line_1: sanitizeText(pickup.address),
        city: sanitizeText(pickup.city),
        state: sanitizeText(pickup.state || ''),
        pincode: toPincode(pickup.pin)
    };
};

const buildShipmentPayload = (order, settings, pickup, clientOrderId) => {
    const shippingAddress = order?.shippingAddress || {};
    const orderItems = Array.isArray(order?.orderItems) ? order.orderItems : [];
    const totalQuantity = orderItems.reduce((sum, item) => sum + (Number(item?.qty) || 0), 0) || 1;
    const totalAmount = Math.max(1, Number(order?.totalPrice || 0));
    // Prepaid only when the order is actually paid (same rule as the other couriers).
    const isPrepaid = order?.isPaid === true;
    // Only a paid COD advance lowers what the rider collects; remainingCodBalance
    // defaults to 0 on older orders, which would otherwise ship COD as ₹0.
    const codAmount = isPrepaid
        ? 0
        : (order?.isCodAdvancedPaid === true ? Number(order.remainingCodBalance) || 0 : totalAmount);
    const customerPhone = normalizePhone(shippingAddress?.phone || '');
    const alternatePhone = [shippingAddress?.alternatePhone, order?.alternatePhone]
        .map((value) => normalizePhone(value || ''))
        .find((value) => value && value !== customerPhone) || '';
    const sellerName = sanitizeText(settings?.sellerName || 'IndianKart');
    const invoiceNumber = sanitizeText(order?.invoiceNumber || order?.displayId || order?._id || '');

    if (!customerPhone) {
        throw new Error('Customer phone number is required before creating a Shadowfax shipment.');
    }
    if (!toPincode(shippingAddress?.postalCode)) {
        throw new Error('Customer pincode is required before creating a Shadowfax shipment.');
    }

    const pickupAddress = buildAddressBlock(pickup, sellerName);
    const weightGrams = Number(order?.shippingWeight) > 0 ? Number(order.shippingWeight) : totalQuantity * 500;

    return {
        order_type: 'marketplace',
        order_details: {
            client_order_id: clientOrderId,
            actual_weight: Number((weightGrams / 1000).toFixed(3)),
            product_value: totalAmount,
            total_amount: totalAmount,
            payment_mode: isPrepaid ? 'prepaid' : 'cod',
            cod_amount: Math.max(0, Number(codAmount) || 0),
            order_service: 'Regular'
        },
        customer_details: {
            name: sanitizeText(shippingAddress?.name || 'Customer'),
            contact: customerPhone,
            ...(alternatePhone ? { alternate_contact: alternatePhone } : {}),
            address_line_1: sanitizeText(shippingAddress?.street || ''),
            city: sanitizeText(shippingAddress?.city || ''),
            state: sanitizeText(shippingAddress?.state || ''),
            pincode: toPincode(shippingAddress?.postalCode)
        },
        pickup_details: {
            pickup_type: 'seller',
            ...pickupAddress
        },
        return_details: {
            return_type: 'seller',
            ...pickupAddress
        },
        product_details: (orderItems.length ? orderItems : [{ name: 'Item', price: totalAmount, qty: 1 }]).map((item, index) => ({
            sku_name: sanitizeText(item?.name || 'Item').slice(0, 200),
            sku_id: sanitizeText(item?.sku || item?.product || `${clientOrderId}-${index + 1}`),
            price: Math.max(0, Number(item?.price) || 0),
            quantity: Math.max(1, Number(item?.qty) || 1),
            category: 'General Merchandise',
            ...(item?.hsnCode ? { hsn_code: sanitizeText(item.hsnCode) } : {}),
            invoice_no: invoiceNumber
        }))
    };
};

export const createShadowfaxShipment = async (order, options = {}) => {
    try {
        const config = await getShadowfaxSettings();
        requireToken(config);

        const pickup = resolveShadowfaxPickup(config.settings, options?.pickupLocationName);
        // client_order_id must be unique at Shadowfax; a re-booking after a
        // cancellation gets "-R<n>" so it never collides with the old one.
        const baseReference = sanitizeText(order?.displayId || order?._id || '');
        const priorShipments = Math.max(
            Number(order?.shadowfax?.shipmentAttempts) || 0,
            Array.isArray(order?.shadowfax?.previousAwbNumbers) ? order.shadowfax.previousAwbNumbers.length : 0
        );
        const attemptNumber = priorShipments + 1;
        const clientOrderId = attemptNumber > 1 ? `${baseReference}-R${attemptNumber}` : baseReference;
        const payload = buildShipmentPayload(order, config.settings, pickup, clientOrderId);

        const { data } = await axios.post(`${config.baseUrl}${CREATE_PATH}`, payload, {
            headers: authHeaders(config),
            timeout: 30000
        });

        const awbNumber = sanitizeText(data?.data?.awb_number || '');
        if (isFailureResponse(data) || !awbNumber) {
            throw new Error(describeErrors(data?.errors) || sanitizeText(data?.message) || 'Shadowfax shipment was not created.');
        }

        return {
            awbNumber,
            providerOrderId: clientOrderId,
            shipmentAttempts: attemptNumber,
            pickupLocation: pickup.name,
            environment: config.environment,
            requestPayload: payload,
            responsePayload: data
        };
    } catch (error) {
        throw new Error(getShadowfaxErrorMessage(error, 'Shadowfax shipment was not created.'));
    }
};

const normalizeTrackingResponse = (data, awbNumber) => {
    const details = data?.order_details || {};
    const events = (Array.isArray(data?.tracking_details) ? data.tracking_details : [])
        .map((entry) => ({
            statusId: String(entry?.status_id || '').trim(),
            status: sanitizeText(entry?.status || entry?.status_id || ''),
            location: sanitizeText(entry?.location || ''),
            time: entry?.created || null,
            remarks: sanitizeText(entry?.remarks || '')
        }))
        .filter((entry) => entry.status || entry.time)
        .sort((first, second) => new Date(first.time || 0).getTime() - new Date(second.time || 0).getTime());

    const stepTimes = {};
    events.forEach((event) => {
        const step = getMappedTrackingStep(event.statusId);
        if (step && event.time && !stepTimes[step]) stepTimes[step] = event.time;
    });

    const latest = events[events.length - 1];
    const statusId = String(details?.status || latest?.statusId || '').trim();

    return {
        trackingNumber: sanitizeText(details?.awb_number || awbNumber),
        currentStatus: sanitizeText(details?.status_display || latest?.status || statusId),
        currentStatusId: statusId,
        mappedCurrentStep: getMappedTrackingStep(statusId),
        currentLocation: latest?.location || '',
        lastUpdatedAt: latest?.time || null,
        expectedDeliveryDate: details?.promised_delivery_date || null,
        stepTimes,
        // Newest first, like the other couriers' scan lists.
        scans: events.map(({ statusId: _ignored, ...event }) => event).reverse(),
        rawResponse: data
    };
};

export const fetchShadowfaxTracking = async (orderOrAwb) => {
    try {
        const awbNumber = String(
            typeof orderOrAwb === 'string' ? orderOrAwb : orderOrAwb?.shadowfax?.awbNumber || ''
        ).trim();
        if (!awbNumber) {
            throw new Error('Shadowfax AWB is not available for this order yet.');
        }

        const config = await getShadowfaxSettings();
        requireToken(config);

        const { data } = await axios.get(
            `${config.baseUrl}${TRACK_PATH.replace('{awb}', encodeURIComponent(awbNumber))}`,
            { headers: authHeaders(config), timeout: 20000 }
        );

        if (isFailureResponse(data)) {
            throw new Error(describeErrors(data?.errors) || 'Shadowfax tracking is not available yet.');
        }

        return normalizeTrackingResponse(data, awbNumber);
    } catch (error) {
        throw new Error(getShadowfaxErrorMessage(error, 'Failed to fetch Shadowfax tracking.'));
    }
};

export const cancelShadowfaxShipment = async (order, remarks = 'Order cancelled by seller') => {
    try {
        const awbNumber = String(order?.shadowfax?.awbNumber || '').trim();
        if (!awbNumber) {
            throw new Error('Shadowfax AWB is not available for this order yet.');
        }

        const config = await getShadowfaxSettings();
        requireToken(config);

        const requestPayload = { request_id: awbNumber, cancel_remarks: sanitizeText(remarks) };
        const { data } = await axios.post(`${config.baseUrl}${CANCEL_PATH}`, requestPayload, {
            headers: authHeaders(config),
            timeout: 20000
        });

        const code = Number(data?.responseCode);
        if (Number.isFinite(code) && code !== 200) {
            throw new Error(sanitizeText(data?.responseMsg || 'Shadowfax did not cancel the shipment.'));
        }

        return { requestPayload, responsePayload: data };
    } catch (error) {
        throw new Error(getShadowfaxErrorMessage(error, 'Failed to cancel Shadowfax shipment.'));
    }
};

// Checks the saved token and pickup addresses without booking anything: a
// tracking lookup for an AWB that does not exist. Shadowfax answers 401/403
// for a bad token and "not found"/Failure for a good one.
export const testShadowfaxConnection = async () => {
    const config = await getShadowfaxSettings();
    const pickups = (Array.isArray(config.settings?.shadowfaxWarehouses) ? config.settings.shadowfaxWarehouses : [])
        .filter((entry) => String(entry?.name || '').trim());
    const incompletePickups = pickups
        .filter((entry) => ['address', 'city', 'pin', 'phone'].some((field) => !String(entry?.[field] || '').trim()))
        .map((entry) => entry.name);
    requireToken(config);

    try {
        await axios.get(`${config.baseUrl}${TRACK_PATH.replace('{awb}', 'SFXCONNECTIONTEST0')}`, {
            headers: authHeaders(config),
            timeout: 15000
        });
    } catch (error) {
        const status = error?.response?.status;
        if (status === 401 || status === 403) {
            throw new Error(`Shadowfax rejected the token for ${config.environment}. Check you pasted the ${config.environment === 'production' ? 'Production' : 'Testing'} token and the environment matches.`);
        }
        if (!error?.response) {
            throw new Error(`Could not reach Shadowfax ${config.environment}: ${error.message}`);
        }
        // Any other answer (404 etc.) means the token was accepted.
    }

    // Ask Shadowfax whether it picks up normal parcels at each pickup pincode.
    // Coverage is per account and per tier: "Large_Mkt" only (heavy goods)
    // still rejects a normal parcel with "Pickup pincode … is not serviceable".
    const pickupPins = [...new Set(pickups.map((entry) => String(entry.pin || '').replace(/\D/g, '')).filter(Boolean))];
    const unservedPickups = [];
    if (pickupPins.length) {
        try {
            const { data } = await axios.get(`${config.baseUrl}/v1/clients/serviceability/`, {
                headers: authHeaders(config),
                params: { service: 'seller_pickup', pincodes: pickupPins.join(',') },
                timeout: 15000
            });
            const served = new Map((Array.isArray(data) ? data : []).map((row) => [String(row?.code), row?.services || []]));
            pickups.forEach((entry) => {
                const pin = String(entry.pin || '').replace(/\D/g, '');
                const services = served.get(pin) || [];
                if (!services.includes('Marketplace')) {
                    unservedPickups.push(`${entry.name} (${pin}${services.length ? `: only ${services.join(', ')}` : ': not served'})`);
                }
            });
        } catch (error) {
            // Coverage could not be checked; the token check above still stands.
        }
    }

    const problems = [];
    if (!pickups.length) problems.push('add a pickup address');
    if (unservedPickups.length) {
        problems.push(`Shadowfax does not pick up normal parcels from ${unservedPickups.join('; ')}. Ask your Shadowfax account manager to enable these pickup pincodes`);
    }
    if (incompletePickups.length) problems.push(`complete the pickup address${incompletePickups.length > 1 ? 'es' : ''}: ${incompletePickups.join(', ')}`);

    return {
        ok: problems.length === 0,
        environment: config.environment,
        message: problems.length
            ? `Token works on ${config.environment}. Before shipping: ${problems.join('; ')}.`
            : `Connected to Shadowfax ${config.environment}. Ready to ship from ${pickups.length} pickup address${pickups.length > 1 ? 'es' : ''}.`
    };
};

export const __testables = { getMappedTrackingStep, resolveShadowfaxPickup, buildShipmentPayload, normalizeTrackingResponse };

export { getMappedTrackingStep };
