# Phase 1 Architectural & Security Decisions

This document records the design choices, trade-offs, and remaining limitations for Phase 1 security and concurrency fixes in CommerceCore API.

---

## 1. User-Scoped Order Idempotency

- **Problem**: `orders.idempotency_key` had a global unique constraint and was looked up without `user_id` or payload comparison. This allowed cross-user order exposure, silent acceptance of mismatched retry payloads, and concurrent duplicate reservations prior to `Order.create()`.
- **Decision**:
  - Replaced the global `idempotency_key` unique index on `orders` with a composite unique index on `(user_id, idempotency_key)` and added `request_hash` (`SHA-256` of canonicalized `{ items: [{ productId, quantity }] }`).
  - Added `order_idempotency_keys` (`OrderIdempotency`) with a composite unique index on `(user_id, idempotency_key)` and status (`processing` | `completed`).
  - Before reserving MongoDB stock, `placeOrder()` attempts to insert a `processing` row. Simultaneous requests collide on MySQL's unique constraint: mismatched payload hashes immediately return `409 IDEMPOTENCY_CONFLICT`; matching in-flight requests poll briefly for completion and return the committed order (`200`) without touching MongoDB stock.
  - Failed order requests delete their uncommitted `processing` slot so retries with the same key succeed.
- **Note for existing databases**: Existing schemas created prior to this change should drop the legacy single-column unique index on `orders.idempotency_key` in favor of `orders_user_id_idempotency_key_unique (user_id, idempotency_key)`.

---

## 2. Cross-DB Inventory Reservation, Compensation & Recovery

- **Topology Verification**: Local Docker MongoDB runs as a standalone server (`db.hello()` shows no `setName`), which does not support multi-document ACID transactions.
- **Decision**:
  - Kept single-document conditional atomic stock updates (`Product.findOneAndUpdate({ _id, stock: { $gte: qty } }, { $inc: { stock: -qty } })`) plus integer `qty > 0` validation.
  - Tracked only successfully decremented items (`reservedItems`) with an in-memory `compensated` guard so duplicate calls cannot credit stock twice and unreserved items are never compensated.
  - Wrapped reservation errors, `sequelize.transaction()` creation errors, MySQL insert/commit errors, and rollback errors so every prior reservation is compensated.
  - Added MySQL `stock_compensations` (`StockCompensation`, unique on `(reservation_id, product_id)`) to durably record any failed MongoDB compensation with full context, paired with `reconcileStockCompensations()` using `SELECT ... FOR UPDATE` row locking to safely restore stock once.
- **Remaining Crash-Recovery Limitations**:
  - MySQL and MongoDB do not share a distributed ACID transaction (2PC).
  - If the Node process crashes *after* decrementing MongoDB stock and *before* creating a MySQL `Order` or `StockCompensation` row, or crashes *after* `reconcileStockCompensations()` increments MongoDB stock and *before* committing `status = 'resolved'` in MySQL, stock consistency can still drift until manually audited.
  - `reconcileStockCompensations()` is exposed as a service method and is not yet wired to an automatic background scheduler/cron worker in Phase 1.

---

## 3. Review Purchase Verification

- **Decision**:
  - Implemented `hasPurchased(userId, productId)` in `src/modules/reviews/review.service.js` querying MySQL `orders` joined with `order_items` using `req.user.id` from the verified JWT.
  - Eligible statuses are `['paid', 'confirmed', 'shipped', 'delivered']` (reflecting the actual `confirmPayment` lifecycle setting `'paid'` plus downstream fulfillment statuses already defined on `Order`).
  - Unpurchased or ineligible orders (`pending`, `failed`, `cancelled`, `stock_sync_failed`) return `403 PURCHASE_REQUIRED`.
  - Duplicate review handling catches MongoDB duplicate key errors (`11000`) alongside the pre-check to return `409 DUPLICATE_REVIEW` even under concurrent requests.

---

## 4. Refresh Token Rotation Concurrency

- **Decision**:
  - Added a unique index on `refresh_tokens.token_hash` (ensuring InnoDB row-level locking rather than table scans) plus `used_at` and `revoked_at` columns.
  - `refreshToken()` executes inside a MySQL transaction using `SELECT ... FOR UPDATE` and performs a conditional atomic update (`used_at: now` where `id`, `used_at IS NULL`, `revoked_at IS NULL`, `expires_at > now`) *before* generating or inserting any replacement token.
  - `logout()` marks `revoked_at` idempotently. Tokens and hashes are never logged.

---

## 5. Payment State & Concurrency Handling

- **Explicit Non-Production Mock Boundary**:
  - `POST /api/v1/orders/:id/pay` remains a **development/demo mock payment simulator** (`provider: 'mock_demo'`), not a real payment gateway integration.
  - `ALLOW_MOCK_PAYMENTS` is forcibly disabled whenever `NODE_ENV=production` (and defaults to `false` if omitted). Client-provided `{ "status": "success" }` is rejected with `403 PAYMENT_VERIFICATION_REQUIRED` when mock mode is disabled or in production.
- **Concurrency & Inventory Release Policy**:
  - `confirmPayment()` locks both `Order` and `Payment` rows inside a MySQL transaction (`FOR UPDATE`), verifies ownership and `pending` state, and performs conditional `WHERE status = 'pending'` updates.
  - On failed payment (`Order.status = 'failed'`, `Payment.status = 'failed'`), MySQL commits first so concurrent payment calls cannot enter the release path twice, then reserved inventory is released once via `compensateReservedStock()` keyed by `order.id`.
  - If MongoDB release fails after a failed payment, the order is marked `stock_sync_failed` and pending `StockCompensation` rows are persisted for recovery via `reconcileStockCompensations()`.

---

## 6. Test Database Protection

- **Decision**:
  - `src/config/index.js` loads `.env.test` (never `.env`) when `NODE_ENV=test`.
  - Added `src/config/testSafety.js` requiring `NODE_ENV === 'test'`, explicit `TEST_DB_NAME` (and `TEST_MONGO_DB_NAME` defaulting to `TEST_DB_NAME`), matching `MYSQL_DATABASE` and `MONGO_URI` DB names, and live DB verification (`SELECT DATABASE()` and `mongoose.connection.db.databaseName`) before permitting `sequelize.sync({ force: true })`, `truncate()`, or `dropDatabase()`.
  - `force: true` can never be returned by `getSafeSyncOptions()` in `development` (`{ alter: true }`) or `production` (`{}`).
