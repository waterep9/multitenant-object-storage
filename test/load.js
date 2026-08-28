'use strict';

const { createTestApp, request, createTenant } = require('./helpers');

async function main() {
  const app = await createTestApp({ rateLimitPerMinute: 10000 });
  try {
    const tenant = await createTenant(app, '压测租户', 1024 * 1024);
    const total = 200;
    const concurrency = 20;
    let next = 0;
    let accepted = 0;
    const started = Date.now();
    async function worker() {
      while (true) {
        const index = next++;
        if (index >= total) return;
        const result = await request(
          app.baseUrl,
          'PUT',
          `/v1/objects/load/object-${index}`,
          Buffer.from(`payload-${index}`),
          { 'X-API-Key': tenant.apiKey }
        );
        if (result.response.status === 201) accepted += 1;
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    const elapsedMs = Date.now() - started;
    console.log(JSON.stringify({
      requests: total,
      concurrency,
      accepted,
      elapsedMs,
      requestsPerSecond: Math.round((total / elapsedMs) * 1000)
    }, null, 2));
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
