const { DataTypes } = require('sequelize');

/**
 * Defines the StockCompensation model for recording failed MongoDB stock
 * restorations so they can be safely reconciled without duplicate crediting.
 * @param {import('sequelize').Sequelize} sequelize
 * @returns {import('sequelize').ModelCtor<import('sequelize').Model>}
 */
module.exports = (sequelize) => {
  return sequelize.define('StockCompensation', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    reservation_id: { type: DataTypes.UUID, allowNull: false },
    order_id: {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'orders', key: 'id' }
    },
    user_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'users', key: 'id' }
    },
    product_id: { type: DataTypes.STRING(24), allowNull: false },
    quantity: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1 } },
    reason: { type: DataTypes.STRING(100), allowNull: false },
    status: {
      type: DataTypes.ENUM('pending', 'resolved', 'failed'),
      allowNull: false,
      defaultValue: 'pending'
    },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1, validate: { min: 1 } },
    last_error: { type: DataTypes.TEXT, allowNull: true },
    resolved_at: { type: DataTypes.DATE, allowNull: true }
  }, {
    tableName: 'stock_compensations',
    timestamps: true,
    underscored: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    indexes: [
      {
        name: 'stock_compensations_reservation_product_unique',
        unique: true,
        fields: ['reservation_id', 'product_id']
      },
      {
        name: 'stock_compensations_status_created_at_idx',
        fields: ['status', 'created_at']
      },
      {
        name: 'stock_compensations_order_id_status_idx',
        fields: ['order_id', 'status']
      }
    ]
  });
};
