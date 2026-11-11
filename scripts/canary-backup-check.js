import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const container = 'bizobs-container-canary-postgres-1';
const suffix = crypto.randomBytes(8).toString('hex');
const database = `canary_restore_${suffix}`;
const remoteFile = `/tmp/canary-backup-${suffix}.dump`;
const directory = path.join(root, 'logs', `canary-backup-${Date.now()}`);
await fs.mkdir(directory, { recursive: true, mode: 0o700 });
const backup = path.join(directory, 'postgres.dump');
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
const query = 'SELECT (SELECT count(*) FROM journeys),(SELECT count(*) FROM runs),(SELECT count(*) FROM dispatch_outbox),(SELECT count(*) FROM journeys WHERE desired)';
let temporaryCreated = false;
try {
  const before = docker(['exec', container, 'psql', '-U', 'bizobs', '-d', 'bizobs', '-At', '-c', query]).trim();
  const desired = Number(before.split('|')[3]);
  assert.equal(desired, 0, 'Backup comparison requires an idle canary to avoid racing changes');
  docker(['exec', container, 'pg_dump', '-U', 'bizobs', '-d', 'bizobs', '-Fc', '-f', remoteFile]);
  docker(['cp', `${container}:${remoteFile}`, backup]);
  await fs.chmod(backup, 0o600);
  docker(['exec', container, 'createdb', '-U', 'bizobs', database]);
  temporaryCreated = true;
  docker(['exec', container, 'pg_restore', '-U', 'bizobs', '--no-owner', '--no-acl', '-d', database, remoteFile]);
  const restored = docker(['exec', container, 'psql', '-U', 'bizobs', '-d', database, '-At', '-c', query]).trim();
  assert.equal(restored, before, 'Restored canary counts differ');
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ success: true,
    capturedAt: new Date().toISOString(), counts: before.split('|').map(Number),
    fields: ['journeyDefinitions', 'runRecords', 'dispatchRecords', 'desiredLoads'],
    backup: 'postgres.dump', operationalDatabaseUnchanged: true }, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ success: true, directory, counts: before.split('|').map(Number), operationalDatabaseUnchanged: true }));
} finally {
  if (temporaryCreated) docker(['exec', container, 'dropdb', '-U', 'bizobs', database]);
  docker(['exec', container, 'rm', '-f', remoteFile]);
}