import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { matchesConfiguredBusinessFault, isValidatedModelRejection } from '../services/configured-business-fault.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = JSON.parse(await fs.readFile(path.join(root, '.canary-secrets', 'local-cutover.json'), 'utf8'));
const base = 'http://127.0.0.1:8088/api/loadrunner-service';
const suite = `Cutover Preflight ${Date.now()}`;
const copies = [];
const validOutcome = (copy, load) => load.success >= 1 || load.errors >= 1 &&
  (matchesConfiguredBusinessFault(copy.journey, load.lastFailure) || copy.journey.executionEngine === 'agentic' && isValidatedModelRejection(load.lastFailure));
const directory = path.join(root, 'logs', `local-load-preflight-${Date.now()}`);
await fs.mkdir(directory, { recursive: true, mode: 0o700 });
async function request(endpoint, body) {
  const response = await fetch(`${base}/${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (!response.ok) throw new Error(`Preflight API failed: HTTP ${response.status}`);
  return data;
}
let report;
try {
  const initial = await request('status');
  assert.equal(initial.durable, true);
  assert.equal(initial.activeTests, 0, 'Preflight requires an idle isolated canary');
  for (const load of stage.loads) {
    const journey = structuredClone(load.journey);
    journey.companyName = suite;
    const started = await request('start', { journey, ratePerMinute: 0.001, durationSeconds: 900 });
    copies.push({ id: started.loadTestId, journey, originalCompany: load.journey.companyName });
  }
  const deadline = Date.now() + 720000;
  let verified = false;
  while (Date.now() < deadline) {
    const status = await request('status');
    const results = copies.map(copy => ({ copy, load: status.tests.find(load => load.id === copy.id) }));
    assert.ok(results.every(item => item.load), 'Preflight load vanished');
    const bad = results.find(({ copy, load }) => load.uncertain || load.unexpectedFailures || load.errors && !validOutcome(copy, load));
    if (bad) throw new Error(`Actual-definition preflight found an unexpected failure in ${bad.copy.journey.journeyType}`);
    const complete = results.every(({ copy, load }) => validOutcome(copy, load));
    console.log(JSON.stringify({ verifiedLoads: results.filter(({ copy, load }) => validOutcome(copy, load)).length, totalLoads: copies.length }));
    if (complete) {
      report = { success: true, capturedAt: new Date().toISOString(), stagePreparedAt: stage.preparedAt,
        registryHash: stage.registryHash, results: results.map(({ copy, load }) => ({ journey: copy.journey.journeyType,
          mode: copy.journey.executionEngine, healthyCompleted: load.success >= 1,
          configuredFaultVerified: load.errors >= 1 && matchesConfiguredBusinessFault(copy.journey, load.lastFailure),
          validatedModelRejection: copy.journey.executionEngine === 'agentic' && isValidatedModelRejection(load.lastFailure),
          lastFailure: load.lastFailure })) };
      verified = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 10000));
  }
  if (!verified) throw new Error('Actual-definition preflight exceeded its bounded window');
} catch (error) {
  report = { success: false, capturedAt: new Date().toISOString(), error: error.message };
  process.exitCode = 1;
} finally {
  const cleanupFailures = [];
  for (const copy of copies) {
    try { await request('stop', { loadTestId: copy.id }); }
    catch { cleanupFailures.push(copy.id); }
  }
  report.cleanupFailures = cleanupFailures;
  if (cleanupFailures.length) { report.success = false; process.exitCode = 1; }
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  if (report.success) await fs.writeFile(path.join(root, '.canary-secrets', 'last-load-preflight.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ directory, ...report }));
}