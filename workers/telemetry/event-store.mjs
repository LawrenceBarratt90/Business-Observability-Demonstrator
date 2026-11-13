import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class EventOutbox {
  constructor(filename, { maxPending = 10000, maxPendingBytes = 100 * 1024 * 1024 } = {}) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(filename);
    fs.chmodSync(filename, 0o600);
    this.maxPending = maxPending;
    this.maxPendingBytes = maxPendingBytes;
    this.database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-8192;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL,
        traceparent TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS event_pending ON events(state, next_at);
      UPDATE events SET state='pending' WHERE state='inflight';`);
    // Undelivered count and size are tracked in memory. Rescanning the table on every put()
    // took ~13 s on a 200 MB outbox and blocked the publisher's only thread.
    const open = this.database.prepare("SELECT count(*) AS count,coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes FROM events WHERE state IN ('pending','inflight','failed')").get();
    this.openCount = open.count;
    this.openBytes = open.bytes;
  }

  put(event, traceparent) {
    if (typeof event.id !== 'string' || event.id.length > 200 || !event.id ||
        typeof event.source !== 'string' || !event.source || typeof event.type !== 'string' || !event.type || event.specversion !== '1.0') {
      throw new Error('A stable CloudEvent id, source, type and specversion are required');
    }
    const existing = this.database.prepare('SELECT source,type FROM events WHERE id=?').get(event.id);
    if (existing) {
      if (existing.source !== event.source || existing.type !== event.type) throw new Error('Event identity conflicts with an existing event');
      return { duplicate: true };
    }
    const body = JSON.stringify(event);
    const size = Buffer.byteLength(body);
    if (this.openCount >= this.maxPending || this.openBytes + size > this.maxPendingBytes) throw new Error('Event outbox capacity reached');
    this.database.prepare('INSERT INTO events(id,source,type,body,traceparent,created_at) VALUES(?,?,?,?,?,?)')
      .run(event.id, event.source, event.type, body, traceparent || null, Date.now());
    this.openCount += 1;
    this.openBytes += size;
    return { duplicate: false };
  }

  claim(now = Date.now()) {
    const event = this.database.prepare("SELECT * FROM events WHERE state='pending' AND next_at<=? ORDER BY created_at LIMIT 1").get(now);
    if (!event) return null;
    this.database.prepare("UPDATE events SET state='inflight',attempts=attempts+1 WHERE id=?").run(event.id);
    return { ...event, attempts: event.attempts + 1, event: JSON.parse(event.body) };
  }

  delivered(id) {
    const row = this.database.prepare('SELECT state,length(CAST(body AS BLOB)) AS size FROM events WHERE id=?').get(id);
    this.database.prepare("UPDATE events SET state='delivered',body='' WHERE id=?").run(id);
    if (row && row.state !== 'delivered') {
      this.openCount = Math.max(0, this.openCount - 1);
      this.openBytes = Math.max(0, this.openBytes - row.size);
    }
  }

  retry(id, attempts, permanent = false) {
    const state = permanent || attempts >= 8 ? 'failed' : 'pending';
    this.database.prepare('UPDATE events SET state=?,next_at=? WHERE id=?')
      .run(state, Date.now() + Math.min(60000, 1000 * 2 ** attempts), id);
  }

  prune(now = Date.now()) {
    this.database.prepare("DELETE FROM events WHERE state='delivered' AND created_at<?").run(now - 24 * 60 * 60 * 1000);
    // Permanently failed events are kept for a week for diagnosis, then dropped so they stop counting toward capacity.
    const stale = this.database.prepare("SELECT count(*) AS count,coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes FROM events WHERE state='failed' AND created_at<?")
      .get(now - 7 * 24 * 60 * 60 * 1000);
    if (stale.count) {
      this.database.prepare("DELETE FROM events WHERE state='failed' AND created_at<?").run(now - 7 * 24 * 60 * 60 * 1000);
      this.openCount = Math.max(0, this.openCount - stale.count);
      this.openBytes = Math.max(0, this.openBytes - stale.bytes);
    }
  }

  // Permanent failures in the last `windowMs`. retry() stamps next_at at failure time (plus backoff), so the
  // (state, next_at) index answers this without scanning the table.
  recentFailures(windowMs = 15 * 60 * 1000, now = Date.now()) {
    return this.database.prepare("SELECT count(*) AS count FROM events WHERE state='failed' AND next_at>?").get(now - windowMs).count;
  }

  stats() {
    return Object.fromEntries(this.database.prepare('SELECT state,count(*) AS count FROM events GROUP BY state').all()
      .map(row => [row.state, row.count]));
  }

  close() { this.database.close(); }
}