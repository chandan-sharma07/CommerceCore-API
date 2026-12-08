const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { z } = require('zod');
const { validateTestDbConfig } = require('./testSafety');

if (process.env.NODE_ENV === 'test') {
  // Never fall back to .env (which may hold dev/prod credentials) when running tests.
  const envTestPath = path.resolve(__dirname, '../../.env.test');
  if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath });
  }
} else {
  dotenv.config();
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  MYSQL_HOST: z.string().min(1),
  MYSQL_PORT: z.coerce.number().default(3306),
  MYSQL_USER: z.string().min(1),
  MYSQL_PASSWORD: z.string(),
  MYSQL_DATABASE: z.string().min(1),
  MYSQL_SSL: z.enum(['true', 'false']).optional(),
  MYSQL_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  MYSQL_POOL_MIN: z.coerce.number().int().min(0).max(50).default(0),
  MYSQL_POOL_ACQUIRE_MS: z.coerce.number().int().min(1000).default(30000),
  MYSQL_POOL_IDLE_MS: z.coerce.number().int().min(1000).default(10000),
  MYSQL_POOL_EVICT_MS: z.coerce.number().int().min(500).default(1000),
  MYSQL_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10000),
  TEST_DB_NAME: z.string().optional(),
  TEST_MONGO_DB_NAME: z.string().optional(),
  MONGO_URI: z.string().min(1),
  MONGO_MAX_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  MONGO_MIN_POOL_SIZE: z.coerce.number().int().min(0).max(50).default(0),
  MONGO_SERVER_SELECTION_TIMEOUT_MS: z.coerce.number().int().min(1000).default(5000),
  MONGO_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10000),
  MONGO_SOCKET_TIMEOUT_MS: z.coerce.number().int().min(1000).default(45000),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  JWT_ACCESS_EXPIRY: z.string().default('15m'),
  JWT_REFRESH_EXPIRY: z.string().default('7d'),
  LOG_LEVEL: z.string().default('info'),
  CORS_ORIGIN: z.string().default('*'),
  ALLOW_MOCK_PAYMENTS: z.enum(['true', 'false']).optional().default('false')
});

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Invalid environment variables:\n', _env.error.format());
  process.exit(1);
}

const env = _env.data;

let testDbMeta = null;
if (env.NODE_ENV === 'test') {
  try {
    testDbMeta = validateTestDbConfig(env);
  } catch (err) {
    console.error(`❌ Unsafe test environment configuration: ${err.message}`);
    process.exit(1);
  }
}

const config = {
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  mysql: {
    host: env.MYSQL_HOST,
    port: env.MYSQL_PORT,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
    ssl: env.MYSQL_SSL !== undefined ? env.MYSQL_SSL === 'true' : undefined,
    pool: {
      max: env.MYSQL_POOL_MAX,
      min: Math.min(env.MYSQL_POOL_MIN, env.MYSQL_POOL_MAX),
      acquireMs: env.MYSQL_POOL_ACQUIRE_MS,
      idleMs: env.MYSQL_POOL_IDLE_MS,
      evictMs: env.MYSQL_POOL_EVICT_MS
    },
    connectTimeoutMs: env.MYSQL_CONNECT_TIMEOUT_MS
  },
  testDb: testDbMeta,
  mongo: {
    uri: env.MONGO_URI,
    maxPoolSize: env.MONGO_MAX_POOL_SIZE,
    minPoolSize: Math.min(env.MONGO_MIN_POOL_SIZE, env.MONGO_MAX_POOL_SIZE),
    serverSelectionTimeoutMs: env.MONGO_SERVER_SELECTION_TIMEOUT_MS,
    connectTimeoutMs: env.MONGO_CONNECT_TIMEOUT_MS,
    socketTimeoutMs: env.MONGO_SOCKET_TIMEOUT_MS
  },
  redis: {
    url: env.REDIS_URL
  },
  jwt: {
    accessSecret: env.JWT_ACCESS_SECRET,
    refreshSecret: env.JWT_REFRESH_SECRET,
    accessExpiry: env.JWT_ACCESS_EXPIRY,
    refreshExpiry: env.JWT_REFRESH_EXPIRY
  },
  logLevel: env.LOG_LEVEL,
  corsOrigin: env.CORS_ORIGIN,
  payment: {
    // Mock payment confirmation is strictly forbidden in production regardless of env flags
    allowMock: env.NODE_ENV !== 'production' && env.ALLOW_MOCK_PAYMENTS === 'true'
  }
};

module.exports = Object.freeze(config);
