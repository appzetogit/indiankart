import mongoose from 'mongoose';

const settingSchema = mongoose.Schema({
    sellerName: { type: String, required: true, default: 'My Store' },
    sellerAddress: { type: String, required: true, default: 'Store Address' },
    gstNumber: { type: String, default: '' },
    panNumber: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    // Bumped on every page-builder save. A save must name the version it was
    // made from, so a stale copy (another admin, an old tab) can't overwrite
    // newer changes.
    categoryPageCatalogVersion: { type: Number, default: 0 },
    subCategoryPageCatalogVersion: { type: Number, default: 0 },
    signatureUrl: { type: String, default: '' },
    contactEmail: { type: String, default: '' },
    contactPhone: { type: String, default: '' },
    fssai: { type: String, default: '' },
    shippingCharge: { type: Number, default: 40 },
    freeShippingThreshold: { type: Number, default: 500 },
    minShippingOrderAmount: { type: Number, default: 0 },
    maxShippingOrderAmount: { type: Number, default: 499 },
    razorpayKeyId: { type: String, default: '' },
    razorpayKeySecret: { type: String, default: '', select: false },
    // Signs Razorpay webhook calls; set in Razorpay Dashboard > Webhooks.
    razorpayWebhookSecret: { type: String, default: '', select: false },
    deliveryApi: { type: String, default: '' },
    delhiveryClientName: { type: String, default: '' },
    delhiveryPickupLocation: { type: String, default: '' },
    // Registered Delhivery pickup warehouses. Delhivery exposes no API to list
    // these, so they are maintained here and offered when assigning a shipment.
    // `name` must match the warehouse name in Delhivery exactly.
    delhiveryWarehouses: {
        type: [
            {
                _id: false,
                name: { type: String, default: '' },
                address: { type: String, default: '' },
                city: { type: String, default: '' },
                state: { type: String, default: '' },
                pin: { type: String, default: '' },
                phone: { type: String, default: '' },
            },
        ],
        default: [],
    },
    delhiveryToken: { type: String, default: '', select: false },
    ekartBaseUrl: { type: String, default: '' },
    ekartTrackingBaseUrl: { type: String, default: '' },
    ekartClientId: { type: String, default: '' },
    ekartClientName: { type: String, default: '' },
    ekartPickupLocation: { type: String, default: '' },
    // Registered Ekart pickup addresses; the admin picks one per order.
    // `name` must match the address name in the Ekart dashboard exactly, and
    // `gst` is that office's GST number (offices in other states differ).
    ekartWarehouses: {
        type: [
            {
                _id: false,
                name: { type: String, default: '' },
                address: { type: String, default: '' },
                city: { type: String, default: '' },
                state: { type: String, default: '' },
                pin: { type: String, default: '' },
                phone: { type: String, default: '' },
                gst: { type: String, default: '' },
            },
        ],
        default: [],
    },
    ekartUsername: { type: String, default: '' },
    ekartPassword: { type: String, default: '', select: false },
    ekartApiKey: { type: String, default: '', select: false },
    ekartCreateShipmentPath: { type: String, default: '/api/v1/package/create' },
    ekartTrackingPath: { type: String, default: '/api/v1/track/{id}' },
    ekartCancelPath: { type: String, default: '/api/v1/package/cancel' },
    // Shadowfax (SFX 360). The token comes from shadowfax360.in > Settings >
    // Integrations; staging and production tokens differ.
    shadowfaxEnvironment: { type: String, enum: ['staging', 'production'], default: 'staging' },
    shadowfaxToken: { type: String, default: '', select: false },
    shadowfaxPickupLocation: { type: String, default: '' },
    // Shadowfax needs the full pickup address on every order, so each entry
    // must have address, city, pin and phone.
    shadowfaxWarehouses: {
        type: [
            {
                _id: false,
                name: { type: String, default: '' },
                address: { type: String, default: '' },
                city: { type: String, default: '' },
                state: { type: String, default: '' },
                pin: { type: String, default: '' },
                phone: { type: String, default: '' },
            },
        ],
        default: [],
    },
    categoryPageCatalog: { type: [mongoose.Schema.Types.Mixed], default: [] },
    subCategoryPageCatalog: { type: [mongoose.Schema.Types.Mixed], default: [] },
    codAdvancedPaymentEnabled: { type: Boolean, default: false },
    codAdvancedPaymentAmount: { type: Number, default: 0 },
}, {
    timestamps: true,
});

const Setting = mongoose.model('Setting', settingSchema);

export default Setting;
