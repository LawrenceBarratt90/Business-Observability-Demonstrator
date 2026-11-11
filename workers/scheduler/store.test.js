import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SchedulerStore } from './store.js';

const config = { host: process.env.PGHOST || 'postgres', port: 5432, user: 'bizobs', database: 'bizobs',
  password: fs.readFileSync(process.env.PGPASSWORD_FILE || '/run/secrets/postgres-password', 'utf8').trim() };
const journey = { companyName: 'Durable Canary', journeyType: 'Owner Fencing', executionEngine: 'manual',
  executionBackend: 'manual-pool', steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }],
  additionalFields: { currency: 'GBP' } };

test('PostgreSQL preserves loads and fences competing owners, stops and expired leases', async context => {
  const schema = `canary_test_${crypto.randomBytes(8).toString('hex')}`;
  const testConfig = { ...config, options: `-c search_path=${schema}` };
  const store = new SchedulerStore(testConfig);
  await store.pool.query(`CREATE SCHEMA ${schema}`);
  context.after(async () => { await store.pool.query(`DROP SCHEMA ${schema} CASCADE`); await store.close(); });
  await store.initialize();
  const started = await store.start({ journey, ratePerMinute: 10 });
  assert.equal((await store.start({ journey, ratePerMinute: 10 })).alreadyActive, true);
  assert.equal((await store.status()).activeTests, 1);
  assert.equal((await store.tick()).length, 1);
  await store.pool.query('UPDATE journeys SET next_at=clock_timestamp()');
  assert.equal((await store.tick()).length, 0);
  const claims = await Promise.all([store.claim('manual', 'owner-a'), store.claim('manual', 'owner-b')]);
  assert.equal(claims.filter(Boolean).length, 1);
  const run = claims.find(Boolean);
  assert.equal(await store.renew(run), true);
  assert.equal(await store.checkpoint({ ...run, fence: String(Number(run.fence) + 1) },
    { nextStep: 1, previousResults: {}, fields: {}, traceHeaders: {} }), false);
  assert.equal(await store.checkpoint(run,
    { nextStep: 1, previousResults: { First: { status: 'success' } }, fields: { currency: 'GBP' }, traceHeaders: run.trace_headers }), true);
  assert.equal(await store.release(run), true);
  const resumed = await store.claim('manual', 'resumed-owner');
  assert.equal(resumed.id, run.id);
  assert.equal(resumed.next_step, 1);
  assert.equal(resumed.previous_results.First.status, 'success');
  assert.equal(await store.renew(run), false);
  assert.equal(await store.stop({ key: started.key }), 1);
  assert.equal(await store.renew(resumed), false);
  assert.equal(await store.checkpoint(resumed, { nextStep: 2, previousResults: {}, fields: {}, traceHeaders: {} }), false);
  assert.equal(await store.finish(resumed, 'cancelled'), true);
  assert.equal((await store.status()).activeTests, 0);
  await store.start({ journey, ratePerMinute: 10 });
  assert.equal((await store.status()).tests[0].success, 0);
  await store.tick();
  const expired = await store.claim('manual', 'owner-expired');
  await store.pool.query("UPDATE runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.id]);
  await store.tick();
  assert.equal(await store.renew(expired), false);
  assert.equal(await store.finish(expired, 'completed'), false);
  assert.equal((await store.status()).tests[0].uncertain, 1);
  assert.equal((await store.status()).tests[0].unexpectedFailures, 1);
  await store.pool.query('UPDATE journeys SET next_at=clock_timestamp()');
  assert.equal((await store.tick()).length, 0);
  await store.pool.query("UPDATE runs SET finished_at=clock_timestamp()-interval '16 minutes' WHERE id=$1", [expired.id]);
  await store.pool.query('UPDATE journeys SET next_at=clock_timestamp()');
  const recoveredRuns = await store.tick();
  assert.equal(recoveredRuns.length, 1);
  assert.notEqual(recoveredRuns[0], expired.id);
  const stale = (await store.pool.query('SELECT state,outcome->>\'resolution\' AS resolution,definition FROM runs WHERE id=$1', [expired.id])).rows[0];
  assert.equal(stale.state, 'cancelled');
  assert.equal(stale.resolution, 'stale_uncertain_auto_cancelled');
  assert.deepEqual(stale.definition, {});
  assert.equal((await store.status()).tests[0].uncertain, 0);
  const second = new SchedulerStore(testConfig);
  try { assert.equal((await second.status()).activeTests, 1); }
  finally { await second.close(); }
  await store.stop();
});