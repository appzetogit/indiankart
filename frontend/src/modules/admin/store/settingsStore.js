import { create } from 'zustand';
import API from '../../../services/api';

const SETTINGS_CACHE_TTL_MS = 2 * 60 * 1000;
let settingsFetchPromise = null;
let settingsFetchPromiseToken = null;
let settingsFetchedAt = 0;
// The admin login the cached copy was fetched with. Signed out, the server
// returns only the public fields; reusing that copy after signing in showed
// the API Credentials page blank, and saving it would have wiped every
// courier setting. The cache is only reused for the same login.
let settingsFetchedWithToken = null;

const readAdminToken = () => {
    try {
        const direct = localStorage.getItem('admin-auth-token');
        if (direct) return direct;
        const stored = JSON.parse(localStorage.getItem('admin-auth-storage') || 'null');
        return stored?.state?.adminUser?.token || null;
    } catch {
        return null;
    }
};

// Fields the server only returns to an admin; their presence proves the copy
// is the full settings document, not the public subset.
const ADMIN_ONLY_FIELDS = ['deliveryApi', 'delhiveryWarehouses', 'ekartWarehouses', 'ekartCreateShipmentPath'];
const isFullAdminCopy = (data) => Boolean(data) && ADMIN_ONLY_FIELDS.some((field) => field in data);

const useSettingsStore = create((set, get) => ({
    settings: null,
    // True only when `settings` is the full document an admin gets.
    isAdminCopy: false,
    isLoading: false,
    error: null,

    fetchSettings: async (force = false) => {
        const token = readAdminToken();
        const hasFreshCache =
            !force &&
            get().settings &&
            settingsFetchedWithToken === token &&
            (Date.now() - settingsFetchedAt) < SETTINGS_CACHE_TTL_MS;

        if (hasFreshCache) {
            return get().settings;
        }

        if (settingsFetchPromise && settingsFetchPromiseToken === token) {
            return settingsFetchPromise;
        }

        set({ isLoading: true, error: null });

        const request = (async () => {
            try {
                const { data } = await API.get('/settings');
                // A request started before a login change must not overwrite
                // the copy fetched with the current login.
                if (readAdminToken() !== token) return data;
                settingsFetchedAt = Date.now();
                settingsFetchedWithToken = token;
                set({ settings: data, isAdminCopy: Boolean(token) && isFullAdminCopy(data), isLoading: false, error: null });
                return data;
            } catch (error) {
                set({
                    error: error.response?.data?.message || error.message,
                    isLoading: false
                });
                throw error;
            } finally {
                if (settingsFetchPromise === request) {
                    settingsFetchPromise = null;
                    settingsFetchPromiseToken = null;
                }
            }
        })();
        settingsFetchPromise = request;
        settingsFetchPromiseToken = token;

        return request;
    },

    updateSettings: async (payload, requestConfig = {}) => {
        set({ isLoading: true, error: null });

        try {
            const { data } = await API.put('/settings', payload, requestConfig);
            settingsFetchedAt = Date.now();
            settingsFetchedWithToken = readAdminToken();
            // A save that doesn't touch the page-builder catalogs doesn't return them.
            set((state) => ({
                settings: { ...state.settings, ...data },
                isAdminCopy: state.isAdminCopy || isFullAdminCopy(data),
                isLoading: false,
                error: null
            }));
            return data;
        } catch (error) {
            set({
                error: error.response?.data?.message || error.message,
                isLoading: false
            });
            throw error;
        }
    }
}));

export default useSettingsStore;
