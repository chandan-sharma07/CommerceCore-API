# CommerceCore API

> A production-grade e-commerce REST API built to demonstrate real backend depth — not a tutorial CRUD app.

[![Tests](https://img.shields.io/badge/tests-80%20passed-brightgreen)](#testing)
[![Coverage](https://img.shields.io/badge/coverage-87%25-green)](#testing)
[![Node](https://img.shields.io/badge/node-20%2B-blue)](https://nodejs.org)

---

## Why This Exists

Most portfolio backends are "register/login + CRUD" with a single database. CommerceCore goes deeper:

- **Polyglot persistence** — MySQL for transactional data (users, orders), MongoDB for flexible catalogue (products, reviews), Redis for caching
- **Real transactions** — ACID-safe order placement with MySQL + cross-DB stock consistency
- **Race-condition safety** — MongoDB atomic `findOneAndUpdate` with a conditional guard prevents overselling even under concurrent load
- **Production patterns** — JWT rotation, idempotency keys, structured logging, request tracing, rate limiting, health checks

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                     HTTP Client                         │
└─────────────────────┬───────────────────────────────────┘
                      │
┌─────────────────────▼───────────────────────────────────┐
│                  Express App                            │
│  Helmet · CORS · RequestID · Morgan · RateLimiter       │
│                                                         │
│  ┌──────────┐  ┌──────────┐  ┌─────────┐  ┌────────┐  │
│  │   Auth   │  │ Products │  │ Reviews │  │ Orders │  │
│  │ module   │  │  module  │  │  module │  │ module │  │
│  └────┬─────┘  └────┬─────┘  └────┬────┘  └───┬────┘  │
│       │             │             │            │        │
└───────┼─────────────┼─────────────┼────────────┼────────┘
        │             │             │            │
   ┌────▼────┐   ┌────▼────┐   ┌───▼───┐   ┌───▼────┐
   │  MySQL  │   │ MongoDB │   │ MongoDB│   │ MySQL  │
   │(users,  │   │(products│   │(reviews│   │(orders,│
   │ tokens, │   │ stock)  │   │)       │   │ items, │
   │ orders) │   └─────────┘   └───────┘   │payment)│
   └─────────┘                             └────────┘
        │                  │
   ┌────▼──────────────────▼────┐
   │          Redis             │
   │  (product list cache TTL   │
   │   60s, pattern invalidation│
   │   on write)                │
   └────────────────────────────┘
```

### Why MySQL + MongoDB?

| Concern | MySQL | MongoDB |
|---|---|---|
| Users, Orders, Payments | ✅ FK constraints, ACID transactions | ❌ |
| Product catalogue, Reviews | ❌ Schema too rigid, $text search complex | ✅ Flexible schema, native text index |
| Session caching | — | — |

Redis sits in front of MongoDB product queries — cache hit serves results in <1ms vs ~20ms DB round-trip.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20, Express 4 |
| ORM / ODM | Sequelize 6 (MySQL), Mongoose 8 (MongoDB) |
| Cache | Redis 7 via ioredis |
| Auth | JWT (jsonwebtoken) + bcryptjs, refresh-token rotation |
| Validation | Zod |
| Logging | Winston (JSON in production, pretty in development) |
| Docs | swagger-jsdoc + swagger-ui-express |
| Testing | Jest + Supertest (integration tests, 80 tests) |
| Security | Helmet, express-rate-limit, CORS |
| Containerisation | Docker + Docker Compose |

---

## Setup

### Prerequisites

- [Node.js 20+](https://nodejs.org)
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)

### 1. Clone

```bash
git clone https://github.com/your-username/CommerceCore-API.git
cd CommerceCore-API
```

### 2. Environment variables

```bash
cp .env.example .env
cp .env.test.example .env.test
# Edit .env — at minimum change the JWT secrets:
# JWT_ACCESS_SECRET=<32+ random chars>
# JWT_REFRESH_SECRET=<32+ random chars, different from access>
```

> **Note:** `ALLOW_MOCK_PAYMENTS` enables the development/demo mock payment endpoint (`POST /api/v1/orders/:id/pay`). It is automatically disabled whenever `NODE_ENV=production`.

### 3. Start databases

```bash
docker compose up -d mysql mongo redis
# Wait ~15s for health checks to pass
```

### 4. Install dependencies

```bash
npm install
```

### 5. Run database migrations

Schema synchronization (`sequelize.sync`) is disabled in application startup to protect existing data. Apply version-controlled MySQL migrations before starting the server or seeding data:

```bash
# Apply all pending migrations
npm run db:migrate

# Check executed vs pending migrations
npm run db:migrate:status
```

### 6. Seed demo data

```bash
npm run seed
```

This creates:

| Role | Email | Password |
|---|---|---|
| Admin | admin@commercecore.dev | Admin@1234 |
| Customer | alice@example.com | Password@1 |
| Customer | bob@example.com | Password@2 |

...plus 18 demo products across 7 categories, and 6 reviews.

### 7. Start dev server

```bash
npm run dev
# Server starts at http://localhost:3000
```

---

## Database Migrations & Rollback

CommerceCore uses version-controlled Sequelize migrations (`src/db/migrations/`) executed via Umzug (`SequelizeMeta` storage) with a MySQL advisory lock (`GET_LOCK`) so concurrent instances cannot run migrations simultaneously. Standard `sequelize-cli` is also configured via `.sequelizerc`.

### Migration Commands

| Command | Description |
|---|---|
| `npm run db:migrate` | Run all pending migrations (`up`) |
| `npm run db:migrate:status` | List executed `[x]` and pending `[ ]` migrations |
| `npm run db:migrate:undo` | Roll back the most recently applied migration (`down`, 1 step) |
| `npm run db:migrate:undo -- --step=2` | Roll back the last 2 applied migrations |
| `npm run db:migrate:undo:all` | Roll back all applied migrations (blocked in `NODE_ENV=production` unless `-- --force` is passed) |

Using `sequelize-cli` directly (optional):

```bash
npx sequelize-cli db:migrate
npx sequelize-cli db:migrate:status
npx sequelize-cli db:migrate:undo
```

### Safe Rollback Procedure

1. Check current migration state before rolling back:
   ```bash
   npm run db:migrate:status
   ```
2. Roll back only the latest migration when reverting a recent schema change:
   ```bash
   npm run db:migrate:undo
   ```
3. Only run `npm run db:migrate:undo:all` in local/test environments when resetting an empty or disposable schema (`undo:all` drops tables and is blocked in production by default).

### Connection Pooling & Timeouts

MySQL (Sequelize) and MongoDB (Mongoose) connection pools and timeouts are configurable via environment variables (with safe defaults in `src/config/index.js`):
- MySQL: `MYSQL_POOL_MAX`, `MYSQL_POOL_MIN`, `MYSQL_POOL_ACQUIRE_MS`, `MYSQL_POOL_IDLE_MS`, `MYSQL_POOL_EVICT_MS`, `MYSQL_CONNECT_TIMEOUT_MS`
- MongoDB: `MONGO_MAX_POOL_SIZE`, `MONGO_MIN_POOL_SIZE`, `MONGO_SERVER_SELECTION_TIMEOUT_MS`, `MONGO_CONNECT_TIMEOUT_MS`, `MONGO_SOCKET_TIMEOUT_MS`
- Graceful shutdown (`SIGTERM`/`SIGINT`) drains HTTP connections first, then closes MySQL, MongoDB, and Redis pools safely.

---

## API Documentation (Swagger UI)

Open **http://localhost:3000/api/v1/docs** in your browser.

**To test protected routes:**
1. Call `POST /api/v1/auth/login` with demo credentials
2. Copy the `accessToken` from the response
3. Click **Authorize** (top right) → paste `<your_token>` → **Authorize**
4. All subsequent requests will include the Bearer token automatically

---

## Testing

```bash
# Run all tests
npm test

# With coverage report
npm run test:coverage
```

**Requirements:** Docker must be running with MySQL, MongoDB, Redis healthy, and `.env.test` configured (`cp .env.test.example .env.test`).

**Test database protection:**
- `src/config/index.js` never falls back to `.env` when `NODE_ENV=test`.
- `TEST_DB_NAME` (e.g. `commercecore_test`) and `TEST_MONGO_DB_NAME` must be explicitly configured and must never match development or production database names.
- Before running destructive operations (`sequelize.sync({ force: true })`, `truncate()`, or MongoDB `dropDatabase()`), `src/config/testSafety.js` verifies both config and the live connected MySQL (`SELECT DATABASE()`) and MongoDB database names.
- `docker/mysql/init.sql` creates `commercecore_test` and grants permissions to `commerce_user` on fresh Docker MySQL initialization.

**Test suites:**

| Suite | Focus |
|---|---|
| `auth.test.js` | Register, login, concurrent token rotation, revocation/expiry, logout, JWT edge cases |
| `product.test.js` | CRUD, pagination, search, cache hit/miss |
| `review.test.js` | Purchase verification against MySQL orders, create, update, delete, ownership, one-per-user |
| `order.test.js` | Place order, user-scoped idempotency, stock compensation/reconciliation, mock payment concurrency, race condition |
| `cache.test.js` | Redis caching, TTL, invalidation |
| `testDbProtection.test.js` | Verification that destructive test setup is blocked on unsafe/dev/prod DB configs |
| `database.test.js` | Migrations, rollbacks, MySQL constraints (FK/CHECK/UNIQUE/NOT NULL), index `EXPLAIN` plans, transactions, pooling |

---

## Key Design Decisions

See [`docs/DECISIONS.md`](docs/DECISIONS.md) for detailed Phase 1 architectural notes.

### 1. JWT with Concurrent-Safe Refresh Token Rotation

Access tokens are short-lived (15m). Refresh tokens are long-lived (7d), stored as SHA-256 hashes in MySQL (`unique` index on `token_hash`, with `used_at` and `revoked_at` timestamps). Token rotation runs inside a MySQL transaction using `SELECT ... FOR UPDATE` row locking and a conditional atomic update (`used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`) before issuing replacement tokens, preventing concurrent replay from minting duplicate tokens.

### 2. User-Scoped Idempotency Keys on Orders

Clients can pass an `Idempotency-Key` header with `POST /api/v1/orders`. Keys are scoped strictly to `(user_id, idempotency_key)` in `order_idempotency_keys` and `orders` alongside a deterministic SHA-256 `request_hash` of the canonicalized items payload:
- Same user + same key + same payload → returns original order (`200`) without re-reserving stock (even under concurrent requests).
- Same user + same key + different payload → returns `409 Conflict` (`IDEMPOTENCY_CONFLICT`).
- Different users + same key → isolated as separate orders.
- Failed order attempts release the processing lock so retries can succeed.

### 3. Cross-DB Stock Consistency & Compensation

Orders span two databases — standalone MongoDB (product stock) and MySQL (order records). Because MySQL and standalone MongoDB cannot participate in a single distributed ACID transaction:

1. **Atomic stock reservation** — MongoDB `findOneAndUpdate({ _id, stock: { $gte: qty } }, { $inc: { stock: -qty } })` atomically decrements stock per item.
2. **Idempotent compensation** — if a later product reservation fails/throws, `sequelize.transaction()` fails, or the MySQL transaction rolls back, `compensateReservedStock()` restores only the items that were actually decremented (guarded against duplicate execution).
3. **Failure recovery** — if MongoDB compensation itself fails, the failure is logged with full context and persisted to `stock_compensations` in MySQL for safe, locked recovery via `reconcileStockCompensations()`.
4. **Known limitation** — a process crash between a MongoDB stock mutation and its MySQL commit/reconciliation update cannot be eliminated without a distributed coordinator or replica-set outbox + idempotent Mongo ledger.

### 4. Mock Payment Endpoint & Review Purchase Verification

- **Mock payment (`POST /api/v1/orders/:id/pay`)**: Explicitly a **development/demo simulator only** (`provider: 'mock_demo'`), not a real payment gateway. Client-supplied `{ status: "success" }` is rejected (`403 PAYMENT_VERIFICATION_REQUIRED`) whenever `NODE_ENV=production` or `ALLOW_MOCK_PAYMENTS` is not enabled. State transitions run inside a MySQL transaction with `FOR UPDATE` row locks; failed payments release reserved inventory once (falling back to `stock_sync_failed` + `stock_compensations` if MongoDB is unreachable).
- **Review purchase verification**: `hasPurchased(userId, productId)` queries MySQL `orders` joined with `order_items` for the authenticated user and eligible statuses (`paid`, `confirmed`, `shipped`, `delivered`), rejecting unpurchased or ineligible orders with `403 PURCHASE_REQUIRED`.

### 5. Redis Cache — Pattern-Based Invalidation

Product list queries are cached with a deterministic key (sorted query params). When any product is created, updated, or deleted, all `products:list:*` keys are deleted via Redis `SCAN` (not `KEYS`) to avoid blocking Redis on large datasets.

### 6. Race-Condition Safety

Two concurrent requests for the last unit of stock both pass the pre-flight check (both read stock=1). Only one wins the atomic MongoDB CAS — the loser gets `INSUFFICIENT_STOCK`. This is tested with `Promise.all` in `order.test.js`.

---

## Folder Structure

```
CommerceCore-API/
├── src/
│   ├── app.js                  # Express app factory (middleware, Swagger, routes)
│   ├── server.js               # Entry point — connects DBs, starts HTTP server
│   ├── config/
│   │   ├── index.js            # Validated env vars (fail fast on startup)
│   │   ├── database.js         # Sequelize & Mongoose connection pools, timeouts, safe shutdown
│   │   └── redis.js            # ioredis client factory
│   ├── db/
│   │   ├── cli.js              # Migration CLI runner (up, undo, undo:all, status)
│   │   ├── migrator.js         # Umzug runner with MySQL advisory lock & SequelizeMeta
│   │   ├── sequelizeCliConfig.js # sequelize-cli environment config
│   │   ├── helpers/            # Schema introspection helpers for safe migrations
│   │   └── migrations/         # Version-controlled MySQL schema, constraint & index migrations
│   ├── core/
│   │   ├── AppError.js         # Operational error class (statusCode, errorCode)
│   │   ├── logger.js           # Winston — JSON in prod, pretty in dev
│   │   └── responseHandler.js  # success() / error() response helpers
│   ├── middleware/
│   │   ├── authenticate.js     # JWT verification → req.user
│   │   ├── authorize.js        # Role-based access guard
│   │   ├── errorHandler.js     # Global error handler
│   │   ├── notFound.js         # 404 catch-all
│   │   ├── rateLimiter.js      # Auth (strict) + general rate limits
│   │   ├── requestId.js        # UUID per request → X-Request-Id header
│   │   ├── requestLogger.js    # Morgan → Winston
│   │   └── validate.js         # Zod schema validation middleware
│   ├── models/
│   │   ├── mysql/              # Sequelize models (User, Order, OrderItem, Payment, RefreshToken)
│   │   └── mongo/              # Mongoose models (Product, Review)
│   ├── modules/
│   │   ├── auth/               # Register, login, refresh, logout
│   │   ├── products/           # Catalogue CRUD + Redis cache
│   │   ├── reviews/            # Product reviews (MongoDB)
│   │   └── orders/             # Order placement, payment, history
│   ├── routes/v1/index.js      # Mount all module routers under /api/v1
│   └── scripts/
│       └── seed.js             # Idempotent demo data seed script
├── tests/
│   ├── helpers/factories.js    # makeUser(), makeAdmin(), makeProduct(), loginAs()
│   ├── setup.js                # Global Jest setup (connect, truncate, teardown)
│   └── integration/            # One test file per module
├── .env.example                # All env vars documented with comments
├── .env.test                   # Test-specific DB names (never overwrites dev data)
├── docker-compose.yml          # MySQL + MongoDB + Redis + app (one command startup)
├── Dockerfile                  # Multi-stage Node 20 image with dumb-init
└── jest.config.js              # maxWorkers:1, coverage thresholds
```

---

## API Reference (Quick)

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/v1/auth/register` | — | Register user |
| POST | `/api/v1/auth/login` | — | Login, get tokens |
| POST | `/api/v1/auth/refresh` | — | Refresh access token |
| POST | `/api/v1/auth/logout` | — | Invalidate refresh token |
| GET | `/api/v1/products` | — | List products (paginated, filterable) |
| GET | `/api/v1/products/:id` | — | Get single product |
| POST | `/api/v1/products` | Admin | Create product |
| PUT | `/api/v1/products/:id` | Admin | Update product |
| DELETE | `/api/v1/products/:id` | Admin | Delete product |
| GET | `/api/v1/reviews/product/:id` | — | Get product reviews |
| POST | `/api/v1/reviews` | Customer | Add review |
| PUT | `/api/v1/reviews/:id` | Owner | Update review |
| DELETE | `/api/v1/reviews/:id` | Owner | Delete review |
| POST | `/api/v1/orders` | Customer | Place order |
| GET | `/api/v1/orders` | Customer | My order history |
| GET | `/api/v1/orders/:id` | Owner/Admin | Order detail |
| POST | `/api/v1/orders/:id/pay` | Owner | Confirm payment |
| GET | `/api/v1/orders/admin` | Admin | All orders |
| GET | `/health` | — | Health check (MySQL, MongoDB, Redis) |
| GET | `/api/v1/docs` | — | Swagger UI |

---

## License

MIT
