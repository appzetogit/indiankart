import { withVisibility } from '../utils/productVisibility.js';
import Product from '../models/Product.js';
import Category from '../models/Category.js';
import SubCategory from '../models/SubCategory.js';

// Dropdown suggestions ask for a few; the search results page asks for all.
const DEFAULT_PRODUCT_LIMIT = 8;
const MAX_PRODUCT_LIMIT = 500;

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Higher is a better match. Names that start with the query (or a brand that
// equals it) come first, so "samsung" lists Samsung phones before a cover
// that merely mentions Samsung in its description.
const scoreProduct = (product, phrase, words) => {
    const name = String(product.name || '').toLowerCase();
    const brand = String(product.brand || '').toLowerCase();
    const category = String(product.category || '').toLowerCase();
    const tags = (product.tags || []).map((tag) => String(tag).toLowerCase());
    let score = 0;
    if (name === phrase) score += 1000;
    if (name.startsWith(phrase)) score += 400;
    if (name.includes(phrase)) score += 200;
    if (brand === phrase || words.includes(brand)) score += 300;
    if (category === phrase || tags.includes(phrase)) score += 150;
    words.forEach((word) => {
        if (name.split(/\s+/).some((part) => part.startsWith(word))) score += 40;
        if (brand.startsWith(word)) score += 30;
    });
    return score;
};

// @desc    Global search across products, categories, and subcategories
// @route   GET /api/search?q=<text>&limit=<n>
// @access  Public
export const globalSearch = async (req, res) => {
    try {
        // Plain text only: the raw query used to become a regular expression,
        // so a crafted pattern could tie up the database and "(" caused a 500.
        const keyword = (Array.isArray(req.query.q) ? req.query.q[0] : String(req.query.q ?? '')).trim().slice(0, 80);

        if (!keyword) {
            return res.json({ products: [], categories: [], subCategories: [], totalProducts: 0 });
        }

        const requestedLimit = Number.parseInt(req.query.limit, 10);
        const productLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
            ? Math.min(requestedLimit, MAX_PRODUCT_LIMIT)
            : DEFAULT_PRODUCT_LIMIT;

        const phrase = keyword.toLowerCase().replace(/\s+/g, ' ');
        const words = [...new Set(phrase.split(' ').filter(Boolean))].slice(0, 8);
        const phraseRegex = new RegExp(escapeRegex(keyword), 'i');

        // Active categories and subcategories are applied inside the query.
        // Filtering after `.limit(5)` used to throw matches away, so a search
        // for a brand often showed only two or three products.
        const [activeCategories, activeSubCategories] = await Promise.all([
            Category.find({ active: true }).select('id').lean(),
            SubCategory.find({ isActive: true }).select('_id').lean()
        ]);
        const activeCategoryIds = activeCategories.map((c) => c.id);
        const activeSubCategoryIds = activeSubCategories.map((s) => s._id);

        // Every word must appear somewhere (name, brand, category, tags or the
        // short description), so "samsung 5g" finds "Galaxy A35 5G" by Samsung.
        const wordClauses = words.map((word) => {
            const regex = new RegExp(escapeRegex(word), 'i');
            return {
                $or: [
                    { name: regex },
                    { brand: regex },
                    { category: regex },
                    { tags: regex },
                    { shortDescription: regex }
                ]
            };
        });

        const productFilter = withVisibility(req, {
            $and: [
                ...wordClauses,
                { categoryId: { $in: activeCategoryIds } },
                {
                    $or: [
                        { subCategories: { $exists: false } },
                        { subCategories: { $size: 0 } },
                        { subCategories: { $in: activeSubCategoryIds } }
                    ]
                }
            ]
        });

        const [matchedProducts, categories, subCategories] = await Promise.all([
            Product.find(productFilter)
                .select('id name image price originalPrice brand category categoryId subCategories discount rating tags')
                .limit(MAX_PRODUCT_LIMIT)
                .maxTimeMS(5000)
                .lean(),

            Category.find({ name: phraseRegex, active: true })
                .select('id name icon active')
                .limit(5)
                .maxTimeMS(3000),

            SubCategory.find({ name: phraseRegex, isActive: true })
                .populate('category', 'name active')
                .select('name category isActive')
                .limit(6)
                .maxTimeMS(3000)
        ]);

        const rankedProducts = matchedProducts
            .map((product) => ({ product, score: scoreProduct(product, phrase, words) }))
            .sort((a, b) => b.score - a.score)
            .map(({ product }) => {
                // tags were only needed for ranking.
                const { tags: _tags, ...rest } = product;
                return rest;
            });

        // Only subcategories whose parent category is active.
        const filteredSubCategories = subCategories.filter((s) => s.category && s.category.active);

        res.json({
            products: rankedProducts.slice(0, productLimit),
            totalProducts: rankedProducts.length,
            categories,
            subCategories: filteredSubCategories
        });
    } catch (error) {
        console.error('Search error:', error);
        res.status(500).json({ message: 'Search failed' });
    }
};
