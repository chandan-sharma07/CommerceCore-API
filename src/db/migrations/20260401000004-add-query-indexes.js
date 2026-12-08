'use strict';

const { indexExists } = require('../helpers/schemaHelpers');

module.exports = {
  async up(queryInterface) {
    // Orders: user order history (WHERE user_id = ? ORDER BY created_at DESC)
    if (!(await indexExists(queryInterface, 'orders', 'orders_user_id_created_at_idx'))) {
      await queryInterface.addIndex('orders', ['user_id', 'created_at'], {
        name: 'orders_user_id_created_at_idx'
      });
    }

    // Orders: admin status filter + sort (WHERE status = ? ORDER BY created_at DESC)
    if (!(await indexExists(queryInterface, 'orders', 'orders_status_created_at_idx'))) {
      await queryInterface.addIndex('orders', ['status', 'created_at'], {
        name: 'orders_status_created_at_idx'
      });
    }

    // Orders: admin unfiltered newest-first listing (ORDER BY created_at DESC)
    if (!(await indexExists(queryInterface, 'orders', 'orders_created_at_idx'))) {
      await queryInterface.addIndex('orders', ['created_at'], {
        name: 'orders_created_at_idx'
      });
    }

    // OrderItems: product purchase verification join & product order lookups
    if (!(await indexExists(queryInterface, 'order_items', 'order_items_product_id_order_id_idx'))) {
      await queryInterface.addIndex('order_items', ['product_id', 'order_id'], {
        name: 'order_items_product_id_order_id_idx'
      });
    }

    // OrderIdempotency: FK lookup index on order_id
    if (!(await indexExists(queryInterface, 'order_idempotency_keys', 'order_idempotency_order_id_idx'))) {
      await queryInterface.addIndex('order_idempotency_keys', ['order_id'], {
        name: 'order_idempotency_order_id_idx'
      });
    }

    // StockCompensations: replace standalone status index with (status, created_at) for reconciliation polling
    if (!(await indexExists(queryInterface, 'stock_compensations', 'stock_compensations_status_created_at_idx'))) {
      await queryInterface.addIndex('stock_compensations', ['status', 'created_at'], {
        name: 'stock_compensations_status_created_at_idx'
      });
    }
    if (await indexExists(queryInterface, 'stock_compensations', 'stock_compensations_status_idx')) {
      await queryInterface.removeIndex('stock_compensations', 'stock_compensations_status_idx');
    }

    // StockCompensations: per-order pending check in reconciliation
    if (!(await indexExists(queryInterface, 'stock_compensations', 'stock_compensations_order_id_status_idx'))) {
      await queryInterface.addIndex('stock_compensations', ['order_id', 'status'], {
        name: 'stock_compensations_order_id_status_idx'
      });
    }
  },

  async down(queryInterface) {
    if (await indexExists(queryInterface, 'stock_compensations', 'stock_compensations_order_id_status_idx')) {
      if (!(await indexExists(queryInterface, 'stock_compensations', 'order_id'))) {
        await queryInterface.addIndex('stock_compensations', ['order_id'], { name: 'order_id' });
      }
      await queryInterface.removeIndex('stock_compensations', 'stock_compensations_order_id_status_idx');
    }

    if (await indexExists(queryInterface, 'stock_compensations', 'stock_compensations_status_created_at_idx')) {
      await queryInterface.removeIndex('stock_compensations', 'stock_compensations_status_created_at_idx');
    }

    if (await indexExists(queryInterface, 'order_idempotency_keys', 'order_idempotency_order_id_idx')) {
      if (!(await indexExists(queryInterface, 'order_idempotency_keys', 'order_id'))) {
        await queryInterface.addIndex('order_idempotency_keys', ['order_id'], { name: 'order_id' });
      }
      await queryInterface.removeIndex('order_idempotency_keys', 'order_idempotency_order_id_idx');
    }

    if (await indexExists(queryInterface, 'order_items', 'order_items_product_id_order_id_idx')) {
      await queryInterface.removeIndex('order_items', 'order_items_product_id_order_id_idx');
    }

    if (await indexExists(queryInterface, 'orders', 'orders_created_at_idx')) {
      await queryInterface.removeIndex('orders', 'orders_created_at_idx');
    }

    if (await indexExists(queryInterface, 'orders', 'orders_status_created_at_idx')) {
      await queryInterface.removeIndex('orders', 'orders_status_created_at_idx');
    }

    if (await indexExists(queryInterface, 'orders', 'orders_user_id_created_at_idx')) {
      // Guarantee an index on user_id remains to satisfy fk_orders_user_id before dropping composite
      if (!(await indexExists(queryInterface, 'orders', 'orders_user_id_idx')) &&
          !(await indexExists(queryInterface, 'orders', 'user_id'))) {
        await queryInterface.addIndex('orders', ['user_id'], { name: 'orders_user_id_idx' });
      }
      await queryInterface.removeIndex('orders', 'orders_user_id_created_at_idx');
    }
  }
};
