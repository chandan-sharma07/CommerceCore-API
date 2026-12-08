const config = require('../config');
const { dialectOptions, poolConfig } = require('../config/database');

const sharedConfig = {
  username: config.mysql.user,
  password: config.mysql.password,
  database: config.mysql.database,
  host: config.mysql.host,
  port: config.mysql.port,
  dialect: 'mysql',
  dialectOptions,
  pool: poolConfig,
  migrationStorageTableName: 'SequelizeMeta'
};

module.exports = {
  development: sharedConfig,
  test: sharedConfig,
  production: sharedConfig
};
