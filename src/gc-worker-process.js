'use strict';

const { loadConfig } = require('./config');
const { ObjectDatabase } = require('./database');
const { BlobStorage } = require('./storage');
const { GarbageCollector } = require('./gc-worker');

async function main() {
  const config = loadConfig();
  const database = new ObjectDatabase(config.databasePath);
  const storage = new BlobStorage(config.storageRoot);
  const worker = new GarbageCollector(database, storage, {
    leaseMs: config.gcLeaseMs,
    graceMs: config.gcGraceMs,
    pollMs: config.gcPollMs
  });
  const shutdown = () => {
    worker.stop();
    database.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await worker.start();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
