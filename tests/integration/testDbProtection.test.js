/**
 * tests/integration/testDbProtection.test.js
 *
 * Test Database Protection — Integration & Guard Tests
 * Verifies that destructive database operations (sync({ force: true }), dropDatabase,
 * truncate) are strictly blocked unless connected to an explicitly verified test DB.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mongoose = require('mongoose');
const { sequelize } = require('../../src/models/mysql');
const {
  validateTestDbConfig,
  assertSafeTestMySQL,
  assertSafeTestMongo,
  getSafeSyncOptions
} = require('../../src/config/testSafety');

describe('Test Database Protection', () => {
  const validTestEnv = {
    NODE_ENV: 'test',
    TEST_DB_NAME: 'commercecore_test',
    TEST_MONGO_DB_NAME: 'commercecore_test',
    MYSQL_DATABASE: 'commercecore_test',
    MONGO_URI: 'mongodb://localhost:27017/commercecore_test'
  };

  it('should allow operations against a valid dedicated test database', async () => {
    const validated = validateTestDbConfig(validTestEnv);
    expect(validated).toEqual({
      testDbName: 'commercecore_test',
      expectedMongoDb: 'commercecore_test'
    });

    await expect(assertSafeTestMySQL(sequelize, process.env)).resolves.toBe(process.env.TEST_DB_NAME);
    expect(assertSafeTestMongo(mongoose.connection, process.env)).toBe(
      process.env.TEST_MONGO_DB_NAME || process.env.TEST_DB_NAME
    );

    const syncOptions = await getSafeSyncOptions('test', sequelize, process.env);
    expect(syncOptions).toEqual({ force: true });
  });

  it('should block when development database is used accidentally', async () => {
    expect(() => validateTestDbConfig({
      ...validTestEnv,
      MYSQL_DATABASE: 'commercecore'
    })).toThrow(/must exactly match TEST_DB_NAME/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      TEST_DB_NAME: 'commercecore',
      MYSQL_DATABASE: 'commercecore'
    })).toThrow(/Unsafe TEST_DB_NAME/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      MONGO_URI: 'mongodb://localhost:27017/commercecore'
    })).toThrow(/MONGO_URI database/i);

    const fakeDevSequelize = {
      config: { database: 'commercecore_test' },
      query: jest.fn().mockResolvedValue([[{ dbName: 'commercecore' }]])
    };
    await expect(assertSafeTestMySQL(fakeDevSequelize, validTestEnv))
      .rejects.toThrow(/live connected database/i);

    const fakeDevMongo = { db: { databaseName: 'commercecore' }, name: 'commercecore' };
    expect(() => assertSafeTestMongo(fakeDevMongo, validTestEnv))
      .toThrow(/live connected database/i);
  });

  it('should block when production database or NODE_ENV=production is used accidentally', async () => {
    expect(() => validateTestDbConfig({
      ...validTestEnv,
      NODE_ENV: 'production'
    })).toThrow(/NODE_ENV must be "test"/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      TEST_DB_NAME: 'defaultdb',
      MYSQL_DATABASE: 'defaultdb'
    })).toThrow(/Unsafe TEST_DB_NAME/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      TEST_DB_NAME: 'commercecore_prod',
      MYSQL_DATABASE: 'commercecore_prod'
    })).toThrow(/Unsafe TEST_DB_NAME/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      MONGO_URI: 'mongodb+srv://cluster0.example.net/production'
    })).toThrow(/MONGO_URI database/i);

    // force: true must NEVER be returned outside verified test mode
    await expect(getSafeSyncOptions('production', sequelize, validTestEnv)).resolves.toEqual({});
    await expect(getSafeSyncOptions('development', sequelize, validTestEnv)).resolves.toEqual({ alter: true });
    await expect(getSafeSyncOptions('production', sequelize, { ...validTestEnv, NODE_ENV: 'production' }))
      .resolves.toEqual({});
  });

  it('should block when TEST_DB_NAME is missing or empty', async () => {
    expect(() => validateTestDbConfig({
      NODE_ENV: 'test',
      MYSQL_DATABASE: 'commercecore_test',
      MONGO_URI: 'mongodb://localhost:27017/commercecore_test'
    })).toThrow(/Missing TEST_DB_NAME/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      TEST_DB_NAME: '   '
    })).toThrow(/Missing TEST_DB_NAME/i);

    await expect(getSafeSyncOptions('test', sequelize, {
      NODE_ENV: 'test',
      MYSQL_DATABASE: 'commercecore_test',
      MONGO_URI: 'mongodb://localhost:27017/commercecore_test'
    })).rejects.toThrow(/Missing TEST_DB_NAME/i);
  });

  it('should block incorrect environment configurations (mismatched DBs, missing Mongo DB name, wrong NODE_ENV)', async () => {
    expect(() => validateTestDbConfig({
      ...validTestEnv,
      NODE_ENV: 'development'
    })).toThrow(/NODE_ENV must be "test"/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      NODE_ENV: undefined
    })).toThrow(/NODE_ENV must be "test"/i);

    expect(() => validateTestDbConfig({
      ...validTestEnv,
      MONGO_URI: 'mongodb://localhost:27017/'
    })).toThrow(/MONGO_URI database/i);

    const mismatchedSequelize = {
      config: { database: 'other_db' },
      query: jest.fn().mockResolvedValue([[{ dbName: 'commercecore_test' }]])
    };
    await expect(assertSafeTestMySQL(mismatchedSequelize, validTestEnv))
      .rejects.toThrow(/Sequelize is configured for "other_db"/i);
  });

  it('should fail fast on startup in test mode without falling back to .env', () => {
    const configEntryPath = path.resolve(__dirname, '../../src/config/index.js');
    const result = spawnSync(
      process.execPath,
      ['-e', `require(${JSON.stringify(configEntryPath)})`],
      {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          TEST_DB_NAME: '',
          MYSQL_DATABASE: ''
        },
        encoding: 'utf8'
      }
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Invalid environment variables|Unsafe test environment configuration/i);
  });

  it('should exclude local .env and .env.test files in .gitignore', () => {
    const gitignore = fs.readFileSync(path.resolve(__dirname, '../../.gitignore'), 'utf8');
    const lines = gitignore.split(/\r?\n/).map((line) => line.trim());

    expect(lines).toContain('.env');
    expect(lines).toContain('.env.*');
    expect(lines).toContain('!.env.example');
  });
});
