const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { Op } = require('sequelize');
const config = require('../../config');
const AppError = require('../../core/AppError');
const { logger } = require('../../core/logger');
const { sequelize, User, RefreshToken } = require('../../models/mysql');

/**
 * Hash a token
 * @param {string} token 
 * @returns {string} Hashed token
 */
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Generate access token
 * @param {Object} user 
 * @returns {string} Access token
 */
const generateAccessToken = (user) => {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    config.jwt.accessSecret,
    { expiresIn: config.jwt.accessExpiry }
  );
};

/**
 * Generate refresh token
 * @returns {string} Refresh token
 */
const generateRefreshToken = () => crypto.randomBytes(40).toString('hex');

/**
 * Parse expiry string to milliseconds
 * @param {string} str 
 * @returns {number} Milliseconds
 */
const parseExpiry = (str) => {
  const match = str.match(/^(\d+)([smhd])$/);
  if (!match) return 7 * 24 * 60 * 60 * 1000; // default 7 days
  const val = parseInt(match[1], 10);
  const unit = match[2];
  let multiplier = 1000;
  if (unit === 'm') multiplier *= 60;
  else if (unit === 'h') multiplier *= 3600;
  else if (unit === 'd') multiplier *= 86400;
  return val * multiplier;
};

/**
 * Register a new user
 */
const register = async ({ name, email, password }) => {
  const existing = await User.findOne({
    where: { email },
    attributes: ['id']
  });
  if (existing) {
    throw new AppError('Email already registered', 409, 'DUPLICATE_EMAIL');
  }

  // Hash outside the DB transaction so bcrypt CPU work never holds a connection open
  const password_hash = await bcrypt.hash(password, 12);
  const accessTokenExpiryMs = parseExpiry(config.jwt.refreshExpiry);
  const expiresAt = new Date(Date.now() + accessTokenExpiryMs);
  const refreshToken = generateRefreshToken();
  const tokenHash = hashToken(refreshToken);

  const transaction = await sequelize.transaction();
  let user;

  try {
    user = await User.create({ name, email, password_hash }, { transaction });

    await RefreshToken.create({
      user_id: user.id,
      token_hash: tokenHash,
      expires_at: expiresAt
    }, { transaction });

    await transaction.commit();
  } catch (err) {
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        logger.error('Register transaction rollback failed', { error: rollbackErr.message });
      }
    }
    if (err.name === 'SequelizeUniqueConstraintError') {
      throw new AppError('Email already registered', 409, 'DUPLICATE_EMAIL');
    }
    throw err;
  }

  const accessToken = generateAccessToken(user);

  logger.info(`User registered: ${email}`);

  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    accessToken,
    refreshToken
  };
};

/**
 * Login a user
 */
const login = async ({ email, password }) => {
  const user = await User.findOne({
    where: { email },
    attributes: ['id', 'name', 'email', 'password_hash', 'role']
  });
  if (!user) {
    throw new AppError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
  }

  const isMatch = await bcrypt.compare(password, user.password_hash);
  if (!isMatch) {
    logger.warn(`Failed login attempt for: ${email}`);
    throw new AppError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
  }

  const accessToken = generateAccessToken(user);
  const refreshToken = generateRefreshToken();
  const tokenHash = hashToken(refreshToken);
  
  const expiryMs = parseExpiry(config.jwt.refreshExpiry);
  const expiresAt = new Date(Date.now() + expiryMs);

  await RefreshToken.create({
    user_id: user.id,
    token_hash: tokenHash,
    expires_at: expiresAt
  });

  logger.info(`User logged in: ${email}`);

  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    accessToken,
    refreshToken
  };
};

/**
 * Refresh tokens with MySQL transaction and row-level locking (SELECT ... FOR UPDATE)
 * so each refresh token can only be consumed once even under concurrent requests.
 */
const refreshToken = async (oldRefreshToken) => {
  if (!oldRefreshToken || typeof oldRefreshToken !== 'string') {
    throw new AppError('Invalid refresh token', 401, 'INVALID_REFRESH_TOKEN');
  }

  const tokenHash = hashToken(oldRefreshToken);
  const transaction = await sequelize.transaction();

  try {
    const tokenRecord = await RefreshToken.findOne({
      where: { token_hash: tokenHash },
      transaction,
      lock: transaction.LOCK.UPDATE
    });

    if (!tokenRecord) {
      throw new AppError('Invalid refresh token', 401, 'INVALID_REFRESH_TOKEN');
    }

    if (tokenRecord.used_at) {
      throw new AppError('Refresh token has already been used', 401, 'REFRESH_TOKEN_USED');
    }

    if (tokenRecord.revoked_at) {
      throw new AppError('Refresh token has been revoked', 401, 'REFRESH_TOKEN_REVOKED');
    }

    const now = new Date();
    if (tokenRecord.expires_at <= now) {
      throw new AppError('Refresh token expired', 401, 'REFRESH_TOKEN_EXPIRED');
    }

    const user = await User.findByPk(tokenRecord.user_id, {
      attributes: ['id', 'email', 'role'],
      transaction
    });
    if (!user) {
      throw new AppError('User not found', 401, 'INVALID_REFRESH_TOKEN');
    }

    // Conditionally consume the old token before issuing any replacement token
    const [affectedRows] = await RefreshToken.update(
      { used_at: now },
      {
        where: {
          id: tokenRecord.id,
          used_at: null,
          revoked_at: null,
          expires_at: { [Op.gt]: now }
        },
        transaction
      }
    );

    if (affectedRows !== 1) {
      throw new AppError('Refresh token has already been used', 401, 'REFRESH_TOKEN_USED');
    }

    const newAccessToken = generateAccessToken(user);
    const newRefreshToken = generateRefreshToken();
    const newTokenHash = hashToken(newRefreshToken);

    const expiryMs = parseExpiry(config.jwt.refreshExpiry);
    const expiresAt = new Date(Date.now() + expiryMs);

    await RefreshToken.create({
      user_id: user.id,
      token_hash: newTokenHash,
      expires_at: expiresAt
    }, { transaction });

    await transaction.commit();

    logger.info(`Refresh token rotated for user ${user.id}`);

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken
    };
  } catch (err) {
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        logger.error('Refresh token transaction rollback failed', { error: rollbackErr.message });
      }
    }
    throw err;
  }
};

/**
 * Logout a user by revoking the supplied refresh token (idempotent).
 */
const logout = async (token) => {
  if (!token || typeof token !== 'string') {
    return true;
  }

  const tokenHash = hashToken(token);
  await RefreshToken.update(
    { revoked_at: new Date() },
    { where: { token_hash: tokenHash, revoked_at: null } }
  );
  logger.info('User logged out');
  return true;
};

module.exports = {
  register,
  login,
  refreshToken,
  logout
};
