'use strict';

/**
 * Low-level MySQL INFORMATION_SCHEMA introspection helpers so migrations remain
 * safe and idempotent across both fresh databases and pre-existing schemas.
 */

const getDatabaseName = async (queryInterface) => {
  const [rows] = await queryInterface.sequelize.query('SELECT DATABASE() AS dbName');
  return rows?.[0]?.dbName;
};

const tableExists = async (queryInterface, tableName) => {
  const dbName = await getDatabaseName(queryInterface);
  const [rows] = await queryInterface.sequelize.query(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = :dbName AND TABLE_NAME = :tableName`,
    { replacements: { dbName, tableName } }
  );
  return Number(rows?.[0]?.cnt || 0) > 0;
};

const columnExists = async (queryInterface, tableName, columnName) => {
  const dbName = await getDatabaseName(queryInterface);
  const [rows] = await queryInterface.sequelize.query(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = :dbName AND TABLE_NAME = :tableName AND COLUMN_NAME = :columnName`,
    { replacements: { dbName, tableName, columnName } }
  );
  return Number(rows?.[0]?.cnt || 0) > 0;
};

const getTableIndexes = async (queryInterface, tableName) => {
  const [rows] = await queryInterface.sequelize.query(`SHOW INDEX FROM \`${tableName}\``);
  return rows;
};

const indexExists = async (queryInterface, tableName, indexName) => {
  const indexes = await getTableIndexes(queryInterface, tableName);
  return indexes.some((idx) => idx.Key_name === indexName);
};

const constraintExists = async (queryInterface, tableName, constraintName) => {
  const dbName = await getDatabaseName(queryInterface);
  const [rows] = await queryInterface.sequelize.query(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = :dbName
       AND TABLE_NAME = :tableName
       AND CONSTRAINT_NAME = :constraintName`,
    { replacements: { dbName, tableName, constraintName } }
  );
  return Number(rows?.[0]?.cnt || 0) > 0;
};

const getForeignKeysOnColumn = async (queryInterface, tableName, columnName) => {
  const dbName = await getDatabaseName(queryInterface);
  const [rows] = await queryInterface.sequelize.query(
    `SELECT
       kcu.CONSTRAINT_NAME AS constraintName,
       kcu.REFERENCED_TABLE_NAME AS referencedTable,
       kcu.REFERENCED_COLUMN_NAME AS referencedColumn,
       rc.DELETE_RULE AS deleteRule,
       rc.UPDATE_RULE AS updateRule
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
     JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
       ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
      AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
      AND rc.TABLE_NAME = kcu.TABLE_NAME
     WHERE kcu.TABLE_SCHEMA = :dbName
       AND kcu.TABLE_NAME = :tableName
       AND kcu.COLUMN_NAME = :columnName
       AND kcu.REFERENCED_TABLE_NAME IS NOT NULL`,
    { replacements: { dbName, tableName, columnName } }
  );
  return rows;
};

const addCheckConstraintIfMissing = async (queryInterface, tableName, constraintName, expression) => {
  if (!(await constraintExists(queryInterface, tableName, constraintName))) {
    await queryInterface.sequelize.query(
      `ALTER TABLE \`${tableName}\` ADD CONSTRAINT \`${constraintName}\` CHECK (${expression})`
    );
  }
};

const dropCheckConstraintIfExists = async (queryInterface, tableName, constraintName) => {
  if (await constraintExists(queryInterface, tableName, constraintName)) {
    await queryInterface.sequelize.query(
      `ALTER TABLE \`${tableName}\` DROP CHECK \`${constraintName}\``
    );
  }
};

module.exports = {
  tableExists,
  columnExists,
  getTableIndexes,
  indexExists,
  constraintExists,
  getForeignKeysOnColumn,
  addCheckConstraintIfMissing,
  dropCheckConstraintIfExists
};
