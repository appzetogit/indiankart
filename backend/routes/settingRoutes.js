import express from 'express';
import {
    getSettings,
    getCategoryPageConfig,
    getCategoryPageLayout,
    getCategoryPageSection,
    getSubCategoryPageConfig,
    getSubCategoryPageLayout,
    getSubCategoryPageSection,
    updateSettings,
    uploadCategoryPageImage,
    testShadowfax
} from '../controllers/settingController.js';
import { protect, protectOptional, admin, can } from '../middleware/authMiddleware.js';
import { requireSettingsPermission } from '../middleware/settingsPermission.js';
import upload from '../middleware/upload.js';
import { repairLostImages } from '../middleware/repairLostImages.js';

const router = express.Router();

// Swap lost page-builder image files for the product/brand's current photo.
router.use(repairLostImages);

const uploadMiddleware = (req, res, next) => {
    upload.fields([{ name: 'logo', maxCount: 1 }, { name: 'signature', maxCount: 1 }])(req, res, (err) => {
        if (err) {
            console.error('Settings Upload Error:', err);
            return res.status(400).json({ message: 'Settings upload failed', error: err.message });
        }
        next();
    });
};

router.route('/')
    // protectOptional so admins get the full document and anonymous callers
    // get the storefront whitelist from the same endpoint.
    .get(protectOptional, getSettings)
    .put(protect, admin, uploadMiddleware, requireSettingsPermission, updateSettings);

router.get('/category-page-config/:categoryName', getCategoryPageConfig);
router.get('/category-page-layout/:categoryName', getCategoryPageLayout);
router.get('/category-page-section/:categoryName/:sectionId', getCategoryPageSection);
router.get('/subcategory-page-config/:categoryName/:subCategoryName', getSubCategoryPageConfig);
router.get('/subcategory-page-layout/:categoryName/:subCategoryName', getSubCategoryPageLayout);
router.get('/subcategory-page-section/:categoryName/:subCategoryName/:sectionId', getSubCategoryPageSection);

// Checks the saved token with Shadowfax; sends nothing but a tracking lookup.
router.post('/shadowfax/test', protect, admin, can('apiCredentials'), testShadowfax);

router.post('/category-page-image', protect, admin, can('categoryPageBuilder', 'subCategoryPageBuilder'), upload.single('image'), uploadCategoryPageImage);

export default router;
