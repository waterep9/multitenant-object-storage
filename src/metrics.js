'use strict';

class Metrics {
  constructor() {
    this.counters = new Map();
  }

  increment(name, value = 1) {
    this.counters.set(name, (this.counters.get(name) || 0) + value);
  }

  render(extra = {}) {
    const lines = [
      '# HELP object_storage_info Object storage information.',
      '# TYPE object_storage_info gauge',
      'object_storage_info{version="1"} 1'
    ];
    for (const [name, value] of this.counters) {
      lines.push(`# TYPE ${name} counter`, `${name} ${value}`);
    }
    for (const [name, value] of Object.entries(extra)) {
      lines.push(`# TYPE ${name} gauge`, `${name} ${value}`);
    }
    return `${lines.join('\n')}\n`;
  }
}

module.exports = { Metrics };
