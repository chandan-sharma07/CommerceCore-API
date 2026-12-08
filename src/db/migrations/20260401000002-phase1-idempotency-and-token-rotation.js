'use strict';

const {
  tableExists,
  columnExists,
  getTableIndexes,
  indexExists
} = require('../helpers/schemaHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    // 1. Clean up duplicate email unique indexes left by legacy sync({ alter: true })
    const userIndexes = await getTableIndexes(queryInterface, 'users');
    const emailUniqueIndexes = userIndexes
      .filter((idx) => idx.Column_name === 'email' && idx.Non_unique === 0)
      .map((idx) => idx.Key_name);

    const uniqueNames = [...new Set(emailUniqueIndexes)];
    if (uniqueNames.length === 0) {
      await queryInterface.addIndex('users', ['email'], {
        name: 'users_email_unique',
        unique: true
      });
    } else if (uniqueNames.length > 1) {
      // Keep the canonical index ('users_email_unique' or 'email') and drop duplicates
      const keepName = uniqueNames.includes('users_email_unique')
        ? 'users_email_unique'
        : (uniqueNames.includes('email') ? 'email' : uniqueNames[0]);

      for (const name of uniqueNames) {
        if (name !== keepName) {
          await queryInterface.removeIndex('users', name);
        }
      }
    }

    // 2. Refresh tokens: add used_at, revoked_at, and unique index on token_hash
    if (!(await columnExists(queryInterface, 'refresh_tokens', 'used_at'))) {
      await queryInterface.addColumn('refresh_tokens', 'used_at', {
        type: Sequelize.DATE,
        allowNull: true,
        defaultValue: null
      });
    }

    if (!(await columnExists(queryInterface, 'refresh_tokens', 'revoked_at'))) {
      await queryInterface.addColumn('refresh_tokens', 'revoked_at', {
        type: Sequelize.DATE,
        allowNull: true,
        defaultValue: null
      });
    }

    const rtIndexes = await getTableIndexes(queryInterface, 'refresh_tokens');
    const hasTokenHashUnique = rtIndexes.some(
      (idx) => idx.Column_name === 'token_hash' && idx.Non_unique === 0
    );
    if (!hasTokenHashUnique) {
      await queryInterface.addIndex('refresh_tokens', ['token_hash'], {
        name: 'refresh_tokens_token_hash_unique',
        unique: true
      });
    }

    // 3. Orders: add request_hash, drop legacy global idempotency_key unique indexes,
    //    and enforce composite (user_id, idempotency_key) uniqueness
    if (!(await columnExists(queryInterface, 'orders', 'request_hash'))) {
      await queryInterface.addColumn('orders', 'request_hash', {
        type: Sequelize.STRING(64),
        allowNull: true
      });
    }

    const orderIndexes = await getTableIndexes(queryInterface, 'orders');
    const byKeyName = new Map();
    for (const idx of orderIndexes) {
      if (!byKeyName.has(idx.Key_name)) byKeyName.set(idx.Key_name, []);
      byKeyName.get(idx.Key_name).push(idx);
    }

    for (const [keyName, cols] of byKeyName.entries()) {
      const isSingleColIdempotencyUnique =
        cols.length === 1 &&
        cols[0].Column_name === 'idempotency_key' &&
        cols[0].Non_unique === 0;
      if (isSingleColIdempotencyUnique) {
        await queryInterface.removeIndex('orders', keyName);
      }
    }

    if (!(await indexExists(queryInterface, 'orders', 'orders_user_id_idempotency_key_unique'))) {
      await queryInterface.addIndex('orders', ['user_id', 'idempotency_key'], {
        name: 'orders_user_id_idempotency_key_unique',
        unique: true
      });
    }

    // 4. Payments: ensure unique constraint on order_id (1:1 order -> payment)
    const paymentIndexes = await getTableIndexes(queryInterface, 'payments');
    const hasUniqueOrderId = paymentIndexes.some(
      (idx) => idx.Column_name === 'order_id' && idx.Non_unique === 0
    );
    if (!hasUniqueOrderId) {
      await queryInterface.addIndex('payments', ['order_id'], {
        name: 'payments_order_id_unique',
        unique: true
      });
    }

    // 5. Create order_idempotency_keys table
    if (!(await tableExists(queryInterface, 'order_idempotency_keys'))) {
      await queryInterface.createTable('order_idempotency_keys', {
        id: {
          type: Sequelize.UUID,
          defaultValue: Sequelize.UUIDV4,
          primaryKey: true,
          allowNull: false
        },
        user_id: {
          type: Sequelize.UUID,
          allowNull: false,
          references: { model: 'users', key: 'id' },
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE'
        },
        idempotency_key: {
          type: Sequelize.STRING(255),
          allowNull: false
        },
        request_hash: {
          type: Sequelize.STRING(64),
          allowNull: false
        },
        status: {
          type: Sequelize.ENUM('processing', 'completed'),
          allowNull: false,
          defaultValue: 'processing'
        },
        order_id: {
          type: Sequelize.UUID,
          allowNull: true,
          references: { model: 'orders', key: 'id' },
          onDelete: 'SET NULL',
          onUpdate: 'CASCADE'
        },
        created_at: {
          type: Sequelize.DATE,
          allowNull: false
        },
        updated_at: {
          type: Sequelize.DATE,
          allowNull: false
        }
      });

      await queryInterface.addIndex('order_idempotency_keys', ['user_id', 'idempotency_key'], {
        name: 'order_idempotency_user_key_unique',
        unique: true
      });
    }

    // 6. Create stock_compensations table
    if (!(await tableExists(queryInterface, 'stock_compensations'))) {
      await queryInterface.createTable('stock_compensations', {
        id: {
          type: Sequelize.UUID,
          defaultValue: Sequelize.UUIDV4,
          primaryKey: true,
          allowNull: false
        },
        reservation_id: {
          type: Sequelize.UUID,
          allowNull: false
        },
        order_id: {
          type: Sequelize.UUID,
          allowNull: true,
          references: { model: 'orders', key: 'id' },
          onDelete: 'SET NULL',
          onUpdate: 'CASCADE'
        },
        user_id: {
          type: Sequelize.UUID,
          allowNull: false,
          references: { model: 'users', key: 'id' },
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE'
        },
        product_id: {
          type: Sequelize.STRING(24),
          allowNull: false
        },
        quantity: {
          type: Sequelize.INTEGER,
          allowNull: false
        },
        reason: {
          type: Sequelize.STRING(100),
          allowNull: false
        },
        status: {
          type: Sequelize.ENUM('pending', 'resolved', 'failed'),
          allowNull: false,
          defaultValue: 'pending'
        },
        attempts: {
          type: Sequelize.INTEGER,
          allowNull: false,
          defaultValue: 1
        },
        last_error: {
          type: Sequelize.TEXT,
          allowNull: true
        },
        resolved_at: {
          type: Sequelize.DATE,
          allowNull: true
        },
        created_at: {
          type: Sequelize.DATE,
          allowNull: false
        },
        updated_at: {
          type: Sequelize.DATE,
          allowNull: false
        }
      });

      await queryInterface.addIndex('stock_compensations', ['reservation_id', 'product_id'], {
        name: 'stock_compensations_reservation_product_unique',
        unique: true
      });
    }
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, 'stock_compensations')) {
      await queryInterface.dropTable('stock_compensations');
    }

    if (await tableExists(queryInterface, 'order_idempotency_keys')) {
      await queryInterface.dropTable('order_idempotency_keys');
    }

    if (await indexExists(queryInterface, 'payments', 'payments_order_id_unique')) {
      // Ensure FK index on order_id remains before dropping the unique index
      if (!(await indexExists(queryInterface, 'payments', 'order_id'))) {
        await queryInterface.addIndex('payments', ['order_id'], { name: 'order_id' });
      }
      await queryInterface.removeIndex('payments', 'payments_order_id_unique');
    }

    if (await indexExists(queryInterface, 'orders', 'orders_user_id_idempotency_key_unique')) {
      await queryInterface.removeIndex('orders', 'orders_user_id_idempotency_key_unique');
    }

    if (await columnExists(queryInterface, 'orders', 'request_hash')) {
      await queryInterface.removeColumn('orders', 'request_hash');
    }

    if (await indexExists(queryInterface, 'refresh_tokens', 'refresh_tokens_token_hash_unique')) {
      await queryInterface.removeIndex('refresh_tokens', 'refresh_tokens_token_hash_unique');
    }

    if (await columnExists(queryInterface, 'refresh_tokens', 'revoked_at')) {
      await queryInterface.removeColumn('refresh_tokens', 'revoked_at');
    }

    if (await columnExists(queryInterface, 'refresh_tokens', 'used_at')) {
      await queryInterface.removeColumn('refresh_tokens', 'used_at');
    }
  }
};
