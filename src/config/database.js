const { Sequelize } = require('sequelize');
const mongoose = require('mongoose');
const config = require('./index');
const { logger } = require('../core/logger');

const isLocalMySQLHost = ['localhost', '127.0.0.1', 'mysql'].includes(config.mysql.host);
const useSsl = config.mysql.ssl !== undefined
  ? config.mysql.ssl
  : (!isLocalMySQLHost && config.nodeEnv !== 'test');

const poolConfig = {
  max: config.mysql.pool.max,
  min: config.mysql.pool.min,
  acquire: config.mysql.pool.acquireMs,
  idle: config.mysql.pool.idleMs,
  evict: config.mysql.pool.evictMs
};

const dialectOptions = {
  connectTimeout: config.mysql.connectTimeoutMs,
  ...(useSsl ? {
    ssl: {
      require: true,
      rejectUnauthorized: false
    }
  } : {})
};

const sequelize = new Sequelize(config.mysql.database, config.mysql.user, config.mysql.password, {
  host: config.mysql.host,
  port: config.mysql.port,
  dialect: 'mysql',
  dialectOptions,
  pool: poolConfig,
  retry: {
    match: [
      /ETIMEDOUT/,
      /EHOSTUNREACH/,
      /ECONNRESET/,
      /ECONNREFUSED/,
      /SequelizeConnectionError/,
      /SequelizeConnectionRefusedError/,
      /SequelizeHostNotFoundError/,
      /SequelizeHostNotReachableError/,
      /SequelizeInvalidConnectionError/,
      /SequelizeConnectionTimedOutError/
    ],
    max: config.nodeEnv === 'test' ? 0 : 2
  },
  logging: (msg) => logger.debug(msg),
  define: {
    timestamps: true,
    underscored: true
  }
});

let mongoListenersAttached = false;

const attachMongoListeners = () => {
  if (mongoListenersAttached) return;
  mongoListenersAttached = true;

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error:', err);
  });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });

  mongoose.connection.on('reconnected', () => {
    logger.info('MongoDB reconnected');
  });
};

/**
 * Authenticates the MySQL connection pool.
 * Schema management is handled exclusively via version-controlled Sequelize migrations
 * (automatic `sequelize.sync()` is disabled to protect existing data).
 */
const connectMySQL = async () => {
  try {
    await sequelize.authenticate();
    logger.info(
      `MySQL connected (pool max=${poolConfig.max}, min=${poolConfig.min}, connectTimeout=${dialectOptions.connectTimeout}ms)`
    );
  } catch (error) {
    logger.error('MySQL connection error:', error);
    throw error;
  }
};

/**
 * Connects to the MongoDB database using Mongoose with explicit pool and timeout settings.
 */
const connectMongoDB = async () => {
  try {
    attachMongoListeners();

    await mongoose.connect(config.mongo.uri, {
      maxPoolSize: config.mongo.maxPoolSize,
      minPoolSize: config.mongo.minPoolSize,
      serverSelectionTimeoutMS: config.mongo.serverSelectionTimeoutMs,
      connectTimeoutMS: config.mongo.connectTimeoutMs,
      socketTimeoutMS: config.mongo.socketTimeoutMs
    });
    logger.info(
      `MongoDB connected (maxPoolSize=${config.mongo.maxPoolSize}, serverSelectionTimeout=${config.mongo.serverSelectionTimeoutMs}ms)`
    );
  } catch (error) {
    logger.error('MongoDB connection error:', error);
    throw error;
  }
};

/**
 * Safely closes the Sequelize MySQL connection pool.
 */
const closeMySQL = async () => {
  try {
    await sequelize.close();
    logger.info('MySQL connection pool closed');
  } catch (err) {
    logger.error('Error closing MySQL connection pool:', err.message);
  }
};

/**
 * Safely closes the Mongoose MongoDB connection if open.
 */
const closeMongoDB = async () => {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
      logger.info('MongoDB connection closed');
    }
  } catch (err) {
    logger.error('Error closing MongoDB connection:', err.message);
  }
};

module.exports = {
  sequelize,
  connectMySQL,
  connectMongoDB,
  closeMySQL,
  closeMongoDB,
  poolConfig,
  dialectOptions
};
