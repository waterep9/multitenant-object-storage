'use strict';

class GarbageCollector {
  constructor(database, storage, options = {}) {
    this.database = database;
    this.storage = storage;
    this.owner = options.owner || process.env.WORKER_ID || `gc-${process.pid}`;
    this.batchSize = options.batchSize || 20;
    this.leaseMs = options.leaseMs || 30000;
    this.graceMs = options.graceMs || 0;
    this.pollMs = options.pollMs || 1000;
    this.running = false;
  }

  async runOnce() {
    const now = new Date().toISOString();
    const jobs = this.database.claimGcJobs(
      this.owner,
      this.batchSize,
      new Date(Date.now() + this.leaseMs).toISOString(),
      now
    );
    let completed = 0;
    for (const job of jobs) {
      try {
        if (this.graceMs > 0) {
          const age = Date.now() - Date.parse(job.created_at);
          if (age < this.graceMs) {
            this.database.markGcFailed(job.id, '等待回收宽限期', new Date(Date.now() + this.graceMs).toISOString());
            continue;
          }
        }
        const blob = this.database.getBlob(job.blob_hash);
        if (blob && blob.ref_count === 0) await this.storage.remove(job.blob_hash);
        this.database.markGcDone(job.id, job.blob_hash, new Date().toISOString());
        completed += 1;
      } catch (error) {
        this.database.markGcFailed(job.id, error.message, new Date().toISOString());
      }
    }
    return completed;
  }

  async start() {
    this.running = true;
    while (this.running) {
      const completed = await this.runOnce();
      if (completed === 0) await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
  }

  stop() {
    this.running = false;
  }
}

module.exports = { GarbageCollector };
