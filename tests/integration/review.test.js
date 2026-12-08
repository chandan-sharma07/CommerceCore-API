/**
 * tests/integration/review.test.js
 *
 * Reviews Module — Integration Tests
 * Covers: add, duplicate check, avg rating, pagination, ownership,
 *         non-existent product, malformed input
 */

const request = require('supertest');
const app = require('../../src/app');
const Product = require('../../src/models/mongo/Product');
const Review = require('../../src/models/mongo/Review');
const { Order, OrderItem } = require('../../src/models/mysql');
const { makeAdmin, makeUser, makeProduct } = require('../helpers/factories');

const seedOrderWithStatus = async (userId, productId, status) => {
  const order = await Order.create({
    user_id: userId,
    status,
    total_amount: 99.99
  });
  await OrderItem.create({
    order_id: order.id,
    product_id: String(productId),
    quantity: 1,
    price_at_purchase: 99.99
  });
  return order;
};

describe('Reviews Module', () => {
  let user1Token, user2Token;
  let user1Id, user2Id;
  let adminToken;
  let productId;

  // Recreate users + product before every test because setup.js truncates MySQL tables afterEach
  beforeEach(async () => {
    await Review.deleteMany({});
    await Product.deleteMany({});

    const admin = await makeAdmin(app);
    adminToken = admin.token;

    const user1 = await makeUser(app);
    user1Token = user1.token;
    user1Id = user1.id;

    const user2 = await makeUser(app);
    user2Token = user2.token;
    user2Id = user2.id;

    const product = await makeProduct(app, adminToken, { stock: 10, price: 99.99 });
    productId = product._id;
  });

  // ── Purchase Verification ───────────────────────────────────

  describe('Purchase Verification (POST /api/v1/reviews)', () => {
    it('should permit review when customer purchased the product via paid order', async () => {
      const orderRes = await request(app)
        .post('/api/v1/orders')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ items: [{ productId, quantity: 1 }] });
      expect(orderRes.status).toBe(201);

      const payRes = await request(app)
        .post(`/api/v1/orders/${orderRes.body.data.id}/pay`)
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ status: 'success' });
      expect(payRes.status).toBe(200);
      expect(payRes.body.data.status).toBe('paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Verified purchase review' });

      expect(res.status).toBe(201);
      expect(res.body.data.user_id).toBe(user1Id);
    });

    it('should permit review when customer has a delivered order for the product', async () => {
      await seedOrderWithStatus(user1Id, productId, 'delivered');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'Arrived in great condition' });

      expect(res.status).toBe(201);
    });

    it('should reject with 403 when customer has never purchased the product', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Never bought this' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PURCHASE_REQUIRED');
    });

    it('should reject with 403 when order belongs to another customer', async () => {
      await seedOrderWithStatus(user2Id, productId, 'paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Not my order' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PURCHASE_REQUIRED');
    });

    it('should ignore client-provided user_id and enforce authenticated user purchase', async () => {
      await seedOrderWithStatus(user2Id, productId, 'paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({
          product_id: productId,
          user_id: user2Id,
          rating: 5,
          comment: 'Trying to spoof purchaser user_id'
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PURCHASE_REQUIRED');
    });

    it.each(['pending', 'failed', 'cancelled', 'stock_sync_failed'])(
      'should reject with 403 when order containing product has ineligible status "%s"',
      async (ineligibleStatus) => {
        await seedOrderWithStatus(user1Id, productId, ineligibleStatus);

        const res = await request(app)
          .post('/api/v1/reviews')
          .set('Authorization', `Bearer ${user1Token}`)
          .send({ product_id: productId, rating: 3, comment: `Order is ${ineligibleStatus}` });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('PURCHASE_REQUIRED');
      }
    );

    it('should reject with 403 when customer purchased a different product only', async () => {
      const otherProduct = await makeProduct(app, adminToken, { name: 'Other Product', stock: 5, price: 20 });
      await seedOrderWithStatus(user1Id, otherProduct._id, 'paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Wrong product' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PURCHASE_REQUIRED');
    });

    it('should still prevent duplicate reviews even across multiple eligible purchases', async () => {
      await seedOrderWithStatus(user1Id, productId, 'paid');
      await seedOrderWithStatus(user1Id, productId, 'delivered');

      const first = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'First review' });
      expect(first.status).toBe(201);

      const second = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'Second review' });
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('DUPLICATE_REVIEW');
    });
  });

  // ── Add Review ──────────────────────────────────────────────

  describe('POST /api/v1/reviews', () => {
    beforeEach(async () => {
      await seedOrderWithStatus(user1Id, productId, 'paid');
      await seedOrderWithStatus(user2Id, productId, 'paid');
    });
    it('should create a review successfully', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'Great product!' });

      expect(res.status).toBe(201);
      expect(res.body.data.rating).toBe(4);
      expect(res.body.data.comment).toBe('Great product!');
    });

    it('should return 409 for duplicate review on the same product', async () => {
      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'First review' });

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Duplicate' });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('DUPLICATE_REVIEW');
    });

    it('should update product averageRating after two reviews', async () => {
      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'Good' });

      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user2Token}`)
        .send({ product_id: productId, rating: 2, comment: 'Average' });

      const productRes = await request(app).get(`/api/v1/products/${productId}`);
      expect(productRes.body.data.averageRating).toBe(3);   // (4+2)/2
      expect(productRes.body.data.reviewCount).toBe(2);
    });

    it('should return 400 for rating out of range (0)', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 0, comment: 'Invalid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for rating out of range (6)', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 6, comment: 'Invalid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for malformed body (missing fields)', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 401 without auth token', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .send({ product_id: productId, rating: 5, comment: 'No auth' });
      expect(res.status).toBe(401);
    });

    it('should return 404 for reviewing a non-existent product', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: '507f1f77bcf86cd799439011', rating: 5, comment: 'Ghost' });
      expect(res.status).toBe(404);
    });
  });

  // ── List Reviews (Public) ───────────────────────────────────

  describe('GET /api/v1/reviews/product/:productId', () => {
    it('should return paginated reviews for a product', async () => {
      await seedOrderWithStatus(user1Id, productId, 'paid');
      await seedOrderWithStatus(user2Id, productId, 'paid');

      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 5, comment: 'Excellent!' });
      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user2Token}`)
        .send({ product_id: productId, rating: 3, comment: 'Decent' });

      const res = await request(app).get(`/api/v1/reviews/product/${productId}?page=1&limit=10`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.meta.total).toBe(2);
    });

    it('should be accessible without authentication', async () => {
      const res = await request(app).get(`/api/v1/reviews/product/${productId}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(0);
    });
  });

  // ── Update Review (Ownership) ───────────────────────────────

  describe('PUT /api/v1/reviews/:id', () => {
    let reviewId;

    beforeEach(async () => {
      await seedOrderWithStatus(user1Id, productId, 'paid');
      await seedOrderWithStatus(user2Id, productId, 'paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'Original' });
      reviewId = res.body.data._id;
    });

    it('should update own review successfully', async () => {
      const res = await request(app)
        .put(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ rating: 5, comment: 'Updated' });
      expect(res.status).toBe(200);
      expect(res.body.data.rating).toBe(5);
    });

    it('should return 403 when updating another user\'s review', async () => {
      const res = await request(app)
        .put(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user2Token}`)
        .send({ rating: 1 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should recalculate averageRating after update', async () => {
      await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user2Token}`)
        .send({ product_id: productId, rating: 2, comment: 'Meh' });

      // avg: (4+2)/2 = 3 → after user1 updates to 5: (5+2)/2 = 3.5
      await request(app)
        .put(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ rating: 5 });

      const productRes = await request(app).get(`/api/v1/products/${productId}`);
      expect(productRes.body.data.averageRating).toBe(3.5);
    });

    it('should return 404 for updating a non-existent review', async () => {
      const res = await request(app)
        .put('/api/v1/reviews/507f1f77bcf86cd799439011')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ rating: 3 });
      expect(res.status).toBe(404);
    });
  });

  // ── Delete Review (Ownership) ───────────────────────────────

  describe('DELETE /api/v1/reviews/:id', () => {
    let reviewId;

    beforeEach(async () => {
      await seedOrderWithStatus(user1Id, productId, 'paid');

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${user1Token}`)
        .send({ product_id: productId, rating: 4, comment: 'To be deleted' });
      reviewId = res.body.data._id;
    });

    it('should delete own review successfully', async () => {
      const res = await request(app)
        .delete(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user1Token}`);
      expect(res.status).toBe(200);
    });

    it('should return 403 when deleting another user\'s review', async () => {
      const res = await request(app)
        .delete(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user2Token}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should reset averageRating to 0 after last review is deleted', async () => {
      await request(app)
        .delete(`/api/v1/reviews/${reviewId}`)
        .set('Authorization', `Bearer ${user1Token}`);

      const productRes = await request(app).get(`/api/v1/products/${productId}`);
      expect(productRes.body.data.averageRating).toBe(0);
      expect(productRes.body.data.reviewCount).toBe(0);
    });
  });
});
