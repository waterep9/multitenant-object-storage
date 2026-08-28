'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { ObjectDatabase } = require('../src/database');
const { BlobStorage } = require('../src/storage');
const { ObjectStorageService } = require('../src/service');
const { FixedWindowRateLimiter } = require('../src/rate-limit');
const { Metrics } = require('../src/metrics');
const { createApi } = require('../src/api');

async function createTestApp(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'object-storage-'));
  const database = new ObjectDatabase(path.join(directory, 'objects.db'));
  const storage = new BlobStorage(path.join(directory, 'data'));
  const config = {
    adminToken: 'test-admin',
    signingSecret: 'test-signing-secret',
    tenantQuotaBytes: options.tenantQuotaBytes || 1024 * 1024,
    maxPayloadBytes: 2 * 1024 * 1024,
    maxObjectBytes: options.maxObjectBytes || 1024 * 1024,
    maxPartBytes: options.maxPartBytes || 1024 * 1024,
    rateLimitPerMinute: options.rateLimitPerMinute || 1000
  };
  const service = new ObjectStorageService(database, storage, config);
  const server = http.createServer(createApi({
    service,
    database,
    metrics: new Metrics(),
    config,
    limiter: new FixedWindowRateLimiter(config.rateLimitPerMinute)
  }));
  await new Promise((resolve) => server.listen(0, resolve));
  return {
    database,
    storage,
    service,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    directory,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

async function request(baseUrl, method, route, body, headers = {}) {
  const isBuffer = Buffer.isBuffer(body);
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body === undefined ? {} : isBuffer
        ? { 'Content-Type': 'application/octet-stream' }
        : { 'Content-Type': 'application/json' }),
      ...headers
    },
    body: body === undefined ? undefined : isBuffer ? body : JSON.stringify(body)
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = buffer.toString('utf8');
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : null; } catch {}
  return { response, body: parsed, buffer, text };
}

async function createTenant(app, name = '测试租户', quotaBytes) {
  const result = await request(app.baseUrl, 'POST', '/admin/tenants', {
    name,
    ...(quotaBytes === undefined ? {} : { quotaBytes })
  }, { Authorization: 'Bearer test-admin' });
  return result.body;
}

module.exports = { createTestApp, request, createTenant };
