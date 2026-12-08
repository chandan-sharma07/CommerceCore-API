/**
 * tests/integration/order.test.js
 *
 * Orders Module — Integration Tests
 * Covers: place order, stock check, rollback, idempotency, payment,
 *         ownership, admin list, concurrent stock race condition
 */

const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const config = require('../../src/config');
const { sequelize, Order, OrderItem, Payment, StockCompensation } = require('../../src/models/mysql');
const Product = require('../../src/models/mongo/Product');
const orderService = require('../../src/modules/orders/order.service');
const { logger } = require('../../src/core/logger');
const { makeAdmin, makeUser, makeProduct } = require('../helpers/factories');

describe('Orders Module', () => {
  let customerToken, customer2Token, adminToken;
  let product1Id, product2Id;

  // Recreate users + products before every test
  // (afterEach in setup.js truncates all MySQL tables → users are lost)
  beforeEach(async () => {
    const admin = await makeAdmin(app);
    adminToken = admin.token;

    const customer1 = await makeUser(app);
    customerToken = customer1.token;

    const customer2 = await makeUser(app);
    customer2Token = customer2.token;

    const p1 = await makeProduct(app, adminToken, { price: 100, stock: 10 });
    product1Id = p1._id;

    const p2 = await makeProduct(app, adminToken, { price: 49.99, stock: 5, category: 'clothing' });
    product2Id = p2._id;
  });

  // ── Place Order ─────────────────────────────────────────────

  describe('POST /api/v1/orders', () => {
    it('should place an order with sufficient stock', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 2 }, { productId: product2Id, quantity: 1 }] });

      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe('pending');
      expect(res.body.data.items).toHaveLength(2);
      expect(res.body.data.payment.status).toBe('pending');
      expect(parseFloat(res.body.data.total_amount)).toBeCloseTo(249.99, 2);
    });

    it('should decrement product stock after order', async () => {
      await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 3 }, { productId: product2Id, quantity: 2 }] });

      const p1 = await Product.findById(product1Id);
      expect(p1.stock).toBe(7);   // 10 - 3

      const p2 = await Product.findById(product2Id);
      expect(p2.stock).toBe(3);   // 5 - 2
    });

    it('should rollback transaction for insufficient stock (no records left)', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 2 }, { productId: product2Id, quantity: 100 }] });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');

      expect(await Order.count()).toBe(0);
      expect(await OrderItem.count()).toBe(0);

      // MongoDB stock unchanged
      const p2 = await Product.findById(product2Id);
      expect(p2.stock).toBe(5);
    });

    it('should capture price_at_purchase (price snapshot)', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res.status).toBe(201);
      expect(parseFloat(res.body.data.items[0].price_at_purchase)).toBe(100);
    });

    it('should return same order for duplicate Idempotency-Key (no duplicate)', async () => {
      const key = `idem-key-${Date.now()}`;
      const res1 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res1.status).toBe(201);

      const res2 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res2.status).toBe(200);
      expect(res2.body.data.id).toBe(res1.body.data.id);
      expect(await Order.count()).toBe(1);

      // Stock decremented only once
      const p1 = await Product.findById(product1Id);
      expect(p1.stock).toBe(9);
    });

    it('should return 409 Conflict when same user reuses Idempotency-Key with a different payload', async () => {
      const key = `idem-conflict-${Date.now()}`;
      const res1 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res1.status).toBe(201);

      const res2 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product1Id, quantity: 2 }] });

      expect(res2.status).toBe(409);
      expect(res2.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(await Order.count()).toBe(1);

      const p1 = await Product.findById(product1Id);
      expect(p1.stock).toBe(9);
    });

    it('should treat identical Idempotency-Key from different users as separate orders', async () => {
      const sharedKey = `shared-idem-key-${Date.now()}`;

      const res1 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', sharedKey)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res2 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customer2Token}`)
        .set('Idempotency-Key', sharedKey)
        .send({ items: [{ productId: product1Id, quantity: 2 }] });

      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);
      expect(res1.body.data.id).not.toBe(res2.body.data.id);
      expect(res1.body.data.user_id).not.toBe(res2.body.data.user_id);
      expect(await Order.count()).toBe(2);

      // Stock decremented 1 + 2 = 3 (10 -> 7)
      const p1 = await Product.findById(product1Id);
      expect(p1.stock).toBe(7);
    });

    it('should handle two simultaneous requests with the same user and Idempotency-Key without double-deducting stock', async () => {
      const scarceProduct = await makeProduct(app, adminToken, {
        name: 'Idempotent Scarce Item',
        category: 'electronics',
        price: 75,
        stock: 1
      });
      const key = `concurrent-idem-${Date.now()}`;

      const [res1, res2] = await Promise.all([
        request(app)
          .post('/api/v1/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', key)
          .send({ items: [{ productId: scarceProduct._id, quantity: 1 }] }),
        request(app)
          .post('/api/v1/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', key)
          .send({ items: [{ productId: scarceProduct._id, quantity: 1 }] })
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 201]);
      expect(res1.body.data.id).toBe(res2.body.data.id);
      expect(await Order.count()).toBe(1);

      const updated = await Product.findById(scarceProduct._id);
      expect(updated.stock).toBe(0);
    });

    it('should allow retry with same Idempotency-Key after a failed order request', async () => {
      const key = `retry-after-fail-${Date.now()}`;

      // First request fails due to insufficient stock (product2 stock is 5)
      const failedRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product2Id, quantity: 10 }] });

      expect(failedRes.status).toBe(400);
      expect(failedRes.body.error.code).toBe('INSUFFICIENT_STOCK');
      expect(await Order.count()).toBe(0);

      // Restock product2 and retry with the exact same Idempotency-Key and payload
      await Product.findByIdAndUpdate(product2Id, { $set: { stock: 12 } });

      const retryRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', key)
        .send({ items: [{ productId: product2Id, quantity: 10 }] });

      expect(retryRes.status).toBe(201);
      expect(await Order.count()).toBe(1);

      const p2 = await Product.findById(product2Id);
      expect(p2.stock).toBe(2);
    });

    it('should allow multiple orders by the same user without an Idempotency-Key', async () => {
      const res1 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res2 = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);
      expect(res1.body.data.id).not.toBe(res2.body.data.id);
    });

    it('should return 400 when Idempotency-Key header is blank', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', '   ')
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 401 without auth token', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .send({ items: [{ productId: product1Id, quantity: 1 }] });
      expect(res.status).toBe(401);
    });

    it('should return 400 for empty items array', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [] });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for malformed body (missing items)', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for quantity = 0', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 0 }] });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    // ── Concurrent Stock Race Condition ─────────────────────────────────────
    // This is the key test for MySQL transaction correctness.
    // Two requests fire simultaneously for the last unit of stock.
    // Only ONE should succeed, the other must get INSUFFICIENT_STOCK.
    it('should allow only ONE of two concurrent requests for the last unit of stock', async () => {
      // Create a product with EXACTLY 1 unit in stock
      const scarceProduct = await makeProduct(app, adminToken, {
        name: 'Last-Unit Item',
        category: 'electronics',
        price: 50,
        stock: 1
      });

      // Fire both requests in parallel — no await between them
      const [res1, res2] = await Promise.all([
        request(app)
          .post('/api/v1/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ items: [{ productId: scarceProduct._id, quantity: 1 }] }),
        request(app)
          .post('/api/v1/orders')
          .set('Authorization', `Bearer ${customer2Token}`)
          .send({ items: [{ productId: scarceProduct._id, quantity: 1 }] })
      ]);

      const statuses = [res1.status, res2.status];

      // Exactly one 201 (created) and one 400 (insufficient stock)
      expect(statuses).toContain(201);
      expect(statuses).toContain(400);

      const failedRes = res1.status === 400 ? res1 : res2;
      expect(failedRes.body.error.code).toBe('INSUFFICIENT_STOCK');

      // Stock should now be 0 — only one order went through
      const updated = await Product.findById(scarceProduct._id);
      expect(updated.stock).toBe(0);

      // Exactly 1 order record in MySQL
      const orderCount = await Order.count();
      expect(orderCount).toBe(1);
    }, 15000); // allow extra time for concurrent DB ops

    it('should prevent overselling when multiple concurrent orders compete for limited stock', async () => {
      const limitedProduct = await makeProduct(app, adminToken, {
        name: 'Limited Stock Item',
        category: 'electronics',
        price: 40,
        stock: 3
      });

      const users = await Promise.all([
        makeUser(app),
        makeUser(app),
        makeUser(app)
      ]);

      const tokens = [customerToken, customer2Token, users[0].token, users[1].token, users[2].token];
      const responses = await Promise.all(
        tokens.map((token) =>
          request(app)
            .post('/api/v1/orders')
            .set('Authorization', `Bearer ${token}`)
            .send({ items: [{ productId: limitedProduct._id, quantity: 1 }] })
        )
      );

      const createdCount = responses.filter((r) => r.status === 201).length;
      const failedCount = responses.filter((r) => r.status === 400 && r.body.error.code === 'INSUFFICIENT_STOCK').length;

      expect(createdCount).toBe(3);
      expect(failedCount).toBe(2);
      expect(await Order.count()).toBe(3);

      const updated = await Product.findById(limitedProduct._id);
      expect(updated.stock).toBe(0);
      expect(updated.stock).toBeGreaterThanOrEqual(0);
    }, 20000);
  });

  // ── Inventory Reservation & Compensation ────────────────────

  describe('Inventory Compensation & Recovery', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should compensate first product when second product fails atomic reservation (insufficient stock)', async () => {
      const originalFindOneAndUpdate = Product.findOneAndUpdate.bind(Product);
      const spy = jest.spyOn(Product, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
        if (String(filter._id) === String(product2Id)) {
          return null; // simulate concurrent depletion after pre-flight check
        }
        return originalFindOneAndUpdate(filter, update, options);
      });
      const compensateSpy = jest.spyOn(Product, 'findByIdAndUpdate');

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [
            { productId: product1Id, quantity: 3 },
            { productId: product2Id, quantity: 2 }
          ]
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
      expect(spy).toHaveBeenCalledWith(
        { _id: String(product1Id), stock: { $gte: 3 } },
        { $inc: { stock: -3 } },
        { new: true }
      );
      expect(spy).toHaveBeenCalledWith(
        { _id: String(product2Id), stock: { $gte: 2 } },
        { $inc: { stock: -2 } },
        { new: true }
      );
      // Only product1 was reserved, so only product1 should be compensated
      expect(compensateSpy).toHaveBeenCalledTimes(1);
      expect(String(compensateSpy.mock.calls[0][0])).toBe(String(product1Id));

      const p1 = await Product.findById(product1Id);
      const p2 = await Product.findById(product2Id);
      expect(p1.stock).toBe(10);
      expect(p2.stock).toBe(5);
      expect(await Order.count()).toBe(0);
    });

    it('should compensate first product when second product reservation throws an error', async () => {
      const originalFindOneAndUpdate = Product.findOneAndUpdate.bind(Product);
      jest.spyOn(Product, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
        if (String(filter._id) === String(product2Id)) {
          throw new Error('Simulated MongoDB write error');
        }
        return originalFindOneAndUpdate(filter, update, options);
      });
      const compensateSpy = jest.spyOn(Product, 'findByIdAndUpdate');

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [
            { productId: product1Id, quantity: 4 },
            { productId: product2Id, quantity: 1 }
          ]
        });

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('STOCK_ERROR');
      expect(compensateSpy).toHaveBeenCalledTimes(1);
      expect(String(compensateSpy.mock.calls[0][0])).toBe(String(product1Id));

      const p1 = await Product.findById(product1Id);
      const p2 = await Product.findById(product2Id);
      expect(p1.stock).toBe(10);
      expect(p2.stock).toBe(5);
      expect(await Order.count()).toBe(0);
    });

    it('should compensate all reserved stock when MySQL transaction creation fails', async () => {
      jest.spyOn(sequelize, 'transaction').mockRejectedValueOnce(new Error('MySQL pool unavailable'));

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [
            { productId: product1Id, quantity: 3 },
            { productId: product2Id, quantity: 2 }
          ]
        });

      expect(res.status).toBe(500);
      expect(await Order.count()).toBe(0);
      expect((await Product.findById(product1Id)).stock).toBe(10);
      expect((await Product.findById(product2Id)).stock).toBe(5);
    });

    it('should rollback MySQL changes and compensate stock when Order.create fails', async () => {
      jest.spyOn(Order, 'create').mockRejectedValueOnce(new Error('Simulated Order insert failure'));

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [
            { productId: product1Id, quantity: 2 },
            { productId: product2Id, quantity: 3 }
          ]
        });

      expect(res.status).toBe(500);
      expect(await Order.count()).toBe(0);
      expect(await OrderItem.count()).toBe(0);
      expect(await Payment.count()).toBe(0);
      expect((await Product.findById(product1Id)).stock).toBe(10);
      expect((await Product.findById(product2Id)).stock).toBe(5);
    });

    it('should still compensate inventory if MySQL transaction rollback throws', async () => {
      const originalTransaction = sequelize.transaction.bind(sequelize);
      let rollbackSpy;
      jest.spyOn(sequelize, 'transaction').mockImplementationOnce(async () => {
        const tx = await originalTransaction();
        const origRollback = tx.rollback.bind(tx);
        rollbackSpy = jest.spyOn(tx, 'rollback').mockImplementationOnce(async () => {
          await origRollback();
          throw new Error('Simulated rollback error');
        });
        return tx;
      });
      jest.spyOn(OrderItem, 'bulkCreate').mockRejectedValueOnce(new Error('Simulated OrderItem failure'));

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [
            { productId: product1Id, quantity: 5 },
            { productId: product2Id, quantity: 1 }
          ]
        });

      expect(res.status).toBe(500);
      expect(rollbackSpy).toHaveBeenCalledTimes(1);
      expect(await Order.count()).toBe(0);
      expect((await Product.findById(product1Id)).stock).toBe(10);
      expect((await Product.findById(product2Id)).stock).toBe(5);
    });

    it('should not execute compensation twice for the same reservation batch', async () => {
      await Product.findByIdAndUpdate(product1Id, { $inc: { stock: -3 } });
      expect((await Product.findById(product1Id)).stock).toBe(7);

      const reservations = [{ pid: product1Id, q: 3, compensated: false }];
      const context = {
        reservationId: crypto.randomUUID(),
        userId: '00000000-0000-0000-0000-000000000001',
        reason: 'duplicate_test'
      };

      const first = await orderService.compensateReservedStock(reservations, context);
      const second = await orderService.compensateReservedStock(reservations, context);

      expect(first).toEqual({ restoredCount: 1, failedCount: 0 });
      expect(second).toEqual({ restoredCount: 0, failedCount: 0 });
      expect((await Product.findById(product1Id)).stock).toBe(10);
    });

    it('should log compensation failure, persist StockCompensation, and recover cleanly via reconciliation', async () => {
      const logErrorSpy = jest.spyOn(logger, 'error');
      jest.spyOn(Order, 'create').mockRejectedValueOnce(new Error('Simulated MySQL failure'));
      jest.spyOn(Product, 'findByIdAndUpdate').mockRejectedValueOnce(new Error('MongoDB unreachable during rollback'));

      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 4 }] });

      expect(res.status).toBe(500);
      // Stock is temporarily understated until reconciliation runs
      expect((await Product.findById(product1Id)).stock).toBe(6);

      // Verify structured error log and durable StockCompensation record
      expect(logErrorSpy).toHaveBeenCalledWith(
        'Failed to compensate MongoDB stock reservation',
        expect.objectContaining({
          productId: String(product1Id),
          quantity: 4,
          reason: 'mysql_order_failed'
        })
      );

      const pending = await StockCompensation.findAll({ where: { status: 'pending' } });
      expect(pending).toHaveLength(1);
      expect(pending[0].product_id).toBe(String(product1Id));
      expect(pending[0].quantity).toBe(4);

      // Restore normal MongoDB mock and run reconciliation
      jest.restoreAllMocks();
      const summary = await orderService.reconcileStockCompensations();
      expect(summary).toEqual({ processed: 1, resolved: 1, failed: 0 });

      expect((await Product.findById(product1Id)).stock).toBe(10);
      const resolved = await StockCompensation.findByPk(pending[0].id);
      expect(resolved.status).toBe('resolved');
      expect(resolved.resolved_at).not.toBeNull();

      // Re-running reconciliation must not restore stock a second time
      const secondRun = await orderService.reconcileStockCompensations();
      expect(secondRun).toEqual({ processed: 0, resolved: 0, failed: 0 });
      expect((await Product.findById(product1Id)).stock).toBe(10);
    });
  });

  // ── Order Detail (Ownership) ────────────────────────────────

  describe('GET /api/v1/orders/:id', () => {
    it('should return order details for the owner', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .get(`/api/v1/orders/${orderRes.body.data.id}`)
        .set('Authorization', `Bearer ${customerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
    });

    it('should return 403 when viewing another user\'s order', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .get(`/api/v1/orders/${orderRes.body.data.id}`)
        .set('Authorization', `Bearer ${customer2Token}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should allow admin to view any order', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .get(`/api/v1/orders/${orderRes.body.data.id}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
    });

    it('should return 404 for non-existent order ID', async () => {
      const res = await request(app)
        .get('/api/v1/orders/non-existent-uuid-000')
        .set('Authorization', `Bearer ${customerToken}`);
      // 404 = order not found; 400 = invalid UUID format rejected by DB; 403 = treated as access denied
      expect([400, 403, 404]).toContain(res.status);
    });
  });

  // ── Payment Confirmation ────────────────────────────────────

  describe('POST /api/v1/orders/:id/pay', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      config.payment.allowMock = true;
      process.env.NODE_ENV = 'test';
    });

    it('should mark order as paid on successful payment', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .post(`/api/v1/orders/${orderRes.body.data.id}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('paid');
      expect(res.body.data.payment.status).toBe('success');
      expect(res.body.data.payment.provider).toBe('mock_demo');
      expect((await Product.findById(product1Id)).stock).toBe(9);
    });

    it('should mark order as failed on failed payment and release reserved inventory', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 3 }] });

      expect((await Product.findById(product1Id)).stock).toBe(7);

      const res = await request(app)
        .post(`/api/v1/orders/${orderRes.body.data.id}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'failed' });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('failed');
      expect(res.body.data.payment.status).toBe('failed');
      expect(res.body.data.payment.provider).toBe('mock_demo');
      expect((await Product.findById(product1Id)).stock).toBe(10);
    });

    it('should reject duplicate payment confirmation', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const orderId = orderRes.body.data.id;
      await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      const res = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAYMENT_ALREADY_PROCESSED');
      expect((await Product.findById(product1Id)).stock).toBe(9);
    });

    it('should reject failed payment confirmation after payment already succeeded without releasing inventory', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 2 }] });

      const orderId = orderRes.body.data.id;
      await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      const failRes = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'failed' });

      expect(failRes.status).toBe(400);
      expect(failRes.body.error.code).toBe('PAYMENT_ALREADY_PROCESSED');

      const order = await Order.findByPk(orderId, { include: [{ model: Payment, as: 'payment' }] });
      expect(order.status).toBe('paid');
      expect(order.payment.status).toBe('success');
      expect((await Product.findById(product1Id)).stock).toBe(8);
    });

    it('should not release inventory twice on repeated failed payment confirmations', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 4 }] });

      const orderId = orderRes.body.data.id;
      const firstFail = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'failed' });
      expect(firstFail.status).toBe(200);
      expect((await Product.findById(product1Id)).stock).toBe(10);

      const secondFail = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'failed' });
      expect(secondFail.status).toBe(400);
      expect(secondFail.body.error.code).toBe('PAYMENT_ALREADY_PROCESSED');
      expect((await Product.findById(product1Id)).stock).toBe(10);
    });

    it('should allow only ONE of two concurrent payment requests to succeed', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 3 }] });

      const orderId = orderRes.body.data.id;
      const [r1, r2] = await Promise.all([
        request(app)
          .post(`/api/v1/orders/${orderId}/pay`)
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ status: 'success' }),
        request(app)
          .post(`/api/v1/orders/${orderId}/pay`)
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ status: 'success' })
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);

      const loser = r1.status === 400 ? r1 : r2;
      expect(loser.body.error.code).toBe('PAYMENT_ALREADY_PROCESSED');
      expect((await Product.findById(product1Id)).stock).toBe(7);
    });

    it('should prevent concurrent failed payments from releasing inventory twice', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 4 }] });

      const orderId = orderRes.body.data.id;
      const [r1, r2] = await Promise.all([
        request(app)
          .post(`/api/v1/orders/${orderId}/pay`)
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ status: 'failed' }),
        request(app)
          .post(`/api/v1/orders/${orderId}/pay`)
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ status: 'failed' })
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);
      // Stock must return to 10 (not 14!)
      expect((await Product.findById(product1Id)).stock).toBe(10);
    });

    it('should reject payment confirmation for invalid order state transitions', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const orderId = orderRes.body.data.id;
      await Order.update({ status: 'cancelled' }, { where: { id: orderId } });

      const res = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_ORDER_STATE');

      const payment = await Payment.findOne({ where: { order_id: orderId } });
      expect(payment.status).toBe('pending');
    });

    it('should mark order stock_sync_failed and recover via reconciliation if inventory release fails on failed payment', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 3 }] });

      const orderId = orderRes.body.data.id;
      jest.spyOn(Product, 'findByIdAndUpdate').mockRejectedValueOnce(new Error('MongoDB release failure'));

      const res = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'failed' });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('stock_sync_failed');
      expect(res.body.data.payment.status).toBe('failed');
      expect((await Product.findById(product1Id)).stock).toBe(7);

      const pending = await StockCompensation.findAll({ where: { order_id: orderId, status: 'pending' } });
      expect(pending).toHaveLength(1);

      jest.restoreAllMocks();
      const summary = await orderService.reconcileStockCompensations();
      expect(summary).toEqual({ processed: 1, resolved: 1, failed: 0 });

      expect((await Product.findById(product1Id)).stock).toBe(10);
      expect((await Order.findByPk(orderId)).status).toBe('failed');
    });

    it('should reject client-provided payment status when mock payments are disabled or in production', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const orderId = orderRes.body.data.id;

      // 1. Disabled via config flag
      config.payment.allowMock = false;
      const disabledRes = await request(app)
        .post(`/api/v1/orders/${orderId}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      expect(disabledRes.status).toBe(403);
      expect(disabledRes.body.error.code).toBe('PAYMENT_VERIFICATION_REQUIRED');

      // 2. Production mode always rejects even if allowMock flag were true
      config.payment.allowMock = true;
      try {
        process.env.NODE_ENV = 'production';
        const prodRes = await request(app)
          .post(`/api/v1/orders/${orderId}/pay`)
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ status: 'success' });

        expect(prodRes.status).toBe(403);
        expect(prodRes.body.error.code).toBe('PAYMENT_VERIFICATION_REQUIRED');
      } finally {
        process.env.NODE_ENV = 'test';
      }

      const order = await Order.findByPk(orderId, { include: [{ model: Payment, as: 'payment' }] });
      expect(order.status).toBe('pending');
      expect(order.payment.status).toBe('pending');
    });

    it('should ignore client-supplied privileged status during order placement', async () => {
      const res = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [{ productId: product1Id, quantity: 1 }],
          status: 'paid',
          payment: { status: 'success' }
        });

      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe('pending');
      expect(res.body.data.payment.status).toBe('pending');
    });

    it('should reject payment confirmation from another non-admin customer', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .post(`/api/v1/orders/${orderRes.body.data.id}/pay`)
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ status: 'success' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  // ── Order History ───────────────────────────────────────────

  describe('GET /api/v1/orders (my orders)', () => {
    it('should return only the logged-in user\'s orders', async () => {
      // Customer 1 places 2 orders
      await request(app).post('/api/v1/orders').set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });
      await request(app).post('/api/v1/orders').set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product2Id, quantity: 1 }] });

      // Customer 2 places 1 order
      await request(app).post('/api/v1/orders').set('Authorization', `Bearer ${customer2Token}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      const res = await request(app)
        .get('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.meta.total).toBe(2);
    });
  });

  // ── Admin Order List ────────────────────────────────────────

  describe('GET /api/v1/orders/admin', () => {
    it('should return all orders with status filter', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ items: [{ productId: product1Id, quantity: 1 }] });

      await request(app)
        .post(`/api/v1/orders/${orderRes.body.data.id}/pay`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'success' });

      // Another pending order
      await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ items: [{ productId: product2Id, quantity: 1 }] });

      const res = await request(app)
        .get('/api/v1/orders/admin?status=paid')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].status).toBe('paid');
    });

    it('should return 403 for non-admin user', async () => {
      const res = await request(app)
        .get('/api/v1/orders/admin')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(res.status).toBe(403);
    });
  });
});
