const { DataTypes } = require('sequelize');

/**
 * Defines the Order model.
 * @param {import('sequelize').Sequelize} sequelize
 * @returns {import('sequelize').ModelCtor<import('sequelize').Model>}
 */
module.exports = (sequelize) => {
  return sequelize.define('Order', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    user_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'users', key: 'id' } },
    status: { type: DataTypes.ENUM('pending', 'confirmed', 'paid', 'failed', 'shipped', 'delivered', 'cancelled', 'stock_sync_failed'), defaultValue: 'pending', allowNull: false },
    total_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, validate: { min: 0 } },
    idempotency_key: { type: DataTypes.STRING(255), allowNull: true },
    request_hash: { type: DataTypes.STRING(64), allowNull: true }
  }, {
    tableName: 'orders',
    timestamps: true,
    underscored: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    indexes: [
      {
        name: 'orders_user_id_idempotency_key_unique',
        unique: true,
        fields: ['user_id', 'idempotency_key']
      },
      {
        name: 'orders_user_id_created_at_idx',
        fields: ['user_id', 'created_at']
      },
      {
        name: 'orders_status_created_at_idx',
        fields: ['status', 'created_at']
      },
      {
        name: 'orders_created_at_idx',
        fields: ['created_at']
      }
    ]
  });
};
