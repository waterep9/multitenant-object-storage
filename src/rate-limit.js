'use strict';

class FixedWindowRateLimiter {
  constructor(limit, windowMs = 60000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.windows = new Map();
  }

  check(subject) {
    const now = Date.now();
    let window = this.windows.get(subject);
    if (!window || window.expiresAt <= now) {
      window = { count: 0, expiresAt: now + this.windowMs };
      this.windows.set(subject, window);
    }
    window.count += 1;
    return {
      allowed: window.count <= this.limit,
      remaining: Math.max(this.limit - window.count, 0),
      retryAfterMs: Math.max(window.expiresAt - now, 0)
    };
  }
}

module.exports = { FixedWindowRateLimiter };
