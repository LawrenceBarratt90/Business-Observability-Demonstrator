import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SchedulerStore } from './store.js';
import { createSchedulerRuntime } from './runtime.js';
import { createDispatchTelemetry } from './telemetry.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';

test('durable runtime checkpoints ordered steps and never replays an uncertain call', async context => {
  const schema = `runtime_test_${crypto.randomBytes(8).toString('hex')}`;
  const store = new SchedulerStore({ host: process.env.PGHOST || 'postgres', user: 'bizobs', database: 'bizobs',
    password: fs.readFileSync('/run/secrets/postgres-password', 'utf8').trim(), options: `-c search_path=${schema}` });
  await store.pool.query(`CREATE SCHEMA ${schema}`);
  await store.initialize();
  let complete;
  const reached = new Promise(resolve => { complete = resolve; });
  const calls = [];
  const exporter = new InMemorySpanExporter();
  const telemetry = createDispatchTelemetry({ exporter, immediate: true });
  const execute = async (journey, options) => {
    calls.push({ step: journey.steps[0].stepName, offset: options.stepOffset, previous: options.priorResults,
      headers: options.incomingHeaders, traceDispatch: options.traceDispatch, forwardSteps: options.forwardSteps,
      allSteps: options.allSteps });
    if (calls.length === 2) complete();
    return { success: true, steps: [{ status: 'success', result: { decision: 'approved' } }],
      additionalFields: { currency: 'GBP' }, traceContext: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' } };
  };
  const runtime = createSchedulerRuntime({ store, workers: { manual: { forwardSteps: true } }, execute: { manual: execute, agentic: execute }, tickMillis: 20, telemetry });
  context.after(async () => { await runtime.close(); await telemetry.shutdown(); await store.pool.query(`DROP SCHEMA ${schema} CASCADE`); await store.close(); });
  await store.start({ journey: { companyName: 'RuntimeCanary', journeyType: 'Ordered', executionEngine: 'manual', executionBackend: 'manual-pool',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] }, ratePerMinute: 1 });
  await reached;
  await runtime.close();
  assert.deepEqual(calls.map(call => call.offset), [0, 1]);
  assert.equal(calls[1].previous.First.result.decision, 'approved');
  assert.match(calls[0].headers.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
  assert.equal(calls[0].traceDispatch, telemetry.dispatch);
  assert.equal(calls[1].forwardSteps, true);
  assert.equal(calls[1].allSteps[0].stepName, 'First');
  assert.equal(calls[1].headers.traceparent, '00-11111111111111111111111111111111-2222222222222222-01');
  await telemetry.flush();
  const root = exporter.getFinishedSpans().find(span => span.name === 'journey.execute');
  assert.equal(root.kind, 4);
  assert.equal(root.parentSpanContext, undefined);
  assert.equal(calls[0].headers.traceparent.split('-')[1], root.spanContext().traceId);
  assert.equal((await store.status()).tests[0].success, 1);
  const failedJourney = { companyName: 'RuntimeCanary', journeyType: 'Unknown', executionEngine: 'manual', executionBackend: 'manual-pool',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }] };
  await store.stop();
  await store.start({ journey: failedJourney, ratePerMinute: 1 });
  await store.tick();
  const run = await store.claim('manual', 'failed-owner');
  await store.finish(run, 'uncertain');
  await store.pool.query('UPDATE journeys SET next_at=clock_timestamp()');
  assert.equal((await store.tick()).length, 0);
  assert.equal((await store.status()).tests[0].uncertain, 1);
  assert.equal(await store.resolveUncertain(run.id, 'cancel'), true);
  await store.pool.query('UPDATE journeys SET next_at=clock_timestamp()');
  assert.equal((await store.tick()).length, 1);
});

test('durable runtime passes the bounded agentic model timeout to each step', async context => {
  const schema = `runtime_agentic_timeout_${crypto.randomBytes(8).toString('hex')}`;
  const store = new SchedulerStore({ host: process.env.PGHOST || 'postgres', user: 'bizobs', database: 'bizobs',
    password: fs.readFileSync('/run/secrets/postgres-password', 'utf8').trim(), options: `-c search_path=${schema}` });
  await store.pool.query(`CREATE SCHEMA ${schema}`);
  await store.initialize();
  let complete;
  const called = new Promise(resolve => { complete = resolve; });
  let receivedTimeout;
  const execute = async (_journey, options) => {
    receivedTimeout = options.timeoutMs;
    complete();
    return { success: true, steps: [{ status: 'success' }] };
  };
  const runtime = createSchedulerRuntime({ store, workers: { agentic: {} }, agenticConcurrency: 1,
    agenticTimeoutMs: 420000, execute: { manual: execute, agentic: execute }, tickMillis: 20 });
  context.after(async () => { await runtime.close(); await store.pool.query(`DROP SCHEMA ${schema} CASCADE`); await store.close(); });
  await store.start({ journey: { companyName: 'RuntimeCanary', journeyType: 'SlowModel', executionEngine: 'agentic',
    executionBackend: 'agentic-pool', steps: [{ stepName: 'ModelStep', serviceName: 'ModelStepService' }] }, ratePerMinute: 1 });
  await called;
  await runtime.close();
  assert.equal(receivedTimeout, 420000);
  assert.equal((await store.status()).tests[0].success, 1);
});