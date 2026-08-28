'use strict';

const http = require('node:http');
const { loadConfig } = require('./config');
const { ObjectDatabase } = require('./database');
const { BlobStorage } = require('./storage');
const { ObjectStorageService } = require('./service');
const { FixedWindowRateLimiter } = require('./rate-limit');
const { Metrics } = require('./metrics');
const { createApi } = require('./api');

function start() {
  const config = loadConfig();
  const database = new ObjectDatabase(config.databasePath);
  const storage = new BlobStorage(config.storageRoot);
  const service = new ObjectStorageService(database, storage, config);
  const metrics = new Metrics();
  const server = http.createServer(createApi({
    service,
    database,
    metrics,
    config,
    limiter: new FixedWindowRateLimiter(config.rateLimitPerMinute)
  }));
  server.listen(config.port, () => console.log(`object-api listening on ${config.port}`));
  const shutdown = () => server.close(() => {
    database.close();
    process.exit(0);
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { start };
