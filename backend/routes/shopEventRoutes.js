import express from 'express';
import {
    trackShopEvent,
    getShopInsights,
    getProductShopActivity,
    getAbandonedCarts,
    revealAbandonedCartPhone,
    getProductPeople,
    getCustomerActivity
} from '../controllers/shopEventController.js';
import { protect, protectOptional, admin, can } from '../middleware/authMiddleware.js';

const router = express.Router();

router.post('/', protectOptional, trackShopEvent);
router.get('/insights', protect, admin, can('productViews'), getShopInsights);
router.get('/product/:id', protect, admin, can('productViews'), getProductShopActivity);
router.get('/product/:id/people', protect, admin, can('productViews'), getProductPeople);
router.get('/customer/:userId', protect, admin, can('productViews'), getCustomerActivity);
router.get('/abandoned-carts', protect, admin, can('productViews'), getAbandonedCarts);
router.get('/abandoned-carts/:userId/phone', protect, admin, can('productViews'), revealAbandonedCartPhone);

export default router;
