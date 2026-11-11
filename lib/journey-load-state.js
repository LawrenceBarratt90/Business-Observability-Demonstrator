import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export function journeyMemoryBudget() {
  const configuredMiB = Number(process.env.LOADRUNNER_MEMORY_BUDGET_MB || 0);
  if (configuredMiB > 0 && Number.isFinite(configuredMiB)) return configuredMiB * 1024 * 1024;
  try {
    const record = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\n').find(line => line.startsWith('0::'));
    const directory = path.join('/sys/fs/cgroup', record.slice(3));
    const maximum = Number(fs.readFileSync(path.join(directory, 'memory.max'), 'utf8').trim());
    if (Number.isFinite(maximum) && maximum > 0) return Math.floor(maximum * 0.85);
  } catch {}
  return Math.floor(os.freemem() * 0.7);
}

export function journeyLoadKey(journey) {
  return JSON.stringify([
    String(journey.companyName || 'Unknown').trim().toLowerCase(),
    String(journey.journeyType || journey.journeyName || 'journey').trim().toLowerCase(),
    String(journey.executionEngine || 'manual').trim().toLowerCase(),
  ]);
}

export class JourneyLoadStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = fs.existsSync(filePath)
      ? JSON.parse(fs.readFileSync(filePath, 'utf8')).loads
      : {};
    if (!this.entries || typeof this.entries !== 'object' || Array.isArray(this.entries)) {
      throw new Error('Invalid journey load registry');
    }
  }

  commit(entries) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify({ schemaVersion: 1, loads: entries }, null, 2), { mode: 0o600 });
    fs.renameSync(temporaryPath, this.filePath);
    this.entries = entries;
  }

  upsert(load) {
    const key = journeyLoadKey(load.journey);
    this.commit({ ...this.entries, [key]: { ...this.entries[key], ...structuredClone(load) } });
  }

  remove(key) {
    const entries = { ...this.entries };
    delete entries[key];
    this.commit(entries);
  }

  list(now = Date.now()) {
    return Object.values(this.entries)
      .filter(load => !load.endAt || load.endAt > now)
      .map(load => structuredClone(load));
  }
}

export class JourneyLoadCapacity {
  constructor({ manual = 16, agentic = 2 } = {}) {
    for (const limit of [manual, agentic]) {
      if (!Number.isInteger(limit) || limit < 1) throw new Error('Concurrency limits must be positive integers');
    }
    this.limits = { manual, agentic };
    this.active = { manual: 0, agentic: 0 };
    this.keys = new Set();
    this.pending = new Map();
    this.draining = false;
  }

  acquire(key, executionEngine) {
    const mode = executionEngine === 'agentic' ? 'agentic' : 'manual';
    if (this.keys.has(key) || this.active[mode] >= this.limits[mode]) return null;
    this.keys.add(key);
    this.active[mode]++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.keys.delete(key);
      this.active[mode]--;
      this.drain();
    };
  }

  enqueue(key, executionEngine, start) {
    if (this.keys.has(key) || this.pending.has(key)) return false;
    this.pending.set(key, { executionEngine, start });
    this.drain();
    return true;
  }

  cancel(key) {
    this.pending.delete(key);
  }

  drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const [key, { executionEngine, start }] of this.pending) {
        const release = this.acquire(key, executionEngine);
        if (!release) continue;
        this.pending.delete(key);
        try { start(release); } catch (error) { release(); throw error; }
      }
    } finally {
      this.draining = false;
    }
  }

  status() {
    const queued = { manual: 0, agentic: 0 };
    for (const { executionEngine } of this.pending.values()) queued[executionEngine === 'agentic' ? 'agentic' : 'manual']++;
    return { limits: { ...this.limits }, inFlight: { ...this.active }, queued };
  }
}