const path = require('path');
const { Sequelize } = require('sequelize');
const { Umzug, SequelizeStorage } = require('umzug');
const config = require('../config');
const { sequelize } = require('../config/database');
const { logger } = require('../core/logger');

const MIGRATION_LOCK_NAME = 'commercecore_migrations';
const MIGRATION_LOCK_TIMEOUT_SEC = 15;

/**
 * Executes a raw SQL query on a pinned mysql2 connection.
 * @param {Object} conn
 * @param {string} sql
 * @returns {Promise<Array>}
 */
const queryPinnedConnection = (conn, sql) => new Promise((resolve, reject) => {
  conn.query(sql, (err, rows) => {
    if (err) return reject(err);
    return resolve(rows);
  });
});

/**
 * Runs an operation under a session-scoped MySQL advisory lock so concurrent
 * instances cannot execute schema migrations at the same time.
 *
 * @template T
 * @param {import('sequelize').Sequelize} sequelizeInstance
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const withMigrationLock = async (sequelizeInstance, fn) => {
  const conn = await sequelizeInstance.connectionManager.getConnection({ type: 'write' });
  let lockAcquired = false;

  try {
    const rows = await queryPinnedConnection(
      conn,
      `SELECT GET_LOCK('${MIGRATION_LOCK_NAME}', ${MIGRATION_LOCK_TIMEOUT_SEC}) AS acquired`
    );
    lockAcquired = Number(rows?.[0]?.acquired) === 1;

    if (!lockAcquired) {
      throw new Error(`Timed out waiting for MySQL migration lock "${MIGRATION_LOCK_NAME}"`);
    }

    return await fn();
  } finally {
    if (lockAcquired) {
      try {
        await queryPinnedConnection(conn, `SELECT RELEASE_LOCK('${MIGRATION_LOCK_NAME}')`);
      } catch (releaseErr) {
        logger.warn('Failed to release MySQL migration lock', { error: releaseErr.message });
      }
    }
    sequelizeInstance.connectionManager.releaseConnection(conn);
  }
};

/**
 * Creates an Umzug migrator backed by SequelizeMeta for standard Sequelize
 * `(queryInterface, Sequelize)` migration files.
 *
 * @param {import('sequelize').Sequelize} [sequelizeInstance]
 * @returns {Umzug}
 */
const createMigrator = (sequelizeInstance = sequelize) => {
  const migrationsGlob = path.join(__dirname, 'migrations', '*.js').replace(/\\/g, '/');

  return new Umzug({
    migrations: {
      glob: migrationsGlob,
      resolve: ({ name, path: migrationPath, context }) => {
        const migration = require(migrationPath);
        return {
          name,
          up: async () => migration.up(context, Sequelize),
          down: async () => migration.down(context, Sequelize)
        };
      }
    },
    context: sequelizeInstance.getQueryInterface(),
    storage: new SequelizeStorage({
      sequelize: sequelizeInstance,
      tableName: 'SequelizeMeta'
    }),
    logger: {
      info: (msg) => logger.info('[migrator]', msg),
      warn: (msg) => logger.warn('[migrator]', msg),
      error: (msg) => logger.error('[migrator]', msg),
      debug: (msg) => logger.debug('[migrator]', msg)
    }
  });
};

/**
 * Applies pending migrations in order.
 * @param {Object} [options]
 * @param {string} [options.to] - Optional migration filename to migrate up to
 * @param {import('sequelize').Sequelize} [options.sequelizeInstance]
 */
const migrateUp = async ({ to, sequelizeInstance = sequelize } = {}) => {
  return withMigrationLock(sequelizeInstance, async () => {
    const migrator = createMigrator(sequelizeInstance);
    const applied = await migrator.up(to ? { to } : undefined);
    return applied.map((m) => m.name);
  });
};

/**
 * Rolls back the most recent migration (or down to a specific migration).
 * @param {Object} [options]
 * @param {string} [options.to] - Optional migration name to roll back to
 * @param {number} [options.step=1] - Number of migrations to roll back when `to` is omitted
 * @param {import('sequelize').Sequelize} [options.sequelizeInstance]
 */
const migrateDown = async ({ to, step = 1, sequelizeInstance = sequelize } = {}) => {
  return withMigrationLock(sequelizeInstance, async () => {
    const migrator = createMigrator(sequelizeInstance);
    const options = to ? { to } : { step };
    const reverted = await migrator.down(options);
    return reverted.map((m) => m.name);
  });
};

/**
 * Rolls back all applied migrations.
 * Blocked in production unless `force: true` is explicitly passed.
 *
 * @param {Object} [options]
 * @param {boolean} [options.force=false]
 * @param {import('sequelize').Sequelize} [options.sequelizeInstance]
 */
const migrateDownAll = async ({ force = false, sequelizeInstance = sequelize } = {}) => {
  if ((config.nodeEnv === 'production' || process.env.NODE_ENV === 'production') && !force) {
    throw new Error(
      'Refusing full migration rollback in production without explicit force flag'
    );
  }

  return withMigrationLock(sequelizeInstance, async () => {
    const migrator = createMigrator(sequelizeInstance);
    const reverted = await migrator.down({ to: 0 });
    return reverted.map((m) => m.name);
  });
};

/**
 * Returns executed and pending migration names.
 * @param {import('sequelize').Sequelize} [sequelizeInstance]
 */
const getMigrationStatus = async (sequelizeInstance = sequelize) => {
  const migrator = createMigrator(sequelizeInstance);
  const [executed, pending] = await Promise.all([
    migrator.executed(),
    migrator.pending()
  ]);

  return {
    executed: executed.map((m) => m.name),
    pending: pending.map((m) => m.name)
  };
};

module.exports = {
  MIGRATION_LOCK_NAME,
  createMigrator,
  migrateUp,
  migrateDown,
  migrateDownAll,
  getMigrationStatus
};
