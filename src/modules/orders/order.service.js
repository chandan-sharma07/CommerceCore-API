const crypto = require('crypto');
const { Op } = require('sequelize');
const config = require('../../config');
const Product = require('../../models/mongo/Product');
const { sequelize, Order, OrderItem, Payment, OrderIdempotency, StockCompensation } = require('../../models/mysql');
const AppError = require('../../core/AppError');
const { logger } = require('../../core/logger');

const STALE_IDEMPOTENCY_LOCK_MS = 5 * 60 * 1000;

const PAYMENT_TRANSITIONS = Object.freeze({
  pending: {
    success: { paymentStatus: 'success', orderStatus: 'paid' },
    failed: { paymentStatus: 'failed', orderStatus: 'failed' }
  }
});

const isMockPaymentEnabled = () => {
  return process.env.NODE_ENV !== 'production' && config.nodeEnv !== 'production' && config.payment.allowMock === true;
};

/**
 * Development/demo mock payment simulator.
 * Explicitly non-production: never a real payment gateway integration.
 * @param {'success'|'failed'} requestedOutcome
 */
const simulateMockPayment = (requestedOutcome) => {
  logger.info(`[MOCK_PAYMENT_DEMO] Simulating mock payment outcome="${requestedOutcome}"`);
  return {
    outcome: requestedOutcome,
    provider: 'mock_demo'
  };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Computes a deterministic SHA-256 fingerprint for an order request payload.
 * Normalizes item key ordering so semantically identical JSON payloads match.
 * @param {Array<{productId: string, quantity: number}>} items
 * @returns {string}
 */
const computeOrderRequestHash = (items) => {
  const canonicalItems = items.map((item) => ({
    productId: String(item.productId),
    quantity: Number(item.quantity)
  }));

  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ items: canonicalItems }))
    .digest('hex');
};

/**
 * Fetches an order with items and payment, strictly scoped to the owning user.
 * @param {string} orderId
 * @param {string} userId
 */
const fetchUserOrderById = async (orderId, userId) => {
  return Order.findOne({
    where: { id: orderId, user_id: userId },
    include: [
      { model: OrderItem, as: 'items' },
      { model: Payment, as: 'payment' }
    ]
  });
};

/**
 * Acquires a user-scoped DB-level idempotency lock before any stock mutation.
 * - Same user + same key + same payload (completed) -> returns existing order.
 * - Same user + same key + different payload -> throws 409 IDEMPOTENCY_CONFLICT.
 * - Same user + same key + concurrent in-flight -> waits briefly for completion.
 * @param {string} userId
 * @param {string} idempotencyKey
 * @param {string} requestHash
 */
const acquireIdempotencySlot = async (userId, idempotencyKey, requestHash) => {
  const maxAttempts = 50;
  const pollIntervalMs = 100;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const lockRecord = await OrderIdempotency.create({
        user_id: userId,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        status: 'processing'
      });
      return { lockRecord, existingOrder: null };
    } catch (err) {
      if (err.name !== 'SequelizeUniqueConstraintError') {
        throw err;
      }

      const existing = await OrderIdempotency.findOne({
        where: { user_id: userId, idempotency_key: idempotencyKey }
      });

      if (!existing) {
        // Concurrent request failed and released the slot; retry acquisition.
        continue;
      }

      if (existing.request_hash !== requestHash) {
        throw new AppError(
          'Idempotency key has already been used with a different request payload',
          409,
          'IDEMPOTENCY_CONFLICT'
        );
      }

      if (existing.status === 'completed' && existing.order_id) {
        const existingOrder = await fetchUserOrderById(existing.order_id, userId);
        if (existingOrder) {
          logger.info(`Idempotent hit: returning existing order ${existingOrder.id} for user ${userId}`);
          return { lockRecord: null, existingOrder };
        }
      }

      // Clean up abandoned processing locks if a previous worker crashed mid-flight.
      const lockAgeMs = Date.now() - new Date(existing.updated_at).getTime();
      if (existing.status === 'processing' && lockAgeMs > STALE_IDEMPOTENCY_LOCK_MS) {
        const cutoff = new Date(Date.now() - STALE_IDEMPOTENCY_LOCK_MS);
        await OrderIdempotency.destroy({
          where: {
            id: existing.id,
            status: 'processing',
            updated_at: { [Op.lt]: cutoff }
          }
        });
        continue;
      }

      await sleep(pollIntervalMs);
    }
  }

  throw new AppError(
    'An order request with this idempotency key is already in progress',
    409,
    'IDEMPOTENCY_IN_PROGRESS'
  );
};

/**
 * Releases an uncommitted 'processing' idempotency slot so failed requests can be retried.
 * @param {Object|null} lockRecord
 */
const releaseIdempotencySlot = async (lockRecord) => {
  if (!lockRecord) return;
  try {
    await OrderIdempotency.destroy({
      where: { id: lockRecord.id, status: 'processing' }
    });
  } catch (cleanupErr) {
    logger.error('Failed to release idempotency slot', {
      lockId: lockRecord.id,
      error: cleanupErr.message
    });
  }
};

/**
 * Compensates (restores) MongoDB stock for previously reserved items.
 * Safe against duplicate execution in-process (marks each item compensated once)
 * and persists failed restorations in StockCompensation for durable recovery.
 *
 * @param {Array<{pid: string, q: number, compensated?: boolean}>} reservedItems
 * @param {Object} context
 * @param {string} context.reservationId
 * @param {string} context.userId
 * @param {string|null} [context.orderId]
 * @param {string} context.reason
 * @returns {Promise<{restoredCount: number, failedCount: number}>}
 */
const compensateReservedStock = async (
  reservedItems,
  { reservationId, userId, orderId = null, reason = 'order_failed' }
) => {
  let restoredCount = 0;
  let failedCount = 0;

  for (const item of reservedItems) {
    if (item.compensated) {
      continue;
    }
    // Guard against duplicate execution even if called again after partial failure
    item.compensated = true;

    try {
      const restored = await Product.findByIdAndUpdate(
        item.pid,
        { $inc: { stock: item.q } },
        { new: true }
      );

      if (!restored) {
        throw new Error(`Product ${item.pid} not found during stock compensation`);
      }

      restoredCount += 1;
    } catch (restoreErr) {
      failedCount += 1;
      logger.error('Failed to compensate MongoDB stock reservation', {
        reservationId,
        orderId,
        userId,
        productId: item.pid,
        quantity: item.q,
        reason,
        error: restoreErr.message
      });

      try {
        await StockCompensation.findOrCreate({
          where: {
            reservation_id: reservationId,
            product_id: item.pid
          },
          defaults: {
            order_id: orderId,
            user_id: userId,
            quantity: item.q,
            reason,
            status: 'pending',
            attempts: 1,
            last_error: restoreErr.message
          }
        });
      } catch (persistErr) {
        logger.error('CRITICAL: Failed to persist StockCompensation recovery record', {
          reservationId,
          orderId,
          userId,
          productId: item.pid,
          quantity: item.q,
          reason,
          restoreError: restoreErr.message,
          persistError: persistErr.message
        });
      }
    }
  }

  return { restoredCount, failedCount };
};

/**
 * Reconciles pending StockCompensation records in MySQL by restoring MongoDB stock
 * under row-level locks so each pending compensation can only be resolved once.
 *
 * @param {Object} [options]
 * @param {number} [options.limit=50]
 * @returns {Promise<{processed: number, resolved: number, failed: number}>}
 */
const reconcileStockCompensations = async ({ limit = 50 } = {}) => {
  const pendingRecords = await StockCompensation.findAll({
    where: { status: 'pending' },
    order: [['created_at', 'ASC']],
    limit
  });

  const summary = { processed: 0, resolved: 0, failed: 0 };

  for (const record of pendingRecords) {
    summary.processed += 1;
    let tx;

    try {
      tx = await sequelize.transaction();
      const locked = await StockCompensation.findOne({
        where: { id: record.id, status: 'pending' },
        transaction: tx,
        lock: tx.LOCK.UPDATE
      });

      if (!locked) {
        await tx.rollback();
        continue;
      }

      const restored = await Product.findByIdAndUpdate(
        locked.product_id,
        { $inc: { stock: locked.quantity } },
        { new: true }
      );

      if (!restored) {
        throw new Error(`Product ${locked.product_id} not found during reconciliation`);
      }

      await locked.update({
        status: 'resolved',
        resolved_at: new Date(),
        last_error: null
      }, { transaction: tx });

      if (locked.order_id) {
        const remainingPending = await StockCompensation.count({
          where: {
            order_id: locked.order_id,
            status: 'pending',
            id: { [Op.ne]: locked.id }
          },
          transaction: tx
        });

        if (remainingPending === 0) {
          await Order.update(
            { status: 'failed' },
            { where: { id: locked.order_id, status: 'stock_sync_failed' }, transaction: tx }
          );
        }
      }

      await tx.commit();
      summary.resolved += 1;
      logger.info('Stock compensation reconciled', {
        compensationId: locked.id,
        reservationId: locked.reservation_id,
        productId: locked.product_id,
        quantity: locked.quantity
      });
    } catch (err) {
      if (tx && !tx.finished) {
        try {
          await tx.rollback();
        } catch (_) {
          // Ignore secondary rollback failure
        }
      }

      try {
        await StockCompensation.update(
          {
            attempts: sequelize.literal('attempts + 1'),
            last_error: err.message
          },
          { where: { id: record.id, status: 'pending' } }
        );
      } catch (updateErr) {
        logger.error('Failed to update StockCompensation attempt count', {
          compensationId: record.id,
          error: updateErr.message
        });
      }

      summary.failed += 1;
      logger.error('Stock compensation reconciliation failed', {
        compensationId: record.id,
        reservationId: record.reservation_id,
        productId: record.product_id,
        error: err.message
      });
    }
  }

  return summary;
};

/**
 * Place a new order with ACID-safe MySQL transaction and cross-DB stock management.
 *
 * @param {string} userId - MySQL UUID of the authenticated user
 * @param {Array<{productId: string, quantity: number}>} items - Items to order
 * @param {string|null} idempotencyKey - Optional idempotency key from request header
 * @returns {Promise<{order: Object, created: boolean}>}
 */
const placeOrder = async (userId, items, idempotencyKey) => {
  // ── 1. User-scoped idempotency lock & payload check ─────────
  let lockRecord = null;
  let requestHash = null;

  if (idempotencyKey) {
    requestHash = computeOrderRequestHash(items);
    const slotResult = await acquireIdempotencySlot(userId, idempotencyKey, requestHash);
    if (slotResult.existingOrder) {
      return { order: slotResult.existingOrder, created: false };
    }
    lockRecord = slotResult.lockRecord;
  }

  const reservationId = crypto.randomUUID();
  const reservedItems = []; // [{ pid, q, compensated }]

  try {
    // ── 2. Fetch products from MongoDB (only fields needed for order validation/pricing) ─
    const uniqueProductIds = [...new Set(items.map(i => i.productId))];
    const products = await Product.find({ _id: { $in: uniqueProductIds } })
      .select('_id name price stock')
      .lean();

    const productMap = new Map();
    for (const p of products) {
      productMap.set(p._id.toString(), p);
    }

    // Validate all products exist and quantities are positive integers
    const quantityByProduct = {};
    for (const item of items) {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new AppError('Quantity must be a positive integer', 400, 'VALIDATION_ERROR');
      }
      if (!productMap.has(item.productId)) {
        throw new AppError(`Product not found: ${item.productId}`, 404, 'PRODUCT_NOT_FOUND');
      }
      // ── 3. Aggregate quantity per product for stock check ────
      quantityByProduct[item.productId] = (quantityByProduct[item.productId] || 0) + item.quantity;
    }

    // ── 4. Pre-flight stock check (non-atomic, fast-fail for obvious shortages) ──
    for (const [productId, totalQty] of Object.entries(quantityByProduct)) {
      const product = productMap.get(productId);
      if (product.stock < totalQty) {
        throw new AppError(
          `Insufficient stock for "${product.name}". Available: ${product.stock}, Requested: ${totalQty}`,
          400,
          'INSUFFICIENT_STOCK'
        );
      }
    }

    // ── 5. Calculate total & prepare order items ──────────────
    let totalAmount = 0;
    const orderItemsData = [];

    for (const item of items) {
      const product = productMap.get(item.productId);
      totalAmount += product.price * item.quantity;
      orderItemsData.push({
        product_id: item.productId,
        quantity: item.quantity,
        price_at_purchase: product.price
      });
    }

    totalAmount = Math.round(totalAmount * 100) / 100;

    // ── 6. ATOMIC stock reservation in MongoDB ────────────────
    // Standalone MongoDB does not support multi-document transactions, so we reserve
    // each product with a conditional atomic $gte/$inc update and compensate every
    // prior reservation if any later reservation fails or throws.
    try {
      for (const [productId, qty] of Object.entries(quantityByProduct)) {
        const product = productMap.get(productId);
        const updated = await Product.findOneAndUpdate(
          { _id: productId, stock: { $gte: qty } },
          { $inc: { stock: -qty } },
          { new: true }
        );

        if (!updated) {
          await compensateReservedStock(reservedItems, {
            reservationId,
            userId,
            orderId: null,
            reason: 'insufficient_stock_during_reservation'
          });
          throw new AppError(
            `Insufficient stock for "${product.name}". Requested: ${qty}`,
            400,
            'INSUFFICIENT_STOCK'
          );
        }

        reservedItems.push({ pid: productId, q: qty, compensated: false });
      }
    } catch (err) {
      await compensateReservedStock(reservedItems, {
        reservationId,
        userId,
        orderId: null,
        reason: 'reservation_error'
      });
      if (err.statusCode) throw err;
      throw new AppError(`Stock reservation failed: ${err.message}`, 500, 'STOCK_ERROR');
    }

    // ── 7. MySQL transaction: order + items + payment + idempotency ──
    let transaction = null;
    let orderCommitted = false;

    try {
      transaction = await sequelize.transaction();

      const order = await Order.create({
        user_id: userId,
        total_amount: totalAmount,
        status: 'pending',
        idempotency_key: idempotencyKey || null,
        request_hash: requestHash
      }, { transaction });

      const createdItems = await OrderItem.bulkCreate(
        orderItemsData.map(item => ({ ...item, order_id: order.id })),
        { transaction }
      );

      const createdPayment = await Payment.create({
        order_id: order.id,
        status: 'pending'
      }, { transaction });

      if (lockRecord) {
        const [idempotencyUpdated] = await OrderIdempotency.update(
          { status: 'completed', order_id: order.id },
          { where: { id: lockRecord.id, status: 'processing' }, transaction }
        );
        if (idempotencyUpdated !== 1) {
          throw new AppError('Idempotency lock lost while placing order', 409, 'IDEMPOTENCY_CONFLICT');
        }
      }

      await transaction.commit();
      orderCommitted = true;

      logger.info(`Order ${order.id} placed by user ${userId}, total: ${totalAmount}`);

      // ── 8. Assemble committed order without an extra post-commit SELECT ──
      order.setDataValue('items', createdItems);
      order.items = createdItems;
      order.setDataValue('payment', createdPayment);
      order.payment = createdPayment;

      return { order, created: true };
    } catch (err) {
      if (!orderCommitted) {
        if (transaction && !transaction.finished) {
          try {
            await transaction.rollback();
          } catch (rollbackErr) {
            logger.error('MySQL transaction rollback failed', {
              reservationId,
              userId,
              error: rollbackErr.message
            });
          }
        }

        logger.warn(`MySQL transaction failed for user ${userId}, restoring MongoDB stock reservations`, {
          reservationId,
          error: err.message
        });

        await compensateReservedStock(reservedItems, {
          reservationId,
          userId,
          orderId: null,
          reason: transaction ? 'mysql_order_failed' : 'mysql_transaction_start_failed'
        });
      }

      throw err;
    }
  } catch (err) {
    await releaseIdempotencySlot(lockRecord);
    throw err;
  }
};

/**
 * Confirm payment using the development/demo mock payment simulator.
 * Disabled in production (and whenever ALLOW_MOCK_PAYMENTS is not enabled) so
 * client-supplied `{ status: "success" }` is never trusted as real payment proof.
 *
 * Validates state transitions inside a MySQL transaction with row-level locking
 * (`FOR UPDATE`) and conditional atomic updates, and releases reserved inventory
 * once when a payment fails.
 *
 * @param {string} orderId - UUID
 * @param {string} userId - Authenticated user's UUID
 * @param {string} userRole - 'customer' or 'admin'
 * @param {string} requestedOutcome - 'success' or 'failed' (mock simulation outcome only)
 * @returns {Promise<Object>} Updated order
 */
const confirmPayment = async (orderId, userId, userRole, requestedOutcome) => {
  if (!isMockPaymentEnabled()) {
    throw new AppError(
      'Client-provided payment confirmation is disabled; a verified payment provider is required',
      403,
      'PAYMENT_VERIFICATION_REQUIRED'
    );
  }

  if (!['success', 'failed'].includes(requestedOutcome)) {
    throw new AppError('Status must be "success" or "failed"', 400, 'VALIDATION_ERROR');
  }

  const transaction = await sequelize.transaction();
  let committedOrder = null;
  let committedPayment = null;
  let committedOrderId = null;
  let ownerUserId = null;
  let finalOrderStatus = null;
  let itemsToRelease = [];

  try {
    let order;
    try {
      order = await Order.findByPk(orderId, {
        transaction,
        lock: transaction.LOCK.UPDATE
      });
    } catch (_dbErr) {
      throw new AppError('Order not found', 404, 'NOT_FOUND');
    }

    if (!order) {
      throw new AppError('Order not found', 404, 'NOT_FOUND');
    }

    // Ownership check — order owner or admin
    if (order.user_id !== userId && userRole !== 'admin') {
      throw new AppError('You can only manage your own orders', 403, 'FORBIDDEN');
    }

    const payment = await Payment.findOne({
      where: { order_id: order.id },
      transaction,
      lock: transaction.LOCK.UPDATE
    });

    if (!payment) {
      throw new AppError('Payment record not found', 404, 'NOT_FOUND');
    }

    if (payment.status !== 'pending') {
      throw new AppError('Payment has already been processed', 400, 'PAYMENT_ALREADY_PROCESSED');
    }

    const allowedForOrder = PAYMENT_TRANSITIONS[order.status];
    if (!allowedForOrder || !allowedForOrder[requestedOutcome]) {
      throw new AppError(
        `Cannot process payment for order in status "${order.status}"`,
        400,
        'INVALID_ORDER_STATE'
      );
    }

    const mockResult = simulateMockPayment(requestedOutcome);
    const transition = allowedForOrder[mockResult.outcome];

    const [paymentUpdated] = await Payment.update(
      { status: transition.paymentStatus, provider: mockResult.provider },
      { where: { id: payment.id, status: 'pending' }, transaction }
    );

    const [orderUpdated] = await Order.update(
      { status: transition.orderStatus },
      { where: { id: order.id, status: 'pending' }, transaction }
    );

    if (paymentUpdated !== 1 || orderUpdated !== 1) {
      throw new AppError('Payment has already been processed', 400, 'PAYMENT_ALREADY_PROCESSED');
    }

    if (transition.orderStatus === 'failed') {
      itemsToRelease = await OrderItem.findAll({
        where: { order_id: order.id },
        transaction
      });
    }

    order.setDataValue('status', transition.orderStatus);
    payment.setDataValue('status', transition.paymentStatus);
    payment.setDataValue('provider', mockResult.provider);

    committedOrder = order;
    committedPayment = payment;
    committedOrderId = order.id;
    ownerUserId = order.user_id;
    finalOrderStatus = transition.orderStatus;

    await transaction.commit();

    logger.info(`Mock payment ${transition.paymentStatus} for order ${order.id} by user ${userId}`);
  } catch (err) {
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        logger.error('Payment transaction rollback failed', { orderId, error: rollbackErr.message });
      }
    }
    throw err;
  }

  // Release reserved inventory only after MySQL has committed the failed transition,
  // preventing concurrent payment calls from releasing stock more than once.
  if (finalOrderStatus === 'failed' && itemsToRelease.length > 0) {
    const qtyByProduct = {};
    for (const item of itemsToRelease) {
      qtyByProduct[item.product_id] = (qtyByProduct[item.product_id] || 0) + item.quantity;
    }

    const releaseBatch = Object.entries(qtyByProduct).map(([pid, q]) => ({
      pid,
      q,
      compensated: false
    }));

    const { failedCount } = await compensateReservedStock(releaseBatch, {
      reservationId: committedOrderId,
      userId: ownerUserId,
      orderId: committedOrderId,
      reason: 'payment_failed_release'
    });

    if (failedCount > 0) {
      await Order.update(
        { status: 'stock_sync_failed' },
        { where: { id: committedOrderId, status: 'failed' } }
      );
      committedOrder.setDataValue('status', 'stock_sync_failed');
      logger.error('Failed payment stock release incomplete; order marked stock_sync_failed', {
        orderId: committedOrderId,
        failedCount
      });
    }
  }

  const orderItems = finalOrderStatus === 'failed'
    ? itemsToRelease
    : await OrderItem.findAll({ where: { order_id: committedOrderId } });

  committedOrder.setDataValue('items', orderItems);
  committedOrder.items = orderItems;
  committedOrder.setDataValue('payment', committedPayment);
  committedOrder.payment = committedPayment;

  return committedOrder;
};

/**
 * Shared paginated order listing helper.
 * Counts orders without unnecessary joins, skips item/order queries on empty pages,
 * and loads order_items via a single batched `separate: true` query to avoid
 * JOIN row multiplication and subqueries.
 *
 * @param {Object} params
 * @param {Object} [params.where]
 * @param {number} [params.page=1]
 * @param {number} [params.limit=10]
 * @returns {Promise<{orders: Array, pagination: Object}>}
 */
const listPaginatedOrders = async ({ where = {}, page = 1, limit = 10 }) => {
  const offset = (page - 1) * limit;
  const total = await Order.count({ where });
  const totalPages = Math.ceil(total / limit);

  if (total === 0 || offset >= total) {
    return {
      orders: [],
      pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages }
    };
  }

  const orders = await Order.findAll({
    where,
    include: [
      { model: OrderItem, as: 'items', separate: true },
      { model: Payment, as: 'payment' }
    ],
    order: [['created_at', 'DESC']],
    offset,
    limit
  });

  return {
    orders,
    pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages }
  };
};

/**
 * Get order history for a logged-in user (paginated, includes items).
 *
 * @param {string} userId - MySQL UUID
 * @param {Object} query - { page, limit }
 * @returns {Promise<{orders: Array, pagination: Object}>}
 */
const getUserOrders = async (userId, { page = 1, limit = 10 }) => {
  return listPaginatedOrders({
    where: { user_id: userId },
    page,
    limit
  });
};

/**
 * Get a single order by ID (ownership check: user can see own, admin can see all).
 *
 * @param {string} orderId - UUID
 * @param {string} userId - Authenticated user's UUID
 * @param {string} userRole - 'customer' or 'admin'
 * @returns {Promise<Object>} Order with items and payment
 */
const getById = async (orderId, userId, userRole) => {
  let order;
  try {
    order = await Order.findByPk(orderId, {
      include: [
        { model: OrderItem, as: 'items' },
        { model: Payment, as: 'payment' }
      ]
    });
  } catch (_dbErr) {
    // Invalid UUID format or other DB error → treat as not found
    throw new AppError('Order not found', 404, 'NOT_FOUND');
  }

  if (!order) {
    throw new AppError('Order not found', 404, 'NOT_FOUND');
  }

  if (order.user_id !== userId && userRole !== 'admin') {
    throw new AppError('You can only view your own orders', 403, 'FORBIDDEN');
  }

  return order;
};

/**
 * Admin: list all orders with optional status filter (paginated).
 *
 * @param {Object} query - { page, limit, status? }
 * @returns {Promise<{orders: Array, pagination: Object}>}
 */
const adminListAll = async ({ page = 1, limit = 10, status }) => {
  const where = {};
  if (status) where.status = status;

  return listPaginatedOrders({ where, page, limit });
};

module.exports = {
  placeOrder,
  confirmPayment,
  getUserOrders,
  getById,
  adminListAll,
  compensateReservedStock,
  reconcileStockCompensations
};
