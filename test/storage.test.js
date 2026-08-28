'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GarbageCollector } = require('../src/gc-worker');
const { createTestApp, request, createTenant } = require('./helpers');

test('对象上传、ETag 条件下载、版本覆盖和预签名下载有效', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const tenant = await createTenant(app);
  const headers = { 'X-API-Key': tenant.apiKey };
  const first = await request(app.baseUrl, 'PUT', '/v1/objects/media/hello.txt', Buffer.from('hello'), {
    ...headers,
    'Content-Type': 'text/plain'
  });
  assert.equal(first.response.status, 201);
  assert.equal(first.body.version, 1);
  assert.equal(first.body.size, 5);

  const read = await request(app.baseUrl, 'GET', '/v1/objects/media/hello.txt', undefined, headers);
  assert.equal(read.response.status, 200);
  assert.equal(read.text, 'hello');
  const notModified = await request(app.baseUrl, 'GET', '/v1/objects/media/hello.txt', undefined, {
    ...headers,
    'If-None-Match': first.body.etag
  });
  assert.equal(notModified.response.status, 304);

  const second = await request(app.baseUrl, 'PUT', '/v1/objects/media/hello.txt', Buffer.from('hello world'), headers);
  assert.equal(second.body.version, 2);
  const versions = await request(app.baseUrl, 'GET', '/v1/objects/media/versions?key=hello.txt', undefined, headers);
  assert.equal(versions.body.items.length, 2);

  const presigned = await request(app.baseUrl, 'POST', '/v1/presigned-downloads', {
    bucket: 'media',
    objectKey: 'hello.txt',
    expiresIn: 60
  }, headers);
  const downloaded = await request(app.baseUrl, 'GET', `/download?token=${encodeURIComponent(presigned.body.token)}`);
  assert.equal(downloaded.response.status, 200);
  assert.equal(downloaded.text, 'hello world');
});

test('软删除释放配额，并由垃圾回收 Worker 删除无引用 Blob', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const tenant = await createTenant(app);
  const headers = { 'X-API-Key': tenant.apiKey };
  const uploaded = await request(app.baseUrl, 'PUT', '/v1/objects/data/a.bin', Buffer.from('content'), headers);
  const blobHash = uploaded.body.etag.slice(1, -1);
  assert.equal(app.database.getBlob(blobHash).ref_count, 1);
  assert.equal((await request(app.baseUrl, 'GET', '/v1/tenant', undefined, headers)).body.usedBytes, 7);

  const deleted = await request(app.baseUrl, 'DELETE', '/v1/objects/data/a.bin', undefined, headers);
  assert.equal(deleted.response.status, 200);
  assert.equal((await request(app.baseUrl, 'GET', '/v1/tenant', undefined, headers)).body.usedBytes, 0);
  assert.equal((await request(app.baseUrl, 'GET', '/v1/objects/data/a.bin', undefined, headers)).response.status, 404);
  const collector = new GarbageCollector(app.database, app.storage, { owner: 'gc-test', batchSize: 10 });
  assert.equal(await collector.runOnce(), 0);
  assert.equal(app.database.getBlob(blobHash).ref_count, 0);
  const historical = await request(app.baseUrl, 'GET', '/v1/objects/data/a.bin?version=1', undefined, headers);
  assert.equal(historical.text, 'content');
});

test('无引用 Blob 会被垃圾回收 Worker 删除', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const blob = await app.storage.putBuffer(Buffer.from('orphan'));
  const now = new Date().toISOString();
  app.database.transaction(() => {
    app.database.ensureBlob(blob, now);
    app.database.db.prepare(`
      INSERT INTO gc_jobs (id, blob_hash, status, available_at, created_at)
      VALUES ('gc-1', ?, 'queued', ?, ?)
    `).run(blob.hash, now, now);
  });
  const collector = new GarbageCollector(app.database, app.storage, { owner: 'gc-test', batchSize: 10 });
  assert.equal(await collector.runOnce(), 1);
  assert.equal(app.database.getBlob(blob.hash), null);
});

test('租户配额不足时不会写入对象', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const tenant = await createTenant(app, '小配额租户', 1024);
  const result = await request(app.baseUrl, 'PUT', '/v1/objects/data/too-large', Buffer.alloc(2048), {
    'X-API-Key': tenant.apiKey
  });
  assert.equal(result.response.status, 409);
  const listed = await request(app.baseUrl, 'GET', '/v1/objects?bucket=data', undefined, {
    'X-API-Key': tenant.apiKey
  });
  assert.deepEqual(listed.body.items, []);
});

test('分片上传按顺序合并为对象，并拒绝不完整提交', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const tenant = await createTenant(app);
  const headers = { 'X-API-Key': tenant.apiKey };
  const upload = await request(app.baseUrl, 'POST', '/v1/uploads', {
    bucket: 'parts',
    objectKey: 'joined.txt',
    contentType: 'text/plain',
    totalParts: 2
  }, headers);
  assert.equal(upload.response.status, 201);
  const incomplete = await request(app.baseUrl, 'POST', `/v1/uploads/${upload.body.id}/complete`, undefined, headers);
  assert.equal(incomplete.response.status, 409);
  await request(app.baseUrl, 'PUT', `/v1/uploads/${upload.body.id}/parts/2`, Buffer.from(' world'), headers);
  await request(app.baseUrl, 'PUT', `/v1/uploads/${upload.body.id}/parts/1`, Buffer.from('hello'), headers);
  const complete = await request(app.baseUrl, 'POST', `/v1/uploads/${upload.body.id}/complete`, undefined, headers);
  assert.equal(complete.response.status, 201);
  const object = await request(app.baseUrl, 'GET', '/v1/objects/parts/joined.txt', undefined, headers);
  assert.equal(object.text, 'hello world');
});

test('不同租户不能读取彼此对象', async (t) => {
  const app = await createTestApp();
  t.after(() => app.close());
  const first = await createTenant(app, '租户 A');
  const second = await createTenant(app, '租户 B');
  await request(app.baseUrl, 'PUT', '/v1/objects/shared/secret.txt', Buffer.from('secret'), {
    'X-API-Key': first.apiKey
  });
  const hidden = await request(app.baseUrl, 'GET', '/v1/objects/shared/secret.txt', undefined, {
    'X-API-Key': second.apiKey
  });
  assert.equal(hidden.response.status, 404);
  const listed = await request(app.baseUrl, 'GET', '/v1/objects?bucket=shared', undefined, {
    'X-API-Key': second.apiKey
  });
  assert.deepEqual(listed.body.items, []);
});

test('租户限流返回 429', async (t) => {
  const app = await createTestApp({ rateLimitPerMinute: 1 });
  t.after(() => app.close());
  const tenant = await createTenant(app);
  const headers = { 'X-API-Key': tenant.apiKey };
  assert.equal((await request(app.baseUrl, 'GET', '/v1/tenant', undefined, headers)).response.status, 200);
  assert.equal((await request(app.baseUrl, 'GET', '/v1/tenant', undefined, headers)).response.status, 429);
});
