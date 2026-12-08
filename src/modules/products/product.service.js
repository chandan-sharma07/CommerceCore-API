const Product = require('../../models/mongo/Product');
const AppError = require('../../core/AppError');
const { logger } = require('../../core/logger');
const { redisClient } = require('../../config/redis');

const CACHE_PREFIX = 'products:list:';
const CACHE_TTL = 60; // seconds

// ── Cache Helpers ─────────────────────────────────────────────

/**
 * Build a deterministic cache key from query params.
 * Sorted keys ensure {page=1,limit=10} and {limit=10,page=1} produce the same key.
 */
const buildCacheKey = (query) => {
  const params = {};
  ['page', 'limit', 'category', 'minPrice', 'maxPrice', 'sort', 'search'].forEach((key) => {
    if (query[key] !== undefined && query[key] !== null) {
      params[key] = query[key];
    }
  });
  const sorted = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&');
  return `${CACHE_PREFIX}${sorted}`;
};

/**
 * Safely get a value from Redis. Returns null if Redis is unavailable.
 */
const cacheGet = async (key) => {
  try {
    if (redisClient.status !== 'ready') return null;
    return await redisClient.get(key);
  } catch (err) {
    logger.warn(`Redis GET failed (key: ${key}): ${err.message}`);
    return null;
  }
};

/**
 * Safely set a value in Redis with TTL. No-op if Redis is unavailable.
 */
const cacheSet = async (key, value, ttl = CACHE_TTL) => {
  try {
    if (redisClient.status !== 'ready') return;
    await redisClient.set(key, value, 'EX', ttl);
  } catch (err) {
    logger.warn(`Redis SET failed (key: ${key}): ${err.message}`);
  }
};

/**
 * Invalidate all product-list cache entries (pattern: products:list:*).
 * Uses SCAN to avoid blocking Redis with KEYS on large datasets.
 */
const invalidateListCache = async () => {
  try {
    if (redisClient.status !== 'ready') return;

    let cursor = '0';
    do {
      const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', `${CACHE_PREFIX}*`, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        await redisClient.del(...keys);
      }
    } while (cursor !== '0');

    logger.info('Product list cache invalidated');
  } catch (err) {
    logger.warn(`Redis cache invalidation failed: ${err.message}`);
  }
};

// ── Service Methods ───────────────────────────────────────────

/**
 * Create a new product. Invalidates list cache.
 * @param {Object} data - Product data
 * @returns {Promise<Object>} Created product
 */
const create = async (data) => {
  const product = await Product.create(data);
  logger.info(`Product created: ${product.name} (${product._id})`);
  await invalidateListCache();
  return product;
};

/**
 * Get a single product by ID.
 * @param {string} id - MongoDB ObjectId
 * @returns {Promise<Object>} Product document
 */
const getById = async (id) => {
  const product = await Product.findById(id).lean();
  if (!product) {
    throw new AppError('Product not found', 404, 'NOT_FOUND');
  }
  return product;
};

/**
 * List products with pagination, filtering, sorting, and text search.
 * Results are cached in Redis keyed by query params (TTL 60s).
 *
 * @param {Object} query - Query parameters
 * @returns {Promise<{products: Array, pagination: Object, cacheHit: boolean}>}
 */
const list = async ({ page = 1, limit = 10, category, minPrice, maxPrice, sort, search }) => {
  // ── Try cache first ──────────────────────────────────────
  const cacheKey = buildCacheKey({ page, limit, category, minPrice, maxPrice, sort, search });
  const cached = await cacheGet(cacheKey);

  if (cached) {
    logger.debug(`Cache HIT: ${cacheKey}`);
    const parsed = JSON.parse(cached);
    return { ...parsed, cacheHit: true };
  }

  logger.debug(`Cache MISS: ${cacheKey}`);

  // ── DB query ─────────────────────────────────────────────
  const filter = {};

  if (category) {
    filter.category = category;
  }

  if (minPrice !== undefined || maxPrice !== undefined) {
    filter.price = {};
    if (minPrice !== undefined) filter.price.$gte = minPrice;
    if (maxPrice !== undefined) filter.price.$lte = maxPrice;
  }

  if (search) {
    filter.$text = { $search: search };
  }

  // Build sort object
  let sortObj = { createdAt: -1 }; // default: newest first
  if (sort) {
    const parts = sort.split('_');
    const field = parts.slice(0, -1).join('_'); // handle 'createdAt_asc'
    const order = parts[parts.length - 1];
    sortObj = { [field]: order === 'asc' ? 1 : -1 };
  }

  const skip = (page - 1) * limit;

  const [products, total] = await Promise.all([
    Product.find(filter).sort(sortObj).skip(skip).limit(limit).lean(),
    Product.countDocuments(filter)
  ]);

  const totalPages = Math.ceil(total / limit);

  const result = {
    products,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages
    }
  };

  // ── Store in cache ───────────────────────────────────────
  await cacheSet(cacheKey, JSON.stringify(result));

  return { ...result, cacheHit: false };
};

/**
 * Update a product by ID. Invalidates list cache.
 * @param {string} id - MongoDB ObjectId
 * @param {Object} data - Fields to update
 * @returns {Promise<Object>} Updated product
 */
const update = async (id, data) => {
  const product = await Product.findByIdAndUpdate(id, data, {
    new: true,
    runValidators: true
  });

  if (!product) {
    throw new AppError('Product not found', 404, 'NOT_FOUND');
  }

  logger.info(`Product updated: ${product.name} (${product._id})`);
  await invalidateListCache();
  return product;
};

/**
 * Delete a product by ID. Invalidates list cache.
 * @param {string} id - MongoDB ObjectId
 * @returns {Promise<Object>} Deleted product
 */
const remove = async (id) => {
  const product = await Product.findByIdAndDelete(id);

  if (!product) {
    throw new AppError('Product not found', 404, 'NOT_FOUND');
  }

  logger.info(`Product deleted: ${product.name} (${product._id})`);
  await invalidateListCache();
  return product;
};

module.exports = {
  create,
  getById,
  list,
  update,
  remove
};
