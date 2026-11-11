import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = 'http://127.0.0.1:8088/api/loadrunner-service';
const suite = `Capacity-${Date.now()}`;
const ids = [];
const started = Date.now();
const resourceSamples = [];
const outputDirectory = path.join(root, 'logs', `real-canary-capacity-${Date.now()}`);
await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });

async function request(endpoint, body) {
  const response = await fetch(`${base}/${endpoint}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Canary operation failed: ${response.status}`);
  return data;
}

let report;
try {
  const initial = await request('status');
  assert.equal(initial.durable, true, 'Capacity proof requires the isolated durable scheduler');
  assert.equal(initial.activeTests, 0, 'Do not run capacity proof over existing canary workloads');
  for (let index = 0; index < 100; index++) {
    const mode = index === 99 ? 'agentic' : 'manual';
    const journey = { companyName: 'Container Capacity Canary', journeyType: `${suite}-${index}`, executionEngine: mode,
      executionBackend: `${mode}-pool`, definitionVersion: crypto.randomUUID(),
      additionalFields: { canaryMarker: suite, currency: 'GBP', orderTotal: 42.5 },
      steps: Array.from({ length: 6 }, (_, stepIndex) => ({ stepName: `CapacityStep${stepIndex + 1}`,
        serviceName: `CapacityStep${stepIndex + 1}${mode === 'agentic' ? '_AgenticAI' : 'Service'}`,
        category: 'Fulfilment', estimatedDuration: 1,
        description: 'Check that a synthetic orderTotal of 42.50 GBP is positive and below a 100 GBP limit. Give a concise factual result, with success when both conditions hold.' })) };
    const result = await request('start', { journey, ratePerMinute: 0.001, durationSeconds: 900 });
    ids.push(result.loadTestId);
  }
  assert.equal((await request('status')).activeTests, 100);
  let status;
  let lastResource = 0;
  while (Date.now() - started < 720000) {
    status = await request('status');
    const tests = status.tests.filter(item => ids.includes(item.id));
    const completed = tests.reduce((total, item) => total + item.success, 0);
    const failed = tests.reduce((total, item) => total + item.errors, 0);
    const uncertain = tests.reduce((total, item) => total + item.uncertain, 0);
    if (Date.now() - lastResource >= 10000) {
      resourceSamples.push({ timestamp: new Date().toISOString(),
        docker: execFileSync('docker', ['stats', '--no-stream', '--format', '{{json .}}',
          'bizobs-container-canary-manual-worker-1', 'bizobs-container-canary-agentic-worker-1',
          'bizobs-container-canary-model-1', 'bizobs-container-canary-scheduler-1',
          'bizobs-container-canary-event-publisher-1', 'bizobs-container-canary-postgres-1',
          'bizobs-container-canary-collector-1'], { encoding: 'utf8', timeout: 15000 }).trim().split('\n').map(line => JSON.parse(line)),
        completed, failed, uncertain });
      lastResource = Date.now();
      console.log(JSON.stringify({ completed, failed, uncertain, active: tests.filter(item => item.inFlight).length,
        queued: tests.filter(item => item.queued).length, elapsedSeconds: Math.round((Date.now() - started) / 1000) }));
    }
    if (failed || uncertain) throw new Error(`Real capacity proof observed ${failed} failed and ${uncertain} uncertain runs`);
    if (completed === 100) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const tests = status.tests.filter(item => ids.includes(item.id));
  assert.equal(tests.reduce((total, item) => total + item.success, 0), 100, 'Real capacity proof did not finish within its bounded window');
  report = { suite, capturedAt: new Date().toISOString(), success: true, definitions: 100, realRuns: 100, stepsPerRun: 6,
    mix: { manual: 99, agentic: 1 }, elapsedSeconds: (Date.now() - started) / 1000, resourceSamples,
    tests, limitations: ['One finite run per definition at a very low scheduled rate; not a sustained-rate or overnight soak certification.',
      '99 manual / 1 real agentic is not proof of 50/50 or agentic-heavy throughput.',
      'Resource samples are sampled, not continuous peak metrics.'] };
} catch (error) {
  report = { suite, capturedAt: new Date().toISOString(), success: false, admitted: ids.length,
    elapsedSeconds: (Date.now() - started) / 1000, error: error.message, resourceSamples };
  process.exitCode = 1;
} finally {
  const cleanupFailures = [];
  for (const id of ids) {
    try { await request('stop', { loadTestId: id }); }
    catch { cleanupFailures.push(id); }
  }
  if (cleanupFailures.length) { report.cleanupFailures = cleanupFailures; process.exitCode = 1; }
  await fs.writeFile(path.join(outputDirectory, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ outputDirectory, success: report.success, admitted: ids.length, realRuns: report.realRuns,
    mix: report.mix, elapsedSeconds: report.elapsedSeconds, error: report.error, cleanupFailures: cleanupFailures.length }));
}