'use strict';

const crypto = require('node:crypto');
const {
  randomToken,
  sha256,
  makeSignedToken,
  verifySignedToken
} = require('./crypto');

function requireObject(value, field = '请求体') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field}必须是对象`);
  }
  return value;
}

function requireString(value, field, max = 200) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field}不能为空`);
  const result = value.trim();
  if (result.length > max) throw new Error(`${field}长度不能超过 ${max}`);
  return result;
}

function requireBucket(value) {
  const bucket = requireString(value, '存储桶', 63).toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('存储桶名称格式无效');
  }
  return bucket;
}

function requireObjectKey(value) {
  const key = requireString(value, '对象键', 1024);
  if (key.includes('\0') || key.startsWith('/') || key.endsWith('/')) {
    throw new Error('对象键格式无效');
  }
  return key;
}

function statusError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

class ObjectStorageService {
  constructor(database, storage, config) {
    this.database = database;
    this.storage = storage;
    this.config = config;
  }

  createTenant(input) {
    requireObject(input);
    const name = requireString(input.name, '租户名称', 100);
    const apiKey = randomToken('obj_');
    const tenant = {
      id: crypto.randomUUID(),
      name,
      apiKeyHash: sha256(apiKey),
      quotaBytes: input.quotaBytes === undefined
        ? this.config.tenantQuotaBytes
        : this.positiveInt(input.quotaBytes, '配额', 1024, 10 * 1024 * 1024 * 1024),
      createdAt: new Date().toISOString()
    };
    this.database.createTenant(tenant);
    return {
      id: tenant.id,
      name: tenant.name,
      quotaBytes: tenant.quotaBytes,
      apiKey,
      createdAt: tenant.createdAt
    };
  }

  authenticate(apiKey) {
    return apiKey ? this.database.findTenantByHash(sha256(apiKey)) : null;
  }

  positiveInt(value, field, min, max) {
    const result = Number(value);
    if (!Number.isInteger(result) || result < min || result > max) {
      throw new Error(`${field}必须是 ${min} 到 ${max} 之间的整数`);
    }
    return result;
  }

  normalizePath(bucket, objectKey) {
    return {
      bucket: requireBucket(bucket),
      objectKey: requireObjectKey(objectKey)
    };
  }

  ensureQuota(tenant, delta) {
    if (tenant.used_bytes + delta > tenant.quota_bytes) {
      throw statusError('租户存储配额不足', 409);
    }
    if (tenant.used_bytes + delta < 0) {
      throw new Error('租户已用空间计算异常');
    }
  }

  async putObject(tenant, bucket, objectKey, body, contentType = 'application/octet-stream', actor = 'api') {
    const target = this.normalizePath(bucket, objectKey);
    if (body.length > this.config.maxObjectBytes) throw statusError('对象过大', 413);
    const type = requireString(contentType, 'Content-Type', 200);
    const blob = await this.storage.putBuffer(body);
    const now = new Date().toISOString();
    const result = this.database.transaction(() => {
      const currentTenant = this.database.getTenant(tenant.id);
      const previous = this.database.getCurrentObject(tenant.id, target.bucket, target.objectKey);
      this.ensureQuota(currentTenant, body.length - (previous && !previous.deleted ? previous.size : 0));
      const version = this.database.nextObjectVersion(tenant.id, target.bucket, target.objectKey);
      const object = {
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        bucket: target.bucket,
        objectKey: target.objectKey,
        version,
        blobHash: blob.hash,
        size: blob.size,
        contentType: type,
        etag: `"${blob.hash}"`,
        deleted: false
      };
      this.database.saveObjectVersion(object, previous && !previous.deleted ? previous : null, now);
      this.database.db.prepare(`
        UPDATE tenants SET used_bytes = used_bytes + ? WHERE id = ?
      `).run(body.length - (previous && !previous.deleted ? previous.size : 0), tenant.id);
      this.audit(tenant.id, actor, 'put_object', `${target.bucket}/${target.objectKey}`, {
        version, size: body.length, etag: object.etag
      });
      return object;
    });
    return this.publicObject(result);
  }

  async getObject(tenantId, bucket, objectKey, version) {
    const target = this.normalizePath(bucket, objectKey);
    const object = version === undefined
      ? this.database.getCurrentObject(tenantId, target.bucket, target.objectKey)
      : this.database.getObjectVersion(tenantId, target.bucket, target.objectKey, this.positiveInt(version, '版本', 1, 1000000));
    if (!object || object.deleted || !object.blob_hash) throw statusError('对象不存在', 404);
    const body = await this.storage.read(object.blob_hash);
    return { metadata: this.publicObject(object), body };
  }

  listObjects(tenantId, bucket, prefix, limit = 100) {
    return this.database.listObjects(tenantId, requireBucket(bucket), prefix || '', Math.min(Math.max(Number(limit) || 100, 1), 1000));
  }

  listVersions(tenantId, bucket, objectKey, limit = 50) {
    const target = this.normalizePath(bucket, objectKey);
    return this.database.db.prepare(`
      SELECT version, size, content_type, etag, deleted, created_at
      FROM object_versions
      WHERE tenant_id = ? AND bucket = ? AND object_key = ?
      ORDER BY version DESC LIMIT ?
    `).all(tenantId, target.bucket, target.objectKey, Math.min(Math.max(Number(limit) || 50, 1), 500));
  }

  deleteObject(tenant, bucket, objectKey, actor = 'api') {
    const target = this.normalizePath(bucket, objectKey);
    const now = new Date().toISOString();
    const result = this.database.transaction(() => {
      const current = this.database.getCurrentObject(tenant.id, target.bucket, target.objectKey);
      if (!current || current.deleted) throw statusError('对象不存在', 404);
      const version = this.database.nextObjectVersion(tenant.id, target.bucket, target.objectKey);
      const tombstone = {
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        bucket: target.bucket,
        objectKey: target.objectKey,
        version,
        contentType: current.content_type,
        etag: `"deleted-v${version}"`
      };
      this.database.saveTombstone(tombstone, current, now);
      this.database.db.prepare('UPDATE tenants SET used_bytes = used_bytes - ? WHERE id = ?')
        .run(current.size, tenant.id);
      this.audit(tenant.id, actor, 'delete_object', `${target.bucket}/${target.objectKey}`, { version });
      return { bucket: target.bucket, objectKey: target.objectKey, version, deleted: true };
    });
    return result;
  }

  createPresignedDownload(tenantId, bucket, objectKey, expiresIn = 300) {
    const target = this.normalizePath(bucket, objectKey);
    const current = this.database.getCurrentObject(tenantId, target.bucket, target.objectKey);
    if (!current || current.deleted) throw statusError('对象不存在', 404);
    const seconds = this.positiveInt(expiresIn, '有效期', 1, 86400);
    const payload = {
      tenantId,
      bucket: target.bucket,
      objectKey: target.objectKey,
      version: current.version,
      expiresAt: Date.now() + seconds * 1000
    };
    return { token: makeSignedToken(payload, this.config.signingSecret), expiresAt: payload.expiresAt };
  }

  verifyDownloadToken(token) {
    const payload = verifySignedToken(token, this.config.signingSecret);
    if (!payload || payload.expiresAt <= Date.now()) throw statusError('下载令牌无效或已过期', 401);
    return payload;
  }

  createUpload(tenant, input, actor = 'api') {
    requireObject(input);
    const target = this.normalizePath(input.bucket, input.objectKey);
    const upload = {
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      bucket: target.bucket,
      objectKey: target.objectKey,
      contentType: input.contentType || 'application/octet-stream',
      totalParts: this.positiveInt(input.totalParts, '分片数量', 1, 10000),
      createdAt: new Date().toISOString()
    };
    const result = this.database.createUpload(upload);
    this.audit(tenant.id, actor, 'create_upload', upload.id, { bucket: upload.bucket, objectKey: upload.objectKey });
    return { id: result.id, bucket: result.bucket, objectKey: result.object_key, totalParts: result.total_parts };
  }

  async putPart(tenant, uploadId, partNumber, body) {
    const number = this.positiveInt(partNumber, '分片编号', 1, 10000);
    if (body.length > this.config.maxPartBytes) throw statusError('分片过大', 413);
    const upload = this.database.getUpload(tenant.id, uploadId);
    if (!upload || upload.status !== 'active') throw statusError('上传不存在或已完成', 404);
    if (number > upload.total_parts) throw new Error('分片编号超出总数');
    const part = await this.storage.writePart(uploadId, number, body);
    this.database.upsertPart({
      uploadId,
      partNumber: number,
      size: part.size,
      hash: part.hash,
      storagePath: part.storagePath,
      createdAt: new Date().toISOString()
    });
    return { uploadId, partNumber: number, size: body.length, etag: `"${part.hash}"` };
  }

  async completeUpload(tenant, uploadId, actor = 'api') {
    const upload = this.database.getUpload(tenant.id, uploadId);
    if (!upload || upload.status !== 'active') throw statusError('上传不存在或已完成', 404);
    if (upload.parts.length !== upload.total_parts) throw statusError('分片未上传完整', 409);
    const blob = await this.storage.assemble(uploadId, upload.parts);
    if (blob.size > this.config.maxObjectBytes) throw statusError('对象过大', 413);
    const now = new Date().toISOString();
    const object = this.database.transaction(() => {
      const currentTenant = this.database.getTenant(tenant.id);
      const previous = this.database.getCurrentObject(tenant.id, upload.bucket, upload.object_key);
      this.ensureQuota(currentTenant, blob.size - (previous && !previous.deleted ? previous.size : 0));
      const version = this.database.nextObjectVersion(tenant.id, upload.bucket, upload.object_key);
      const record = {
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        bucket: upload.bucket,
        objectKey: upload.object_key,
        version,
        blobHash: blob.hash,
        size: blob.size,
        contentType: upload.content_type,
        etag: `"${blob.hash}"`,
        deleted: false
      };
      this.database.saveObjectVersion(record, previous && !previous.deleted ? previous : null, now);
      this.database.completeUpload(uploadId, now);
      this.database.db.prepare('UPDATE tenants SET used_bytes = used_bytes + ? WHERE id = ?')
        .run(blob.size - (previous && !previous.deleted ? previous.size : 0), tenant.id);
      this.audit(tenant.id, actor, 'complete_upload', uploadId, { version, size: blob.size });
      return record;
    });
    await this.storage.removeUpload(uploadId);
    return this.publicObject(object);
  }

  publicObject(object) {
    return {
      id: object.id,
      bucket: object.bucket,
      objectKey: object.objectKey,
      version: object.version,
      size: object.size,
      contentType: object.contentType || object.content_type,
      etag: object.etag,
      createdAt: object.createdAt || object.created_at,
      updatedAt: object.updatedAt || object.updated_at
    };
  }

  audit(tenantId, actor, action, target, detail) {
    this.database.insertAudit({
      id: crypto.randomUUID(),
      tenantId,
      actor,
      action,
      target,
      detailJson: JSON.stringify(detail),
      createdAt: new Date().toISOString()
    });
  }
}

module.exports = {
  ObjectStorageService,
  requireObject,
  requireString,
  requireBucket,
  requireObjectKey
};
