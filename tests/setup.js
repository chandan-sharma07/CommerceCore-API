/**
 * tests/setup.js — Global Jest test setup
 *
 * Runs once per test *file* (setupFilesAfterEnv).
 * Loads .env.test (never .env), verifies that connected databases strictly match
 * TEST_DB_NAME / TEST_MONGO_DB_NAME before any destructive operation, and manages
 * per-test isolation cleanly.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const {
  validateTestDbConfig,
  assertSafeTestMySQL,
  assertSafeTestMongo
} = require('../src/config/testSafety');

// ── Refuse non-test NODE_ENV before loading test variables ───────────────────
if (process.env.NODE_ENV && process.env.NODE_ENV !== 'test') {
  throw new Error(
    `Refusing to run test suite with NODE_ENV="${process.env.NODE_ENV}". Use NODE_ENV=test with an isolated test database.`
  );
}

// ── Load .env.test BEFORE any src/ module is required (never fall back to .env) ─
const envTestPath = path.resolve(__dirname, '../.env.test');
if (fs.existsSync(envTestPath)) {
  dotenv.config({ path: envTestPath });
}

if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}
process.env.PORT = '0'; // random port — avoids EADDRINUSE across suites

// Validate test database configuration immediately before touching any connection
validateTestDbConfig(process.env);

// ── Imports (after test environment is validated) ────────────────────────────
const { sequelize } = require('../src/models/mysql');
const { connectMySQL, connectMongoDB, closeMySQL, closeMongoDB } = require('../src/config/database');
const { migrateUp } = require('../src/db/migrator');
const mongoose = require('mongoose');
const { redisClient, connectRedis } = require('../src/config/redis');
const Product = require('../src/models/mongo/Product');
const Review = require('../src/models/mongo/Review');

// ─────────────────────────────────────────────────────────────────────────────
// SETUP — runs once per test file
// ─────────────────────────────────────────────────────────────────────────────
beforeAll(async () => {
  validateTestDbConfig(process.env);

  // 1. MySQL: authenticate, verify test DB identity, then run versioned migrations
  await connectMySQL();
  await assertSafeTestMySQL(sequelize, process.env);
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  await sequelize.getQueryInterface().dropAllTables();
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
  await migrateUp({ sequelizeInstance: sequelize });

  // 2. MongoDB: connect, verify target DB name, then drop for a clean slate
  await connectMongoDB();
  assertSafeTestMongo(mongoose.connection, process.env);
  if (mongoose.connection.db) {
    await mongoose.connection.db.dropDatabase();
  }

  // 3. Recreate Mongoose indexes — dropDatabase destroys them
  await Product.ensureIndexes();
  await Review.ensureIndexes();

  // 4. Redis: connect (ioredis lazyConnect)
  if (redisClient.status === 'wait') {
    await connectRedis();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ISOLATION — runs after every individual test
// ─────────────────────────────────────────────────────────────────────────────
afterEach(async () => {
  // Verify test DB identity again before destructive cleanup
  await assertSafeTestMySQL(sequelize, process.env);

  // MySQL: truncate application tables while preserving SequelizeMeta migration history
  const appModels = Object.values(sequelize.models).filter(
    (model) => model.tableName !== 'SequelizeMeta'
  );
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const model of appModels) {
    await model.truncate({ cascade: true, force: true });
  }
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');

  // MongoDB: verify test DB identity, then delete all documents (preserves indexes)
  assertSafeTestMongo(mongoose.connection, process.env);
  if (mongoose.connection.db) {
    const collections = await mongoose.connection.db.collections();
    await Promise.all(collections.map((col) => col.deleteMany({})));
  }

  // Redis: flush only this DB index (test uses DB 1, dev uses DB 0)
  try {
    if (redisClient.status === 'ready') {
      await redisClient.flushdb();
    }
  } catch (_) {
    // Redis is optional — ignore if unavailable
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// TEARDOWN — runs once per test file after all tests finish
// ─────────────────────────────────────────────────────────────────────────────
afterAll(async () => {
  await closeMySQL();
  await closeMongoDB();
  try {
    if (redisClient.status !== 'end') {
      await redisClient.quit();
    }
  } catch (_) {
    // ignore if already closed
  }
});
