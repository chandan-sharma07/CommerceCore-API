/**
 * tests/integration/database.test.js
 *
 * Phase 2 — Database Engineering Integration Tests
 * Covers:
 *   1. Version-controlled Sequelize migrations & rollbacks (Umzug + SequelizeMeta)
 *   2. MySQL constraints (FK ON DELETE RESTRICT, CHECK, UNIQUE, NOT NULL)
 *   3. MySQL & MongoDB indexes + EXPLAIN query plan verification
 *   4. Transaction atomicity (auth register rollback) & optimized pagination queries
 *   5. Connection pooling & timeout configuration
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config');
const { connectMySQL, poolConfig, dialectOptions } = require('../../src/config/database');
const {
  sequelize,
  User,
  Order,
  OrderItem,
  Payment,
  RefreshToken,
  OrderIdempotency,
  StockCompensation
} = require('../../src/models/mysql');
const Product = require('../../src/models/mongo/Product');
const Review = require('../../src/models/mongo/Review');
const authService = require('../../src/modules/auth/auth.service');
const orderService = require('../../src/modules/orders/order.service');
const reviewService = require('../../src/modules/reviews/review.service');
const {
  migrateUp,
  migrateDown,
  migrateDownAll,
  getMigrationStatus
} = require('../../src/db/migrator');
const { makeAdmin, makeUser, makeProduct } = require('../helpers/factories');

const getExplainStageNames = (planNode) => {
  if (!planNode || typeof planNode !== 'object') return [];
  const stages = [];
  if (planNode.stage) stages.push(planNode.stage);
  if (planNode.inputStage) stages.push(...getExplainStageNames(planNode.inputStage));
  if (Array.isArray(planNode.inputStages)) {
    for (const child of planNode.inputStages) {
      stages.push(...getExplainStageNames(child));
    }
  }
  return stages;
};

describe('Phase 2 — Database Engineering', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ── 1. Migrations & Rollbacks ───────────────────────────────

  describe('Sequelize Migrations & Rollbacks', () => {
    it('should not call sequelize.sync() when connecting to MySQL', async () => {
      const syncSpy = jest.spyOn(sequelize, 'sync');
      await connectMySQL();
      expect(syncSpy).not.toHaveBeenCalled();
    });

    it('should report all migrations applied and be idempotent on repeated migrateUp()', async () => {
      const status = await getMigrationStatus(sequelize);
      expect(status.pending).toEqual([]);
      expect(status.executed).toEqual([
        '20260401000001-create-core-tables.js',
        '20260401000002-phase1-idempotency-and-token-rotation.js',
        '20260401000003-add-database-constraints.js',
        '20260401000004-add-query-indexes.js'
      ]);

      const secondRun = await migrateUp({ sequelizeInstance: sequelize });
      expect(secondRun).toEqual([]);
    });

    it('should roll back the latest migration cleanly and reapply it', async () => {
      try {
        const reverted = await migrateDown({ sequelizeInstance: sequelize });
        expect(reverted).toEqual(['20260401000004-add-query-indexes.js']);

        const statusAfterUndo = await getMigrationStatus(sequelize);
        expect(statusAfterUndo.pending).toEqual(['20260401000004-add-query-indexes.js']);

        const [orderIdxRows] = await sequelize.query('SHOW INDEX FROM orders');
        const idxNames = orderIdxRows.map((r) => r.Key_name);
        expect(idxNames).not.toContain('orders_user_id_created_at_idx');
        expect(idxNames).not.toContain('orders_status_created_at_idx');

        const reapplied = await migrateUp({ sequelizeInstance: sequelize });
        expect(reapplied).toEqual(['20260401000004-add-query-indexes.js']);

        const [restoredIdxRows] = await sequelize.query('SHOW INDEX FROM orders');
        expect(restoredIdxRows.map((r) => r.Key_name)).toContain('orders_user_id_created_at_idx');
      } finally {
        await migrateUp({ sequelizeInstance: sequelize });
      }
    });

    it('should perform full rollback (down to 0) and rebuild schema cleanly via migrateUp()', async () => {
      try {
        const reverted = await migrateDownAll({ sequelizeInstance: sequelize });
        expect(reverted).toEqual([
          '20260401000004-add-query-indexes.js',
          '20260401000003-add-database-constraints.js',
          '20260401000002-phase1-idempotency-and-token-rotation.js',
          '20260401000001-create-core-tables.js'
        ]);

        const [tablesAfterUndo] = await sequelize.query('SHOW TABLES');
        const tableNames = tablesAfterUndo.map((row) => Object.values(row)[0]);
        expect(tableNames).toEqual(['SequelizeMeta']);

        const applied = await migrateUp({ sequelizeInstance: sequelize });
        expect(applied).toHaveLength(4);

        const [tablesAfterUp] = await sequelize.query('SHOW TABLES');
        const restoredTables = tablesAfterUp.map((row) => Object.values(row)[0]);
        expect(restoredTables).toEqual(expect.arrayContaining([
          'users',
          'refresh_tokens',
          'orders',
          'order_items',
          'payments',
          'order_idempotency_keys',
          'stock_compensations',
          'SequelizeMeta'
        ]));
      } finally {
        await migrateUp({ sequelizeInstance: sequelize });
      }
    });

    it('should block full rollback in production mode without explicit force flag', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(migrateDownAll({ sequelizeInstance: sequelize }))
          .rejects.toThrow(/Refusing full migration rollback in production/i);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });
  });

  // ── 2. Database Constraints ─────────────────────────────────

  describe('MySQL Constraints (FK, CHECK, UNIQUE, NOT NULL)', () => {
    it('should enforce foreign key ON DELETE RESTRICT on orders.user_id', async () => {
      const user = await User.create({
        name: 'Order Owner',
        email: 'fk-owner@test.com',
        password_hash: 'hash123',
        role: 'customer'
      });

      await Order.create({
        user_id: user.id,
        status: 'pending',
        total_amount: 50.00
      });

      // Deleting a user who has existing orders must be rejected by MySQL FK RESTRICT
      await expect(User.destroy({ where: { id: user.id } }))
        .rejects.toThrow();

      // Inserting an order for a non-existent user must fail FK check
      await expect(Order.create({
        user_id: crypto.randomUUID(),
        status: 'pending',
        total_amount: 25.00
      })).rejects.toThrow();

      // Inserting an order_item for a non-existent order must fail FK check
      await expect(OrderItem.create({
        order_id: crypto.randomUUID(),
        product_id: '507f1f77bcf86cd799439011',
        quantity: 1,
        price_at_purchase: 10.00
      })).rejects.toThrow();
    });

    it('should enforce MySQL CHECK constraints even when bypassing ORM validation via raw SQL', async () => {
      const user = await User.create({
        name: 'Check Constraint User',
        email: 'check@test.com',
        password_hash: 'hash123',
        role: 'customer'
      });
      const order = await Order.create({
        user_id: user.id,
        status: 'pending',
        total_amount: 10.00
      });

      // Blank user name
      await expect(sequelize.query(
        `INSERT INTO users (id, name, email, password_hash, role, created_at, updated_at)
         VALUES (:id, '   ', 'blankname@test.com', 'hash', 'customer', NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID() } }
      )).rejects.toThrow();

      // Negative order total_amount
      await expect(sequelize.query(
        `INSERT INTO orders (id, user_id, status, total_amount, created_at, updated_at)
         VALUES (:id, :userId, 'pending', -1.00, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), userId: user.id } }
      )).rejects.toThrow();

      // Zero/negative order_item quantity
      await expect(sequelize.query(
        `INSERT INTO order_items (id, order_id, product_id, quantity, price_at_purchase, created_at, updated_at)
         VALUES (:id, :orderId, '507f1f77bcf86cd799439011', 0, 10.00, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), orderId: order.id } }
      )).rejects.toThrow();

      // Negative order_item price_at_purchase
      await expect(sequelize.query(
        `INSERT INTO order_items (id, order_id, product_id, quantity, price_at_purchase, created_at, updated_at)
         VALUES (:id, :orderId, '507f1f77bcf86cd799439011', 1, -5.00, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), orderId: order.id } }
      )).rejects.toThrow();

      // Zero stock_compensations quantity and attempts
      await expect(sequelize.query(
        `INSERT INTO stock_compensations (id, reservation_id, order_id, user_id, product_id, quantity, reason, status, attempts, created_at, updated_at)
         VALUES (:id, :resId, :orderId, :userId, '507f1f77bcf86cd799439011', 0, 'test', 'pending', 1, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), resId: crypto.randomUUID(), orderId: order.id, userId: user.id } }
      )).rejects.toThrow();

      await expect(sequelize.query(
        `INSERT INTO stock_compensations (id, reservation_id, order_id, user_id, product_id, quantity, reason, status, attempts, created_at, updated_at)
         VALUES (:id, :resId, :orderId, :userId, '507f1f77bcf86cd799439011', 2, 'test', 'pending', 0, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), resId: crypto.randomUUID(), orderId: order.id, userId: user.id } }
      )).rejects.toThrow();
    });

    it('should enforce UNIQUE and NOT NULL constraints at the database level', async () => {
      const user = await User.create({
        name: 'Unique User',
        email: 'unique-db@test.com',
        password_hash: 'hash123',
        role: 'customer'
      });

      await expect(User.create({
        name: 'Duplicate Email',
        email: 'unique-db@test.com',
        password_hash: 'hash123',
        role: 'customer'
      })).rejects.toThrow();

      const tokenHash = crypto.createHash('sha256').update('tok1').digest('hex');
      await RefreshToken.create({
        user_id: user.id,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + 60000)
      });
      await expect(RefreshToken.create({
        user_id: user.id,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + 60000)
      })).rejects.toThrow();

      const order = await Order.create({
        user_id: user.id,
        status: 'pending',
        total_amount: 30.00,
        idempotency_key: 'idem-unique-1',
        request_hash: 'a'.repeat(64)
      });

      await Payment.create({ order_id: order.id, status: 'pending' });
      await expect(Payment.create({ order_id: order.id, status: 'pending' })).rejects.toThrow();

      await expect(Order.create({
        user_id: user.id,
        status: 'pending',
        total_amount: 30.00,
        idempotency_key: 'idem-unique-1',
        request_hash: 'a'.repeat(64)
      })).rejects.toThrow();

      // NOT NULL enforcement via raw SQL
      await expect(sequelize.query(
        `INSERT INTO users (id, name, email, password_hash, role, created_at, updated_at)
         VALUES (:id, 'No Email', NULL, 'hash', 'customer', NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID() } }
      )).rejects.toThrow();

      await expect(sequelize.query(
        `INSERT INTO orders (id, user_id, status, total_amount, created_at, updated_at)
         VALUES (:id, :userId, 'pending', NULL, NOW(), NOW())`,
        { replacements: { id: crypto.randomUUID(), userId: user.id } }
      )).rejects.toThrow();
    });
  });

  // ── 3. Indexes & Query Plans ────────────────────────────────

  describe('Indexes & Query Plan Verification', () => {
    it('should have expected MySQL indexes without duplicate legacy indexes', async () => {
      const [userIdx] = await sequelize.query('SHOW INDEX FROM users');
      const emailIndexes = [...new Set(userIdx.filter((i) => i.Column_name === 'email').map((i) => i.Key_name))];
      expect(emailIndexes).toHaveLength(1);

      const [orderIdx] = await sequelize.query('SHOW INDEX FROM orders');
      const orderIndexNames = new Set(orderIdx.map((i) => i.Key_name));
      expect(orderIndexNames).toEqual(expect.objectContaining({}));
      expect([...orderIndexNames]).toEqual(expect.arrayContaining([
        'orders_user_id_idempotency_key_unique',
        'orders_user_id_created_at_idx',
        'orders_status_created_at_idx',
        'orders_created_at_idx'
      ]));

      const [itemIdx] = await sequelize.query('SHOW INDEX FROM order_items');
      const itemIndexNames = [...new Set(itemIdx.map((i) => i.Key_name))];
      expect(itemIndexNames).toContain('order_items_product_id_order_id_idx');

      const [compIdx] = await sequelize.query('SHOW INDEX FROM stock_compensations');
      const compIndexNames = [...new Set(compIdx.map((i) => i.Key_name))];
      expect(compIndexNames).toContain('stock_compensations_status_created_at_idx');
      expect(compIndexNames).toContain('stock_compensations_order_id_status_idx');
      expect(compIndexNames).not.toContain('stock_compensations_status_idx');
    });

    it('should use indexes in MySQL EXPLAIN for frequent order and purchase-check queries', async () => {
      const u1 = await User.create({
        name: 'Index User 1',
        email: 'idx1@test.com',
        password_hash: 'hash',
        role: 'customer'
      });
      const u2 = await User.create({
        name: 'Index User 2',
        email: 'idx2@test.com',
        password_hash: 'hash',
        role: 'customer'
      });

      const statuses = ['pending', 'paid', 'failed', 'delivered', 'cancelled'];
      for (let i = 0; i < 15; i += 1) {
        const owner = i % 2 === 0 ? u1 : u2;
        const order = await Order.create({
          user_id: owner.id,
          status: statuses[i % statuses.length],
          total_amount: 10 + i
        });
        await OrderItem.create({
          order_id: order.id,
          product_id: `507f1f77bcf86cd7994390${String(i).padStart(2, '0')}`,
          quantity: 1,
          price_at_purchase: 10 + i
        });
      }

      // 1. User order history sorted by created_at DESC
      const [userOrderExplain] = await sequelize.query(
        'EXPLAIN SELECT id, status, total_amount, created_at FROM orders WHERE user_id = :userId ORDER BY created_at DESC LIMIT 10',
        { replacements: { userId: u1.id } }
      );
      expect(userOrderExplain[0].key).toBe('orders_user_id_created_at_idx');

      // 2. Admin orders filtered by status and sorted by created_at DESC
      const [adminStatusExplain] = await sequelize.query(
        "EXPLAIN SELECT id, status, total_amount, created_at FROM orders WHERE status = 'paid' ORDER BY created_at DESC LIMIT 10"
      );
      expect(adminStatusExplain[0].possible_keys).toContain('orders_status_created_at_idx');
      expect(adminStatusExplain[0].key).toBe('orders_status_created_at_idx');

      // 3. Purchase verification join (hasPurchased)
      const [purchaseExplain] = await sequelize.query(
        `EXPLAIN SELECT o.id
         FROM orders o
         INNER JOIN order_items oi ON oi.order_id = o.id
         WHERE o.user_id = :userId
           AND o.status IN ('paid', 'confirmed', 'shipped', 'delivered')
           AND oi.product_id = '507f1f77bcf86cd799439000'
         LIMIT 1`,
        { replacements: { userId: u1.id } }
      );
      expect(purchaseExplain.every((row) => Boolean(row.key))).toBe(true);
    });

    it('should have expected MongoDB indexes and use IXSCAN for product and review queries', async () => {
      const productIndexes = await Product.collection.indexes();
      const productKeyShapes = productIndexes.map((idx) => JSON.stringify(idx.key));
      expect(productKeyShapes).toEqual(expect.arrayContaining([
        JSON.stringify({ category: 1, price: 1 }),
        JSON.stringify({ category: 1, createdAt: -1 }),
        JSON.stringify({ createdAt: -1 }),
        JSON.stringify({ price: 1 })
      ]));

      const reviewIndexes = await Review.collection.indexes();
      const reviewKeyShapes = reviewIndexes.map((idx) => JSON.stringify(idx.key));
      expect(reviewKeyShapes).toEqual(expect.arrayContaining([
        JSON.stringify({ product_id: 1, user_id: 1 }),
        JSON.stringify({ product_id: 1, createdAt: -1 })
      ]));

      const admin = await makeAdmin(app);
      const p1 = await makeProduct(app, admin.token, { category: 'electronics', price: 120, stock: 5 });
      await makeProduct(app, admin.token, { category: 'books', price: 25, stock: 5 });

      const productExplain = await Product.find({ category: 'electronics' })
        .sort({ createdAt: -1 })
        .limit(10)
        .explain('executionStats');
      const productStages = getExplainStageNames(productExplain.queryPlanner.winningPlan);
      expect(productStages).toContain('IXSCAN');
      expect(productStages).not.toContain('COLLSCAN');

      const reviewExplain = await Review.find({ product_id: new mongoose.Types.ObjectId(p1._id) })
        .sort({ createdAt: -1 })
        .limit(10)
        .explain('executionStats');
      const reviewStages = getExplainStageNames(reviewExplain.queryPlanner.winningPlan);
      expect(reviewStages).toContain('IXSCAN');
      expect(reviewStages).not.toContain('COLLSCAN');
    });
  });

  // ── 4. Transactions & Query Optimizations ───────────────────

  describe('Transactions & Query Optimization Behavior', () => {
    it('should roll back user creation if RefreshToken.create fails during register()', async () => {
      jest.spyOn(RefreshToken, 'create').mockRejectedValueOnce(new Error('Simulated token insert failure'));

      await expect(authService.register({
        name: 'Atomic User',
        email: 'atomic-rollback@test.com',
        password: 'Password123!'
      })).rejects.toThrow('Simulated token insert failure');

      const orphan = await User.findOne({ where: { email: 'atomic-rollback@test.com' } });
      expect(orphan).toBeNull();
      expect(await RefreshToken.count()).toBe(0);
    });

    it('should paginate user and admin orders accurately without N+1 or join row multiplication', async () => {
      const admin = await makeAdmin(app);
      const customer = await makeUser(app);
      const p1 = await makeProduct(app, admin.token, { price: 10, stock: 20 });
      const p2 = await makeProduct(app, admin.token, { price: 20, stock: 20 });

      // Place 2 orders with 2 items each
      await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ items: [{ productId: p1._id, quantity: 1 }, { productId: p2._id, quantity: 1 }] });
      await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ items: [{ productId: p1._id, quantity: 2 }, { productId: p2._id, quantity: 1 }] });

      const page1 = await orderService.getUserOrders(customer.id, { page: 1, limit: 1 });
      expect(page1.orders).toHaveLength(1);
      expect(page1.orders[0].items).toHaveLength(2);
      expect(page1.orders[0].payment).toBeDefined();
      expect(page1.pagination).toEqual({
        page: 1,
        limit: 1,
        total: 2,
        totalPages: 2,
        hasNextPage: true
      });

      const emptyPage = await orderService.adminListAll({ page: 5, limit: 10 });
      expect(emptyPage.orders).toEqual([]);
      expect(emptyPage.pagination.total).toBe(2);

      // Verify hasPurchased uses optimized query accurately
      expect(await reviewService.hasPurchased(customer.id, p1._id)).toBe(false);
      await Order.update({ status: 'paid' }, { where: { user_id: customer.id } });
      expect(await reviewService.hasPurchased(customer.id, p1._id)).toBe(true);
    });
  });

  // ── 5. Connection Management ────────────────────────────────

  describe('Connection Pooling & Timeout Configuration', () => {
    it('should configure Sequelize pool and MySQL connectTimeout from validated config', () => {
      expect(sequelize.config.pool).toEqual(expect.objectContaining({
        max: poolConfig.max,
        min: poolConfig.min,
        acquire: poolConfig.acquire,
        idle: poolConfig.idle,
        evict: poolConfig.evict
      }));
      expect(dialectOptions.connectTimeout).toBe(config.mysql.connectTimeoutMs);
    });

    it('should configure MongoDB pool and timeout options on Mongoose client', () => {
      const clientOpts = mongoose.connection.client?.options || {};
      expect(clientOpts.maxPoolSize).toBe(config.mongo.maxPoolSize);
      expect(clientOpts.serverSelectionTimeoutMS).toBe(config.mongo.serverSelectionTimeoutMs);
      expect(clientOpts.connectTimeoutMS).toBe(config.mongo.connectTimeoutMs);
      expect(clientOpts.socketTimeoutMS).toBe(config.mongo.socketTimeoutMs);
    });
  });
});
