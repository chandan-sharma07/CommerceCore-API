'use strict';

const {
  indexExists,
  getForeignKeysOnColumn,
  addCheckConstraintIfMissing,
  dropCheckConstraintIfExists
} = require('../helpers/schemaHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    // 1. Protect financial order history: restrict deleting a user who has orders
    const orderUserFks = await getForeignKeysOnColumn(queryInterface, 'orders', 'user_id');
    const needsRestrictFk =
      orderUserFks.length === 0 ||
      orderUserFks.some((fk) => fk.deleteRule !== 'RESTRICT');

    if (needsRestrictFk) {
      for (const fk of orderUserFks) {
        await queryInterface.removeConstraint('orders', fk.constraintName);
      }

      if (!(await indexExists(queryInterface, 'orders', 'orders_user_id_idx')) &&
          !(await indexExists(queryInterface, 'orders', 'user_id'))) {
        await queryInterface.addIndex('orders', ['user_id'], { name: 'orders_user_id_idx' });
      }

      await queryInterface.addConstraint('orders', {
        fields: ['user_id'],
        type: 'foreign key',
        name: 'fk_orders_user_id',
        references: { table: 'users', field: 'id' },
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE'
      });
    }

    // 2. Align payment provider column comment without altering data
    await queryInterface.changeColumn('payments', 'provider', {
      type: Sequelize.STRING(50),
      allowNull: true,
      comment: 'e.g. mock_demo (dev/test only)'
    });

    // 3. Enforce data integrity CHECK constraints at the MySQL layer
    await addCheckConstraintIfMissing(
      queryInterface,
      'users',
      'chk_users_name_non_empty',
      'CHAR_LENGTH(TRIM(name)) > 0'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'users',
      'chk_users_email_non_empty',
      'CHAR_LENGTH(TRIM(email)) > 0'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'orders',
      'chk_orders_total_amount_non_negative',
      'total_amount >= 0'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'order_items',
      'chk_order_items_quantity_positive',
      'quantity >= 1'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'order_items',
      'chk_order_items_price_non_negative',
      'price_at_purchase >= 0'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'order_idempotency_keys',
      'chk_order_idempotency_key_non_empty',
      'CHAR_LENGTH(TRIM(idempotency_key)) > 0'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'order_idempotency_keys',
      'chk_order_idempotency_request_hash_len',
      'CHAR_LENGTH(request_hash) = 64'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'stock_compensations',
      'chk_stock_compensations_quantity_positive',
      'quantity >= 1'
    );
    await addCheckConstraintIfMissing(
      queryInterface,
      'stock_compensations',
      'chk_stock_compensations_attempts_positive',
      'attempts >= 1'
    );
  },

  async down(queryInterface) {
    await dropCheckConstraintIfExists(queryInterface, 'stock_compensations', 'chk_stock_compensations_attempts_positive');
    await dropCheckConstraintIfExists(queryInterface, 'stock_compensations', 'chk_stock_compensations_quantity_positive');
    await dropCheckConstraintIfExists(queryInterface, 'order_idempotency_keys', 'chk_order_idempotency_request_hash_len');
    await dropCheckConstraintIfExists(queryInterface, 'order_idempotency_keys', 'chk_order_idempotency_key_non_empty');
    await dropCheckConstraintIfExists(queryInterface, 'order_items', 'chk_order_items_price_non_negative');
    await dropCheckConstraintIfExists(queryInterface, 'order_items', 'chk_order_items_quantity_positive');
    await dropCheckConstraintIfExists(queryInterface, 'orders', 'chk_orders_total_amount_non_negative');
    await dropCheckConstraintIfExists(queryInterface, 'users', 'chk_users_email_non_empty');
    await dropCheckConstraintIfExists(queryInterface, 'users', 'chk_users_name_non_empty');

    const orderUserFks = await getForeignKeysOnColumn(queryInterface, 'orders', 'user_id');
    for (const fk of orderUserFks) {
      if (fk.constraintName === 'fk_orders_user_id') {
        await queryInterface.removeConstraint('orders', 'fk_orders_user_id');
        await queryInterface.addConstraint('orders', {
          fields: ['user_id'],
          type: 'foreign key',
          name: 'orders_ibfk_1',
          references: { table: 'users', field: 'id' },
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE'
        });
      }
    }
  }
};
