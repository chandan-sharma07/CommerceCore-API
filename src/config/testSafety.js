const BLOCKED_NON_TEST_DB_NAMES = new Set([
  'commercecore',
  'commercecore_dev',
  'commercecore_prod',
  'commercecore_production',
  'defaultdb',
  'dev',
  'development',
  'prod',
  'production',
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
  'admin',
  'local',
  'config'
]);

/**
 * Checks that a database name explicitly identifies an isolated test database
 * and does not match known development, production, or system database names.
 * @param {string} dbName
 * @returns {boolean}
 */
const isExplicitTestDbName = (dbName) => {
  if (typeof dbName !== 'string') return false;
  const trimmed = dbName.trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();
  if (BLOCKED_NON_TEST_DB_NAMES.has(lower)) {
    return false;
  }

  return /(^|[_-])test([_-]|$)/i.test(lower);
};

/**
 * Extracts the target database name from a MongoDB connection URI.
 * @param {string} mongoUri
 * @returns {string}
 */
const extractMongoDbName = (mongoUri) => {
  if (typeof mongoUri !== 'string' || !mongoUri.trim()) {
    return '';
  }
  try {
    const parsed = new URL(mongoUri);
    const dbName = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    return dbName || '';
  } catch (_) {
    return '';
  }
};

/**
 * Validates that environment variables explicitly target an isolated test database.
 * Refuses missing TEST_DB_NAME, non-test NODE_ENV, or dev/prod DB names.
 *
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {{ testDbName: string, expectedMongoDb: string }}
 */
const validateTestDbConfig = (env = process.env) => {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv !== 'test') {
    throw new Error(
      `Refusing destructive test database operation: NODE_ENV must be "test", received "${nodeEnv || 'undefined'}".`
    );
  }

  const rawTestDbName = env.TEST_DB_NAME;
  if (typeof rawTestDbName !== 'string' || !rawTestDbName.trim()) {
    throw new Error(
      'Missing TEST_DB_NAME: set an explicit test database name (e.g. TEST_DB_NAME=commercecore_test) before running tests.'
    );
  }

  const testDbName = rawTestDbName.trim();
  if (!isExplicitTestDbName(testDbName)) {
    throw new Error(
      `Unsafe TEST_DB_NAME "${testDbName}": refusing to treat a development, production, or non-test database name as a test database.`
    );
  }

  const mysqlDatabase = typeof env.MYSQL_DATABASE === 'string' ? env.MYSQL_DATABASE.trim() : '';
  if (!mysqlDatabase || mysqlDatabase !== testDbName) {
    throw new Error(
      `Refusing test database setup: MYSQL_DATABASE ("${mysqlDatabase || 'undefined'}") must exactly match TEST_DB_NAME ("${testDbName}").`
    );
  }

  const rawMongoTestDb = typeof env.TEST_MONGO_DB_NAME === 'string' ? env.TEST_MONGO_DB_NAME.trim() : '';
  const expectedMongoDb = rawMongoTestDb || testDbName;
  if (!isExplicitTestDbName(expectedMongoDb)) {
    throw new Error(
      `Unsafe TEST_MONGO_DB_NAME "${expectedMongoDb}": refusing non-test MongoDB database name.`
    );
  }

  const mongoUriDb = extractMongoDbName(env.MONGO_URI);
  if (!mongoUriDb || mongoUriDb !== expectedMongoDb) {
    throw new Error(
      `Refusing test database setup: MONGO_URI database ("${mongoUriDb || 'none'}") must exactly match test database "${expectedMongoDb}".`
    );
  }

  return { testDbName, expectedMongoDb };
};

/**
 * Verifies against both config and the live MySQL connection (`SELECT DATABASE()`)
 * before permitting destructive operations such as `sync({ force: true })` or `truncate()`.
 *
 * @param {import('sequelize').Sequelize} sequelizeInstance
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {Promise<string>}
 */
const assertSafeTestMySQL = async (sequelizeInstance, env = process.env) => {
  const { testDbName } = validateTestDbConfig(env);

  const configuredDb = sequelizeInstance?.config?.database;
  if (configuredDb !== testDbName) {
    throw new Error(
      `Refusing destructive MySQL operation: Sequelize is configured for "${configuredDb || 'undefined'}", expected "${testDbName}".`
    );
  }

  const [rows] = await sequelizeInstance.query('SELECT DATABASE() AS dbName');
  const connectedDb = rows?.[0]?.dbName;
  if (connectedDb !== testDbName) {
    throw new Error(
      `Refusing destructive MySQL operation: live connected database ("${connectedDb || 'none'}") does not match TEST_DB_NAME ("${testDbName}").`
    );
  }

  return connectedDb;
};

/**
 * Verifies the live Mongoose connection database name before permitting
 * destructive test cleanup (`dropDatabase()` or collection `deleteMany()`).
 *
 * @param {import('mongoose').Connection} mongooseConnection
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {string}
 */
const assertSafeTestMongo = (mongooseConnection, env = process.env) => {
  const { expectedMongoDb } = validateTestDbConfig(env);

  const connectedDb = mongooseConnection?.db?.databaseName || mongooseConnection?.name || '';
  if (!connectedDb || connectedDb !== expectedMongoDb) {
    throw new Error(
      `Refusing destructive MongoDB operation: live connected database ("${connectedDb || 'none'}") does not match expected test database "${expectedMongoDb}".`
    );
  }

  return connectedDb;
};

/**
 * Computes Sequelize sync options safely.
 * `force: true` is never allowed outside an explicitly verified test database.
 *
 * @param {string} nodeEnv
 * @param {import('sequelize').Sequelize} sequelizeInstance
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {Promise<Object>}
 */
const getSafeSyncOptions = async (nodeEnv, sequelizeInstance, env = process.env) => {
  if (nodeEnv === 'test') {
    await assertSafeTestMySQL(sequelizeInstance, env);
    return { force: true };
  }

  if (nodeEnv === 'development') {
    return { alter: true };
  }

  return {};
};

module.exports = {
  BLOCKED_NON_TEST_DB_NAMES,
  isExplicitTestDbName,
  extractMongoDbName,
  validateTestDbConfig,
  assertSafeTestMySQL,
  assertSafeTestMongo,
  getSafeSyncOptions
};
