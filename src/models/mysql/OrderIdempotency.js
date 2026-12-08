const { DataTypes } = require('sequelize');

/**
 * Defines the OrderIdempotency model for atomic user-scoped idempotency locking
 * and payload conflict detection.
 * @param {import('sequelize').Sequelize} sequelize
 * @returns {import('sequelize').ModelCtor<import('sequelize').Model>}
 */
module.exports = (sequelize) => {
  return sequelize.define('OrderIdempotency', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    user_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'users', key: 'id' }
    },
    idempotency_key: { type: DataTypes.STRING(255), allowNull: false, validate: { notEmpty: true } },
    request_hash: { type: DataTypes.STRING(64), allowNull: false, validate: { len: [64, 64] } },
    status: {
      type: DataTypes.ENUM('processing', 'completed'),
      allowNull: false,
      defaultValue: 'processing'
    },
    order_id: {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'orders', key: 'id' }
    }
  }, {
    tableName: 'order_idempotency_keys',
    timestamps: true,
    underscored: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    indexes: [
      {
        name: 'order_idempotency_user_key_unique',
        unique: true,
        fields: ['user_id', 'idempotency_key']
      },
      {
        name: 'order_idempotency_order_id_idx',
        fields: ['order_id']
      }
    ]
  });
};
