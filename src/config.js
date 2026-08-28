'use strict';

function numberEnv(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

function loadConfig() {
  return {
    port: numberEnv('PORT', 8800, 1, 65535),
    databasePath: process.env.DATABASE_PATH || 'data/objects.db',
    storageRoot: process.env.STORAGE_ROOT || 'data',
    adminToken: process.env.ADMIN_TOKEN || 'local-admin-token',
    signingSecret: process.env.SIGNING_SECRET || process.env.ADMIN_TOKEN || 'local-signing-secret',
    tenantQuotaBytes: numberEnv('TENANT_QUOTA_BYTES', 50 * 1024 * 1024, 1024, 10 * 1024 * 1024 * 1024),
    rateLimitPerMinute: numberEnv('RATE_LIMIT_PER_MINUTE', 600, 1, 100000),
    maxPayloadBytes: numberEnv('MAX_PAYLOAD_BYTES', 10 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    maxObjectBytes: numberEnv('MAX_OBJECT_BYTES', 50 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
    maxPartBytes: numberEnv('MAX_PART_BYTES', 10 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    gcPollMs: numberEnv('GC_POLL_MS', 1000, 50, 30000),
    gcLeaseMs: numberEnv('GC_LEASE_MS', 30000, 1000, 300000),
    gcGraceMs: numberEnv('GC_GRACE_MS', 60000, 0, 86400000)
  };
}

module.exports = { loadConfig };
