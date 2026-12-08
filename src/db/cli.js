'use strict';

const { sequelize, connectMySQL, closeMySQL } = require('../config/database');
const {
  migrateUp,
  migrateDown,
  migrateDownAll,
  getMigrationStatus
} = require('./migrator');

const parseCliArgs = (argv) => {
  const command = argv[2] || 'status';
  const flags = {
    to: undefined,
    step: 1,
    force: false
  };

  for (const arg of argv.slice(3)) {
    if (arg === '--force') {
      flags.force = true;
    } else if (arg.startsWith('--to=')) {
      flags.to = arg.slice('--to='.length);
    } else if (arg.startsWith('--step=')) {
      const parsed = Number.parseInt(arg.slice('--step='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        flags.step = parsed;
      }
    }
  }

  return { command, flags };
};

async function run() {
  const { command, flags } = parseCliArgs(process.argv);

  await connectMySQL();

  switch (command) {
    case 'up': {
      const applied = await migrateUp({ to: flags.to, sequelizeInstance: sequelize });
      if (applied.length === 0) {
        console.log('No pending migrations.');
      } else {
        console.log(`Applied ${applied.length} migration(s):`);
        applied.forEach((name) => console.log(`  + ${name}`));
      }
      break;
    }

    case 'down':
    case 'undo': {
      const reverted = await migrateDown({
        to: flags.to,
        step: flags.step,
        sequelizeInstance: sequelize
      });
      if (reverted.length === 0) {
        console.log('No executed migrations to roll back.');
      } else {
        console.log(`Rolled back ${reverted.length} migration(s):`);
        reverted.forEach((name) => console.log(`  - ${name}`));
      }
      break;
    }

    case 'undo:all':
    case 'down:all': {
      const reverted = await migrateDownAll({
        force: flags.force,
        sequelizeInstance: sequelize
      });
      if (reverted.length === 0) {
        console.log('No executed migrations to roll back.');
      } else {
        console.log(`Rolled back all ${reverted.length} migration(s):`);
        reverted.forEach((name) => console.log(`  - ${name}`));
      }
      break;
    }

    case 'status': {
      const { executed, pending } = await getMigrationStatus(sequelize);
      console.log(`Executed migrations (${executed.length}):`);
      executed.forEach((name) => console.log(`  [x] ${name}`));
      console.log(`Pending migrations (${pending.length}):`);
      pending.forEach((name) => console.log(`  [ ] ${name}`));
      break;
    }

    default:
      throw new Error(
        `Unknown migration command "${command}". Supported: up, down|undo, undo:all, status`
      );
  }
}

run()
  .catch((err) => {
    console.error('Migration command failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMySQL();
  });
