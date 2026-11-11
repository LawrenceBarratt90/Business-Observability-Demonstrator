import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = 'http://127.0.0.1:8088/api/loadrunner-service';
const durationSeconds = Number(process.argv[2] || 600);
if (!Number.isFinite(durationSeconds) || durationSeconds < 120 || durationSeconds > 86400) throw new Error('Use a bounded soak duration between 120 and 86400 seconds');
const suite = `LocalSoak-${Date.now()}`;
const outputDirectory = path.join(root, 'logs', `local-canary-soak-${Date.now()}`);
await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
const ids = [];
const samples = [];
let report;
const started = Date.now();
async function request(endpoint, body) {
  const response = await fetch(base + '/' + endpoint, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (!response.ok) throw new Error(`Canary API ${endpoint} failed: HTTP ${response.status}`);
  return data;
}
try {
  const initial = await request('status');
  assert.equal(initial.durable, true);
  assert.equal(initial.activeTests, 0, 'Sustained test requires an idle canary');
  for (let index = 0; index < 100; index++) {
    const mode = index === 99 ? 'agentic' : 'manual';
    const journey = { companyName: 'Container Soak Canary', journeyType: `${suite}-${index}`, executionEngine: mode,
      executionBackend: `${mode}-pool`, additionalFields: { canaryMarker: suite, currency: 'GBP', orderTotal: 42.5 },
      steps: Array.from({ length: 6 }, (_, step) => ({ stepName: `SoakStep${step + 1}`,
        serviceName: `SoakStep${step + 1}${mode === 'agentic' ? '_AgenticAI' : 'Service'}`, category: 'Fulfilment', estimatedDuration: 1,
        description: 'Check that a synthetic GBP 42.50 order is positive and below a GBP 100 limit. Provide a concise JSON success result when valid.' })) };
    const load = await request('start', { journey, ratePerMinute: mode === 'agentic' ? 0.25 : 0.5, durationSeconds: durationSeconds + 300 });
    ids.push(load.loadTestId);
  }
  while (Date.now() - started < durationSeconds * 1000) {
    const status = await request('status');
    const tests = status.tests.filter(test => ids.includes(test.id));
    const errors = tests.reduce((total, test) => total + test.errors, 0);
    const uncertain = tests.reduce((total, test) => total + test.uncertain, 0);
    const sample = { capturedAt: new Date().toISOString(), elapsedSeconds: Math.round((Date.now() - started) / 1000),
      completed: tests.reduce((total, test) => total + test.success, 0), errors, uncertain,
      queued: tests.filter(test => test.queued).length, inFlight: tests.filter(test => test.inFlight).length,
      skipped: tests.reduce((total, test) => total + test.skipped, 0), schedulerFailures: status.runtime.failures,
      containers: execFileSync('docker', ['stats', '--no-stream', '--format', '{{json .}}',
        'bizobs-container-canary-manual-worker-1', 'bizobs-container-canary-agentic-worker-1', 'bizobs-container-canary-model-1',
        'bizobs-container-canary-scheduler-1', 'bizobs-container-canary-event-publisher-1', 'bizobs-container-canary-postgres-1',
        'bizobs-container-canary-collector-1'], { encoding: 'utf8', timeout: 15000 }).trim().split('\n').map(line => JSON.parse(line)) };
    samples.push(sample);
    await fs.writeFile(path.join(outputDirectory, 'progress.json'), JSON.stringify({ suite, sample }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ elapsedSeconds: sample.elapsedSeconds, completed: sample.completed, errors, uncertain,
      queued: sample.queued, skipped: sample.skipped }));
    if (errors || uncertain || status.runtime.failures) throw new Error('Sustained run observed errors, uncertain outcomes or scheduler failures');
    await new Promise(resolve => setTimeout(resolve, Math.min(20000, durationSeconds * 1000 - (Date.now() - started))));
  }
  const status = await request('status');
  const tests = status.tests.filter(test => ids.includes(test.id));
  assert.equal(tests.length, 100);
  assert.ok(tests.every(test => test.success >= 1), 'Every admitted journey must complete at least once');
  assert.equal(tests.reduce((total, test) => total + test.errors + test.uncertain, 0), 0);
  report = { success: true, capturedAt: new Date().toISOString(), suite, durationSeconds, mix: { manual: 99, agentic: 1 },
    ratesPerJourney: { manual: 0.5, agentic: 0.25 }, samples, tests,
    limitations: ['This local profile does not certify agentic-heavy rates or overnight operation.',
      'Resources are sampled; requested rates remain targets and skipped work is reported.'] };
} catch (error) {
  process.exitCode = 1;
  report = { success: false, suite, capturedAt: new Date().toISOString(), error: error.message, samples, admitted: ids.length };
} finally {
  const cleanupFailures = [];
  for (const id of ids) {
    try { await request('stop', { loadTestId: id }); }
    catch { cleanupFailures.push(id); }
  }
  report.cleanupFailures = cleanupFailures;
  if (cleanupFailures.length) process.exitCode = 1;
  await fs.writeFile(path.join(outputDirectory, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ outputDirectory, success: report.success, durationSeconds, error: report.error, cleanupFailures: cleanupFailures.length }));
}