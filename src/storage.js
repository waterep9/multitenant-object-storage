'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

class BlobStorage {
  constructor(root) {
    this.root = path.resolve(root);
    this.blobRoot = path.join(this.root, 'blobs');
    this.tmpRoot = path.join(this.root, 'tmp');
    fs.mkdirSync(this.blobRoot, { recursive: true });
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  blobPath(hash) {
    return path.join(this.blobRoot, hash.slice(0, 2), hash);
  }

  async putBuffer(buffer) {
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const finalPath = this.blobPath(hash);
    await fsp.mkdir(path.dirname(finalPath), { recursive: true });
    if (!fs.existsSync(finalPath)) {
      const tempPath = path.join(this.tmpRoot, `${crypto.randomUUID()}.tmp`);
      await fsp.writeFile(tempPath, buffer, { flag: 'wx' });
      try {
        await fsp.rename(tempPath, finalPath);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await fsp.unlink(tempPath).catch(() => {});
      }
    }
    return { hash, size: buffer.length, storagePath: finalPath };
  }

  async writePart(uploadId, partNumber, buffer) {
    const directory = path.join(this.tmpRoot, uploadId);
    await fsp.mkdir(directory, { recursive: true });
    const filePath = path.join(directory, `part-${partNumber}`);
    await fsp.writeFile(filePath, buffer);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    return { hash, size: buffer.length, storagePath: filePath };
  }

  async assemble(uploadId, parts) {
    const buffers = [];
    for (const part of parts) buffers.push(await fsp.readFile(part.storage_path));
    return this.putBuffer(Buffer.concat(buffers));
  }

  async read(hash) {
    return fsp.readFile(this.blobPath(hash));
  }

  async remove(hash) {
    await fsp.unlink(this.blobPath(hash)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async removeUpload(uploadId) {
    await fsp.rm(path.join(this.tmpRoot, uploadId), { recursive: true, force: true });
  }
}

module.exports = { BlobStorage };
