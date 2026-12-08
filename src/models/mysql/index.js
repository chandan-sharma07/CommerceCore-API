const { sequelize } = require('../../config/database');
const defineUser = require('./User');
const defineOrder = require('./Order');
const defineOrderItem = require('./OrderItem');
const definePayment = require('./Payment');
const defineRefreshToken = require('./RefreshToken');
const defineOrderIdempotency = require('./OrderIdempotency');
const defineStockCompensation = require('./StockCompensation');

const User = defineUser(sequelize);
const Order = defineOrder(sequelize);
const OrderItem = defineOrderItem(sequelize);
const Payment = definePayment(sequelize);
const RefreshToken = defineRefreshToken(sequelize);
const OrderIdempotency = defineOrderIdempotency(sequelize);
const StockCompensation = defineStockCompensation(sequelize);

User.hasMany(Order, { foreignKey: 'user_id', as: 'orders', onDelete: 'RESTRICT', onUpdate: 'CASCADE' });
Order.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

Order.hasMany(OrderItem, { foreignKey: 'order_id', as: 'items', onDelete: 'CASCADE', onUpdate: 'CASCADE' });
OrderItem.belongsTo(Order, { foreignKey: 'order_id', as: 'order' });

Order.hasOne(Payment, { foreignKey: 'order_id', as: 'payment', onDelete: 'CASCADE', onUpdate: 'CASCADE' });
Payment.belongsTo(Order, { foreignKey: 'order_id', as: 'order' });

User.hasMany(RefreshToken, { foreignKey: 'user_id', as: 'refreshTokens', onDelete: 'CASCADE', onUpdate: 'CASCADE' });
RefreshToken.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

User.hasMany(OrderIdempotency, { foreignKey: 'user_id', as: 'orderIdempotencyKeys', onDelete: 'CASCADE' });
OrderIdempotency.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

Order.hasOne(OrderIdempotency, { foreignKey: 'order_id', as: 'idempotencyRecord', onDelete: 'SET NULL' });
OrderIdempotency.belongsTo(Order, { foreignKey: 'order_id', as: 'order' });

Order.hasMany(StockCompensation, { foreignKey: 'order_id', as: 'stockCompensations', onDelete: 'SET NULL' });
StockCompensation.belongsTo(Order, { foreignKey: 'order_id', as: 'order' });

User.hasMany(StockCompensation, { foreignKey: 'user_id', as: 'stockCompensations', onDelete: 'CASCADE' });
StockCompensation.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

module.exports = {
  sequelize,
  User,
  Order,
  OrderItem,
  Payment,
  RefreshToken,
  OrderIdempotency,
  StockCompensation
};
