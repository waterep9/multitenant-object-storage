'use strict';

const { URL } = require('node:url');

function json(res, statusCode, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    ...headers
  });
  res.end(payload);
}

function text(res, statusCode, body, headers = {}) {
  const payload = Buffer.from(body);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
    ...headers
  });
  res.end(payload);
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error('请求体过大');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, maxBytes) {
  const body = await readBody(req, maxBytes);
  return body.length === 0 ? {} : JSON.parse(body.toString('utf8'));
}

function createApi({ service, database, limiter, metrics, config }) {
  return async function handler(req, res) {
    const started = Date.now();
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        text(res, 200, 'ok');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/metrics') {
        text(res, 200, metrics.render(database.stats()), {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8'
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/download') {
        const payload = service.verifyDownloadToken(url.searchParams.get('token'));
        const object = await service.getObject(payload.tenantId, payload.bucket, payload.objectKey, payload.version);
        res.writeHead(200, {
          'Content-Type': object.metadata.contentType,
          'Content-Length': object.body.length,
          ETag: object.metadata.etag,
          'Cache-Control': 'private, max-age=60'
        });
        res.end(object.body);
        return;
      }

      const isAdmin = url.pathname.startsWith('/admin/');
      const tenant = isAdmin ? null : service.authenticate(req.headers['x-api-key']);
      if (isAdmin) {
        if (req.headers.authorization !== `Bearer ${config.adminToken}`) {
          json(res, 401, { error: '未授权' });
          return;
        }
      } else {
        if (!tenant) {
          json(res, 401, { error: '无效的 API Key' });
          return;
        }
        const allowance = limiter.check(tenant.id);
        if (!allowance.allowed) {
          metrics.increment('object_rate_limited_total');
          json(res, 429, { error: '请求过于频繁' }, {
            'Retry-After': String(Math.ceil(allowance.retryAfterMs / 1000))
          });
          return;
        }
      }

      if (req.method === 'POST' && url.pathname === '/admin/tenants') {
        json(res, 201, service.createTenant(await readJson(req, config.maxPayloadBytes)));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/tenant') {
        const current = database.getTenant(tenant.id);
        json(res, 200, {
          id: current.id,
          name: current.name,
          quotaBytes: current.quota_bytes,
          usedBytes: current.used_bytes,
          availableBytes: current.quota_bytes - current.used_bytes
        });
        return;
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/v1/objects/')) {
        const [, , , bucket, ...keyParts] = url.pathname.split('/');
        const objectKey = keyParts.map(decodeURIComponent).join('/');
        const body = await readBody(req, config.maxObjectBytes);
        const metadata = await service.putObject(
          tenant,
          decodeURIComponent(bucket),
          objectKey,
          body,
          req.headers['content-type'] || 'application/octet-stream'
        );
        metrics.increment('objects_put_total');
        json(res, 201, metadata, { ETag: metadata.etag });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/objects') {
        json(res, 200, {
          items: service.listObjects(
            tenant.id,
            url.searchParams.get('bucket'),
            url.searchParams.get('prefix') || '',
            url.searchParams.get('limit')
          )
        });
        return;
      }
      const versionsMatch = url.pathname.match(/^\/v1\/objects\/([^/]+)\/versions$/);
      if (req.method === 'GET' && versionsMatch) {
        json(res, 200, {
          items: service.listVersions(
            tenant.id,
            decodeURIComponent(versionsMatch[1]),
            url.searchParams.get('key')
          )
        });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/objects/')) {
        const [, , , bucket, ...keyParts] = url.pathname.split('/');
        const result = await service.getObject(
          tenant.id,
          decodeURIComponent(bucket),
          keyParts.map(decodeURIComponent).join('/'),
          url.searchParams.get('version') || undefined
        );
        const ifNoneMatch = req.headers['if-none-match'];
        if (ifNoneMatch && ifNoneMatch === result.metadata.etag) {
          res.writeHead(304, { ETag: result.metadata.etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': result.metadata.contentType,
          'Content-Length': result.body.length,
          ETag: result.metadata.etag,
          'X-Object-Version': String(result.metadata.version)
        });
        res.end(result.body);
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/objects/')) {
        const [, , , bucket, ...keyParts] = url.pathname.split('/');
        const result = service.deleteObject(
          tenant,
          decodeURIComponent(bucket),
          keyParts.map(decodeURIComponent).join('/')
        );
        metrics.increment('objects_deleted_total');
        json(res, 200, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/presigned-downloads') {
        const body = await readJson(req, config.maxPayloadBytes);
        json(res, 201, service.createPresignedDownload(
          tenant.id,
          body.bucket,
          body.objectKey,
          body.expiresIn
        ));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/uploads') {
        json(res, 201, service.createUpload(tenant, await readJson(req, config.maxPayloadBytes)));
        return;
      }
      const partMatch = url.pathname.match(/^\/v1\/uploads\/([^/]+)\/parts\/([^/]+)$/);
      if (req.method === 'PUT' && partMatch) {
        const result = await service.putPart(
          tenant,
          decodeURIComponent(partMatch[1]),
          decodeURIComponent(partMatch[2]),
          await readBody(req, config.maxPartBytes)
        );
        json(res, 200, result, { ETag: result.etag });
        return;
      }
      const completeMatch = url.pathname.match(/^\/v1\/uploads\/([^/]+)\/complete$/);
      if (req.method === 'POST' && completeMatch) {
        json(res, 201, await service.completeUpload(tenant, decodeURIComponent(completeMatch[1])));
        return;
      }

      json(res, 404, { error: '未找到资源' });
    } catch (error) {
      json(res, error.statusCode || 400, { error: error.message });
    } finally {
      metrics.increment('object_http_requests_total');
      metrics.increment('object_http_request_duration_ms_total', Date.now() - started);
    }
  };
}

module.exports = { createApi };
