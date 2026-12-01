// Couriers booked and tracked through an API.
export const COURIER_MODES = ['delhivery', 'ekart', 'shadowfax'];

export const getFulfillmentMode = (order) => {
    const explicitMode = String(order?.fulfillment?.mode || '').trim();
    if (explicitMode && explicitMode !== 'unassigned') {
        return explicitMode;
    }

    if (order?.delhivery?.waybill) return 'delhivery';
    if (order?.ekart?.trackingNumber) return 'ekart';
    if (order?.shadowfax?.awbNumber) return 'shadowfax';
    return explicitMode || 'unassigned';
};

export const getShippingProviderLabel = (mode) => {
    if (mode === 'delhivery') return 'Delhivery';
    if (mode === 'ekart') return 'Ekart';
    if (mode === 'shadowfax') return 'Shadowfax';
    if (mode === 'manual') return 'Manual';
    return 'Not assigned';
};

export const isCourierMode = (mode) => COURIER_MODES.includes(mode);

export const getTrackingIdentifier = (order, mode) => {
    if (mode === 'delhivery') return String(order?.delhivery?.waybill || '').trim();
    if (mode === 'ekart') return String(order?.ekart?.trackingNumber || '').trim();
    if (mode === 'shadowfax') return String(order?.shadowfax?.awbNumber || '').trim();
    return '';
};

// Tracking id of whichever courier holds the shipment.
export const getAnyTrackingIdentifier = (order) => (
    getTrackingIdentifier(order, getFulfillmentMode(order))
    || String(order?.delhivery?.waybill || order?.ekart?.trackingNumber || order?.shadowfax?.awbNumber || '').trim()
);

export const getTrackingIdentifierLabel = (mode) => {
    if (mode === 'delhivery') return 'Waybill';
    if (mode === 'ekart') return 'Tracking Number';
    if (mode === 'shadowfax') return 'AWB';
    return 'Tracking ID';
};

export const getShippingError = (order, mode) => (
    isCourierMode(mode) ? String(order?.[mode]?.lastError || '').trim() : ''
);

export const getShippingPickupLocation = (order, mode) => (
    isCourierMode(mode) ? String(order?.[mode]?.pickupLocation || '').trim() : ''
);

export const getShippingSyncedAt = (order, mode) => (
    isCourierMode(mode) ? order?.[mode]?.syncedAt || null : null
);

// Why Shadowfax can't book yet, or '' when it can. Uses the admin settings
// copy (shadowfaxTokenSet is only sent to admins).
export const getShadowfaxSetupProblem = (settings) => {
    if (!settings || settings.shadowfaxTokenSet === undefined) return '';
    if (!settings.shadowfaxTokenSet) {
        return 'Shadowfax is not set up yet: save its API token in Settings > API Credentials > Shadowfax.';
    }
    const pickups = (Array.isArray(settings.shadowfaxWarehouses) ? settings.shadowfaxWarehouses : [])
        .filter((entry) => String(entry?.name || '').trim());
    if (!pickups.length) {
        return 'Add a Shadowfax pickup address in Settings > API Credentials > Shadowfax first.';
    }
    return '';
};
