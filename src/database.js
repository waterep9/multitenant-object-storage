'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

class ObjectDatabase {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        api_key_hash TEXT NOT NULL UNIQUE,
        quota_bytes INTEGER NOT NULL,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        ref_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_referenced_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS object_versions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        object_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        blob_hash TEXT,
        size INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        etag TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (tenant_id, bucket, object_key, version),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        FOREIGN KEY (blob_hash) REFERENCES blobs(hash)
      );

      CREATE TABLE IF NOT EXISTS object_current (
        tenant_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        object_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        blob_hash TEXT,
        size INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        etag TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, bucket, object_key),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        FOREIGN KEY (blob_hash) REFERENCES blobs(hash)
      );

      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        object_key TEXT NOT NULL,
        content_type TEXT NOT NULL,
        total_parts INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS upload_parts (
        upload_id TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        size INTEGER NOT NULL,
        hash TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (upload_id, part_number),
        FOREIGN KEY (upload_id) REFERENCES uploads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS gc_jobs (
        id TEXT PRIMARY KEY,
        blob_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        available_at TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        deleted_at TEXT,
        last_error TEXT,
        FOREIGN KEY (blob_hash) REFERENCES blobs(hash) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_objects_list
      ON object_current(tenant_id, bucket, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gc_ready
      ON gc_jobs(status, available_at, lease_expires_at);
    `);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createTenant(tenant) {
    this.db.prepare(`
      INSERT INTO tenants (id, name, api_key_hash, quota_bytes, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(tenant.id, tenant.name, tenant.apiKeyHash, tenant.quotaBytes, tenant.createdAt);
    return this.getTenant(tenant.id);
  }

  getTenant(id) {
    return this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) || null;
  }

  findTenantByHash(hash) {
    return this.db.prepare('SELECT * FROM tenants WHERE api_key_hash = ?').get(hash) || null;
  }

  getBlob(hash) {
    return this.db.prepare('SELECT * FROM blobs WHERE hash = ?').get(hash) || null;
  }

  ensureBlob(blob, now) {
    this.db.prepare(`
      INSERT INTO blobs (hash, size, ref_count, created_at, last_referenced_at)
      VALUES (?, ?, 0, ?, ?)
      ON CONFLICT(hash) DO NOTHING
    `).run(blob.hash, blob.size, now, now);
  }

  addBlobReference(hash, now) {
    this.db.prepare(`
      UPDATE blobs SET ref_count = ref_count + 1, last_referenced_at = ?
      WHERE hash = ?
    `).run(now, hash);
  }

  removeBlobReference(hash, now) {
    this.db.prepare(`
      UPDATE blobs SET ref_count = MAX(ref_count - 1, 0), last_referenced_at = ?
      WHERE hash = ?
    `).run(now, hash);
    const blob = this.getBlob(hash);
    const historicalReferences = this.db.prepare(`
      SELECT COUNT(*) AS count FROM object_versions WHERE blob_hash = ?
    `).get(hash).count;
    if (blob && blob.ref_count === 0 && historicalReferences === 0) {
      try {
        this.db.prepare(`
          INSERT INTO gc_jobs (id, blob_hash, status, available_at, created_at)
          VALUES (?, ?, 'queued', ?, ?)
          ON CONFLICT(blob_hash) DO UPDATE SET
            status = CASE WHEN gc_jobs.status = 'done' THEN 'queued' ELSE gc_jobs.status END,
            available_at = excluded.available_at
        `).run(crypto.randomUUID(), hash, now, now);
      } catch (error) {
        if (error.code !== 'ERR_SQLITE_ERROR') throw error;
      }
    }
  }

  nextObjectVersion(tenantId, bucket, objectKey) {
    return this.db.prepare(`
      SELECT COALESCE(MAX(version), 0) + 1 AS version
      FROM object_versions
      WHERE tenant_id = ? AND bucket = ? AND object_key = ?
    `).get(tenantId, bucket, objectKey).version;
  }

  getCurrentObject(tenantId, bucket, objectKey) {
    return this.db.prepare(`
      SELECT * FROM object_current
      WHERE tenant_id = ? AND bucket = ? AND object_key = ?
    `).get(tenantId, bucket, objectKey) || null;
  }

  getObjectVersion(tenantId, bucket, objectKey, version) {
    return this.db.prepare(`
      SELECT * FROM object_versions
      WHERE tenant_id = ? AND bucket = ? AND object_key = ? AND version = ?
    `).get(tenantId, bucket, objectKey, version) || null;
  }

  listObjects(tenantId, bucket, prefix, limit) {
    const pattern = `${prefix || ''}%`;
    return this.db.prepare(`
      SELECT object_key, version, size, content_type, etag, updated_at
      FROM object_current
      WHERE tenant_id = ? AND bucket = ? AND deleted = 0 AND object_key LIKE ?
      ORDER BY object_key LIMIT ?
    `).all(tenantId, bucket, pattern, limit);
  }

  saveObjectVersion(object, previous, now) {
    this.ensureBlob({ hash: object.blobHash, size: object.size }, now);
    this.db.prepare(`
      INSERT INTO object_versions (
        id, tenant_id, bucket, object_key, version, blob_hash, size,
        content_type, etag, deleted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      object.id, object.tenantId, object.bucket, object.objectKey,
      object.version, object.blobHash, object.size, object.contentType,
      object.etag, object.deleted ? 1 : 0, now
    );
    this.db.prepare(`
      INSERT INTO object_current (
        tenant_id, bucket, object_key, version, blob_hash, size,
        content_type, etag, deleted, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, bucket, object_key) DO UPDATE SET
        version = excluded.version,
        blob_hash = excluded.blob_hash,
        size = excluded.size,
        content_type = excluded.content_type,
        etag = excluded.etag,
        deleted = excluded.deleted,
        updated_at = excluded.updated_at
    `).run(
      object.tenantId, object.bucket, object.objectKey, object.version,
      object.blobHash, object.size, object.contentType, object.etag,
      object.deleted ? 1 : 0, now
    );
    this.addBlobReference(object.blobHash, now);
    if (previous && previous.blob_hash) this.removeBlobReference(previous.blob_hash, now);
  }

  saveTombstone(object, previous, now) {
    this.db.prepare(`
      INSERT INTO object_versions (
        id, tenant_id, bucket, object_key, version, blob_hash, size,
        content_type, etag, deleted, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?, 1, ?)
    `).run(
      object.id, object.tenantId, object.bucket, object.objectKey,
      object.version, object.contentType, object.etag, now
    );
    this.db.prepare(`
      INSERT INTO object_current (
        tenant_id, bucket, object_key, version, blob_hash, size,
        content_type, etag, deleted, updated_at
      ) VALUES (?, ?, ?, ?, NULL, 0, ?, ?, 1, ?)
      ON CONFLICT(tenant_id, bucket, object_key) DO UPDATE SET
        version = excluded.version, blob_hash = NULL, size = 0,
        content_type = excluded.content_type, etag = excluded.etag,
        deleted = 1, updated_at = excluded.updated_at
    `).run(
      object.tenantId, object.bucket, object.objectKey, object.version,
      object.contentType, object.etag, now
    );
    if (previous && previous.blob_hash) this.removeBlobReference(previous.blob_hash, now);
  }

  createUpload(upload) {
    this.db.prepare(`
      INSERT INTO uploads (
        id, tenant_id, bucket, object_key, content_type, total_parts, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(upload.id, upload.tenantId, upload.bucket, upload.objectKey,
      upload.contentType, upload.totalParts, upload.createdAt);
    return this.getUpload(upload.tenantId, upload.id);
  }

  getUpload(tenantId, uploadId) {
    const upload = this.db.prepare(`
      SELECT * FROM uploads WHERE tenant_id = ? AND id = ?
    `).get(tenantId, uploadId);
    if (!upload) return null;
    return {
      ...upload,
      parts: this.db.prepare(`
        SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number
      `).all(uploadId)
    };
  }

  upsertPart(part) {
    this.db.prepare(`
      INSERT INTO upload_parts (upload_id, part_number, size, hash, storage_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(upload_id, part_number) DO UPDATE SET
        size = excluded.size, hash = excluded.hash,
        storage_path = excluded.storage_path, created_at = excluded.created_at
    `).run(part.uploadId, part.partNumber, part.size, part.hash, part.storagePath, part.createdAt);
  }

  completeUpload(uploadId, now) {
    this.db.prepare(`
      UPDATE uploads SET status = 'completed', completed_at = ?
      WHERE id = ? AND status = 'active'
    `).run(now, uploadId);
  }

  claimGcJobs(owner, limit, leaseExpiresAt, now) {
    return this.transaction(() => {
      const rows = this.db.prepare(`
        SELECT id FROM gc_jobs
        WHERE status = 'queued' AND available_at <= ?
          AND (lease_expires_at IS NULL OR lease_expires_at < ?)
        ORDER BY created_at LIMIT ?
      `).all(now, now, limit);
      const update = this.db.prepare(`
        UPDATE gc_jobs SET status = 'deleting', lease_owner = ?, lease_expires_at = ?
        WHERE id = ? AND status = 'queued'
      `);
      const ids = rows.filter((row) => update.run(owner, leaseExpiresAt, row.id).changes === 1).map((row) => row.id);
      if (ids.length === 0) return [];
      return this.db.prepare(`
        SELECT * FROM gc_jobs WHERE id IN (${ids.map(() => '?').join(',')})
      `).all(...ids);
    });
  }

  markGcDone(id, hash, now) {
    this.db.prepare(`
      DELETE FROM blobs WHERE hash = ? AND ref_count = 0
    `).run(hash);
    this.db.prepare(`
      UPDATE gc_jobs SET status = 'done', deleted_at = ?, lease_owner = NULL, lease_expires_at = NULL
      WHERE id = ?
    `).run(now, id);
  }

  markGcFailed(id, error, now) {
    this.db.prepare(`
      UPDATE gc_jobs SET status = 'queued', available_at = ?, last_error = ?,
        lease_owner = NULL, lease_expires_at = NULL
      WHERE id = ?
    `).run(now, error.slice(0, 500), id);
  }

  insertAudit(entry) {
    this.db.prepare(`
      INSERT INTO audit_log (
        id, tenant_id, actor, action, target, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.tenantId,
      entry.actor,
      entry.action,
      entry.target,
      entry.detailJson,
      entry.createdAt
    );
  }

  stats() {
    return {
      tenants: this.db.prepare('SELECT COUNT(*) AS count FROM tenants').get().count,
      objects: this.db.prepare('SELECT COUNT(*) AS count FROM object_current WHERE deleted = 0').get().count,
      object_versions: this.db.prepare('SELECT COUNT(*) AS count FROM object_versions').get().count,
      blobs: this.db.prepare('SELECT COUNT(*) AS count FROM blobs').get().count,
      gc_queued: this.db.prepare("SELECT COUNT(*) AS count FROM gc_jobs WHERE status = 'queued'").get().count,
      used_bytes: this.db.prepare('SELECT COALESCE(SUM(used_bytes), 0) AS count FROM tenants').get().count
    };
  }

  close() {
    this.db.close();
  }
}

module.exports = { ObjectDatabase };
