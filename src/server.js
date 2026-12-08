const config = require('./config');
const { logger } = require('./core/logger');
const { connectMySQL, connectMongoDB, closeMySQL, closeMongoDB } = require('./config/database');
const { connectRedis, redisClient } = require('./config/redis');
const app = require('./app');

let server;
let isShuttingDown = false;

async function startServer() {
  try {
    await connectMySQL();
    await connectMongoDB();
    await connectRedis();

    server = app.listen(config.port, () => {
      logger.info(`Server running on port ${config.port} in ${config.nodeEnv} mode`);
    });
  } catch (err) {
    logger.error('Failed to start server:', err);
    process.exit(1);
  }
}

// ── Graceful Shutdown ─────────────────────────────────────────
// Closes HTTP server first (stops accepting new requests), then drains
// all DB/cache connections before exiting. Force-kills after 10s if
// something hangs.
const shutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`${signal} received. Starting graceful shutdown...`);

  // Stop accepting new HTTP connections and wait for active requests to drain
  if (server) {
    await new Promise((resolve) => {
      server.close((err) => {
        if (err) {
          logger.error('Error closing HTTP server:', err.message);
        } else {
          logger.info('HTTP server closed');
        }
        resolve();
      });
    });
  }

  // Close all data connections after HTTP requests have drained
  await closeMySQL();
  await closeMongoDB();

  try {
    if (redisClient.status !== 'end') {
      await redisClient.quit();
      logger.info('Redis connection closed');
    }
  } catch (err) {
    logger.error('Error closing Redis:', err.message);
  }

  logger.info('All connections closed. Exiting.');
  process.exit(0);
};

// Force exit after 10s if graceful shutdown hangs
const forceExit = () => setTimeout(() => {
  logger.error('Graceful shutdown timed out. Forcing exit.');
  process.exit(1);
}, 10000).unref();

// ── Process Event Handlers ────────────────────────────────────

process.on('SIGTERM', () => { forceExit(); shutdown('SIGTERM'); });
process.on('SIGINT', () => { forceExit(); shutdown('SIGINT'); });

// Uncaught exceptions: log full stack via Winston, then graceful shutdown
process.on('uncaughtException', (err) => {
  logger.error('UNCAUGHT EXCEPTION — shutting down...', { error: err.message, stack: err.stack });
  forceExit();
  shutdown('UNCAUGHT_EXCEPTION');
});

// Unhandled promise rejections: log but don't crash
// (Node 15+ would crash by default — we override to log + continue)
process.on('unhandledRejection', (reason) => {
  logger.error('UNHANDLED REJECTION:', { reason: reason?.message || reason, stack: reason?.stack });
});

startServer();
