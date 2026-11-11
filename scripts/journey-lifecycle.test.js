import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { JourneyLoadStore, JourneyLoadCapacity, journeyLoadKey } from '../lib/journey-load-state.js';
import { summarizeLoads, parseProcessStat, percentile, cgroupWindow, summarizeTrace } from './container-baseline.js';
import { runtimeStatePath } from '../lib/runtime-state.js';
import { getServiceStateFilePath, persistServiceStateAtomic, loadServiceState } from '../lib/service-state.js';
import { createManualWorker } from '../workers/manual/server.js';
import { executeManualJourney, executeAgenticJourney, registerPooledJourney, shouldRegisterPooledJourney, prepareUiJourneyBaseline } from '../services/worker-execution.js';
import { createDispatchTelemetry } from '../workers/scheduler/telemetry.js';
import { createServiceTagSync } from '../services/service-tag-sync.js';
import { getRunningInventoryServices } from '../lib/normalizers.js';
import { inspectEventIngestResult, sendDynatraceEvent } from '../lib/dt-events.js';
import { buildPrimaryTagUpserts, buildObservedCallUpserts, assertPrimaryTagTenant, smartscapeTokenAuthorization, saveSmartscapeToken } from '../lib/primary-tag-upserts.js';

test('bizobs install prepares preflight before cutover and refuses to restage production', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-install-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const scripts = path.join(directory, 'scripts');
  const secrets = path.join(directory, '.canary-secrets');
  const model = path.join(directory, 'models');
  const log = path.join(directory, 'commands.log');
  for (const location of [bin, scripts, secrets, path.join(model, 'manifests/registry.ollama.ai/library/llama3.2')]) {
    fs.mkdirSync(location, { recursive: true });
  }
  fs.copyFileSync(new URL('../bizobs', import.meta.url), path.join(directory, 'bizobs'));
  fs.copyFileSync(new URL('./canary-compose.sh', import.meta.url), path.join(scripts, 'canary-compose.sh'));
  fs.copyFileSync(new URL('./configure-smartscape-token.sh', import.meta.url), path.join(scripts, 'configure-smartscape-token.sh'));
  fs.writeFileSync(path.join(secrets, 'manual-worker-token'), 'synthetic-test-token');
  fs.writeFileSync(path.join(secrets, 'dynatrace-smartscape-token'), 'dt0s16.synthetic-test');
  fs.writeFileSync(path.join(model, 'manifests/registry.ollama.ai/library/llama3.2/1b'), '{}');
  const fixture = (filename, body) => fs.writeFileSync(filename, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  fixture(path.join(bin, 'node'), 'if [[ "$1" == "--input-type=module" && "$*" == *"fetch("* ]]; then exit 1; fi\nif [[ "$1" == *local-container-migration.js ]]; then printf "secrets\\n" >> "$TEST_LOG"; fi');
  fixture(path.join(bin, 'docker'), 'printf "docker %s\\n" "$*" >> "$TEST_LOG"\nif [[ "$*" == "compose version --short" ]]; then printf "2.39.4\\n"; fi');
  fixture(path.join(bin, 'systemctl'), 'exit "${TEST_SERVICE_CODE:-0}"');
  fixture(path.join(bin, 'curl'), 'exit "${TEST_HEALTH_CODE:-0}"');
  fixture(path.join(bin, 'sudo'), 'exit 0');
  fixture(path.join(directory, 'deploy.sh'), '[[ "$BIZOBS_CONTAINER_BOOTSTRAP" == "true" ]] || exit 1\nprintf "bootstrap\\n" >> "$TEST_LOG"');
  fixture(path.join(scripts, 'local-container-cutover.sh'), 'printf "cutover %s\\n" "$*" >> "$TEST_LOG"');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_LOG: log, BIZOBS_CANARY_MODEL_DIR: model };
  const install = overrides => spawnSync('bash', [path.join(directory, 'bizobs'), 'install'], {
    env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000,
  });
  const first = install({ TEST_HEALTH_CODE: '1' });
  assert.equal(first.status, 0, first.stderr);
  const commands = fs.readFileSync(log, 'utf8');
  assert.ok(commands.indexOf('bootstrap') < commands.indexOf('secrets'));
  assert.match(commands, /up -d --build --wait --wait-timeout 240/);
  assert.ok(commands.indexOf('--build') < commands.indexOf('cutover activate'));

  fs.writeFileSync(log, '');
  const unmanaged = install({ TEST_SERVICE_CODE: '1' });
  assert.notEqual(unmanaged.status, 0);
  assert.match(unmanaged.stderr, /legacy bizobs-server.service/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /--build|cutover/);

  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(secrets, 'local-production.env'), 'synthetic configuration');
  const recovery = install({});
  assert.notEqual(recovery.status, 0);
  assert.match(recovery.stderr, /will not overwrite/);
  assert.equal(fs.readFileSync(log, 'utf8'), '');
  assert.equal(fs.readFileSync(path.join(secrets, 'local-production.env'), 'utf8'), 'synthetic configuration');
});

test('agentic adapter uses ordered steps, prior results and matching engine identity', async context => {
  const bodies = [];
  const app = express();
  app.use(express.json());
  app.post('/v1/steps/execute', (req, res) => {
    bodies.push(req.body);
    res.json({ status: 'success', serviceName: req.body.step.serviceName, result: { decision: 'approved' }, additionalFields: req.body.payload.additionalFields });
  });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => server.close());
  const options = { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: 'unit-agentic-adapter-token' };
  const journey = { companyName: 'AgenticAdapter', journeyType: 'Checkout', executionEngine: 'agentic',
    customerProfile: { tier: 'SyntheticGold' }, traceMetadata: { businessContext: { source: 'synthetic-canary' } },
    additionalFields: { currency: 'GBP' }, steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] };
  const result = await executeAgenticJourney(journey, options);
  assert.equal(result.executionBackend, 'agentic-pool');
  assert.equal(result.completedSteps, 2);
  assert.equal(bodies[1].payload.previousResults.First.status, 'success');
  assert.equal(bodies[1].payload.previousResults.First.result.decision, 'approved');
  assert.equal(bodies[1].payload.additionalFields.currency, 'GBP');
  assert.equal(bodies[1].payload.customerProfile.tier, 'SyntheticGold');
  assert.equal(bodies[1].payload.traceMetadata.businessContext.source, 'synthetic-canary');
  await assert.rejects(executeManualJourney(journey, options), /matching journey/);
  const interrupted = new AbortController();
  interrupted.abort();
  await assert.rejects(executeAgenticJourney(journey, { ...options, signal: interrupted.signal }));
});

test('UI journey registration does not execute a trial run or hide admission failures', async () => {
  assert.equal(shouldRegisterPooledJourney({ userEmail: 'synthetic@example.test' }), true);
  assert.equal(shouldRegisterPooledJourney({ registerOnly: true }), true);
  assert.equal(shouldRegisterPooledJourney({ userEmail: 'synthetic@example.test', registerOnly: false }), false);
  assert.equal(shouldRegisterPooledJourney({ userEmail: 'synthetic@example.test', loadRunnerTest: true }), false);
  assert.equal(shouldRegisterPooledJourney({ registerOnly: true }, { 'x-loadrunner-test': 'true' }), false);
  assert.equal(shouldRegisterPooledJourney({ journey: { executionEngine: 'agentic' } }), true);
  assert.equal(shouldRegisterPooledJourney({ journey: { executionEngine: 'agentic' }, registerOnly: false }), false);
  assert.equal(shouldRegisterPooledJourney({}), false);
  const journey = { companyName: 'Registration Test', journeyType: 'Fault Demo', executionEngine: 'agentic',
    executionBackend: 'agentic-pool', additionalFields: { semanticFaultEmitException: true },
    steps: [{ stepName: 'Reject', serviceName: 'RejectService' }] };
  const requests = [];
  const result = await registerPooledJourney(journey, { startUrl: 'http://controller/api/loadrunner-service/start',
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ success: true, loadTestId: 'synthetic-load' }), { status: 200 });
    } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.journeyRegistered, true);
  assert.equal(result.body.executionStatus, 'scheduled');
  assert.equal(result.body.journey.additionalFields.semanticFaultEmitException, false);
  assert.equal(journey.additionalFields.semanticFaultEmitException, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://controller/api/loadrunner-service/start');
  assert.deepEqual(requests[0].body.journey, prepareUiJourneyBaseline(journey));
  const denied = await registerPooledJourney(journey, { startUrl: 'http://controller/api/loadrunner-service/start',
    fetchImpl: async () => new Response(JSON.stringify({ success: false, error: 'Active journey limit reached' }), { status: 429 }) });
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.body.success, false);
  assert.equal(denied.body.error, 'Active journey limit reached');
});

test('Nemesis inventory includes running logical services without PIDs and excludes dormant rows', () => {
  const logical = { serviceName: 'logical-step-company-journey', companyName: 'The Very Group',
    stepName: 'Inventory', logicalService: true, running: true, status: 'running', pid: null, port: null };
  const legacy = { serviceName: 'legacy-step', companyName: 'Legacy', pid: 123, port: 8081 };
  const dormant = { ...logical, serviceName: 'stopped-step', running: false, status: 'dormant' };
  assert.deepEqual(getRunningInventoryServices({ services: [logical, legacy, dormant] }), [logical, legacy]);
  assert.deepEqual(getRunningInventoryServices({ services: [] }), []);
  assert.equal(getRunningInventoryServices({ childServices: [] }), null);
});

test('targeted chaos overrides a healthy request error rate without changing unrelated requests', () => {
  const require = createRequire(import.meta.url);
  const { resolveRuntimeErrorConfig } = require('../services/runtime/dynamic-step-service.js');
  const defaults = { errors_per_transaction: 0, errors_per_visit: 0, errors_per_minute: 0, regenerate_every_n_transactions: 100 };
  const injected = resolveRuntimeErrorConfig({ errors_per_transaction: 0 }, {
    ...defaults, errors_per_transaction: 1, targetedServiceOverride: true,
  });
  assert.equal(injected.errors_per_transaction, 1);
  assert.equal(resolveRuntimeErrorConfig({ errors_per_transaction: 0 }, defaults).errors_per_transaction, 0);
  assert.equal(resolveRuntimeErrorConfig({ errors_per_transaction: 0.5 }, defaults).errors_per_transaction, 0.5);
});

test('targeted chaos reaches an unfamiliar pooled step and recovers without affecting another service', async context => {
  const originalController = process.env.CONTROLLER_URL;
  const controller = express();
  let enabled = true;
  controller.get('/api/feature_flag', (req, res) => {
    const targeted = enabled && req.query.service === 'opaquenodeservice-chaostarget-targeted';
    const flags = { errors_per_transaction: targeted ? 1 : 0, errors_per_visit: 0, errors_per_minute: 0,
      regenerate_every_n_transactions: 100 };
    res.json({ success: true, flags, serviceOverrides: targeted ? flags : null });
  });
  const controlServer = await new Promise(resolve => {
    const listener = controller.listen(0, '127.0.0.1', () => resolve(listener));
  });
  process.env.CONTROLLER_URL = `http://127.0.0.1:${controlServer.address().port}`;
  const token = 'synthetic-isolated-chaos-token-32chars';
  const worker = createManualWorker({ authToken: token });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => { server.close(); controlServer.close();
    if (originalController === undefined) delete process.env.CONTROLLER_URL; else process.env.CONTROLLER_URL = originalController;
  });
  const journey = { companyName: 'Chaos Target', journeyType: 'Targeted', executionEngine: 'manual',
    errorConfig: { errors_per_transaction: 0 }, steps: [{ stepName: 'OpaqueNode', serviceName: 'OpaqueNodeService' }] };
  const options = { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: token };
  const injected = await executeManualJourney(journey, options);
  assert.equal(injected.success, false);
  assert.equal(injected.chaosOutcome, true);
  assert.equal(injected.failureKind, 'chaos');
  assert.equal((await executeManualJourney({ ...journey, companyName: 'Other Company' }, options)).success, true);
  enabled = false;
  assert.equal((await executeManualJourney(journey, options)).success, true);
});

test('custom events preserve service targeting and reject accepted-but-unmatched reports', async context => {
  assert.equal(inspectEventIngestResult({ reportCount: 1, eventIngestResults: [{ status: 'OK' }] }).success, true);
  assert.equal(inspectEventIngestResult({ reportCount: 0, eventIngestResults: [] }).success, false);
  assert.equal(inspectEventIngestResult({ reportCount: 1, eventIngestResults: [{ status: 'INVALID_ENTITY_TYPE' }] }).success, false);
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  let payload;
  globalThis.fetch = async (url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({ reportCount: 1, eventIngestResults: [{ status: 'OK' }] }), { status: 201 });
  };
  const selector = 'type(SERVICE),entityName.equals("synthetic-logical-service")';
  const result = await sendDynatraceEvent('CUSTOM_CONFIGURATION', { title: 'Synthetic targeted event', entitySelector: selector,
    properties: { 'feature.flag.targetService': 'synthetic-logical-service' } },
    'https://synthetic.live.dynatrace.com', 'dt0c01.synthetic-events');
  assert.equal(result.success, true);
  assert.equal(payload.entitySelector, selector);
  assert.equal(payload.properties['feature.flag.targetService'], 'synthetic-logical-service');
  const scoped = await sendDynatraceEvent('CUSTOM_CONFIGURATION', { title: 'Synthetic Smartscape targeted event', entitySelector: selector,
    properties: { 'dt.smartscape.service': 'SERVICE-0123456789ABCDEF', 'dt.smartscape_source.id': 'SERVICE-0123456789ABCDEF' } },
    'https://synthetic.live.dynatrace.com', 'dt0c01.synthetic-events');
  assert.equal(scoped.success, true);
  assert.equal(payload.entitySelector, undefined);
  assert.equal(payload.properties['dt.smartscape.service'], 'SERVICE-0123456789ABCDEF');
});

test('chaos injection does not claim success after a rejected targeted flag write', async context => {
  const { chaosRecipes } = await import('../dist/tools/chaos/chaosRecipes.js');
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  let remediationCalled = false;
  globalThis.fetch = async url => {
    if (String(url).includes('/api/remediation/')) remediationCalled = true;
    return new Response(JSON.stringify({ success: false, error: 'Synthetic target rejected' }), { status: 400 });
  };
  await assert.rejects(chaosRecipes.enable_errors.inject({ target: 'synthetic-service', intensity: 10, durationMs: 1000 }),
    /Feature flag operation rejected/);
  assert.equal(remediationCalled, false);
});

test('UI baseline retains all six steps and fault blueprints without enabling pasted faults', async context => {
  const original = { companyName: 'UI Baseline Test', journeyType: 'Returns', executionEngine: 'manual',
    additionalFields: { semanticFaultType: 'inventory_mismatch', semanticFaultEmitException: true,
      semanticFaultStepName: 'Step1', hasError: true, currency: 'GBP' },
    steps: Array.from({ length: 6 }, (_, index) => ({ stepName: `Step${index + 1}`, serviceName: `Step${index + 1}Service`,
      hasError: true, chaosDirective: { faultType: 'inventory_mismatch', enabled: true } })) };
  const snapshot = structuredClone(original);
  const baseline = prepareUiJourneyBaseline(original);
  assert.deepEqual(original, snapshot);
  assert.equal(baseline.steps.length, 6);
  assert.equal(baseline.additionalFields.currency, 'GBP');
  assert.equal(baseline.additionalFields.semanticFaultType, 'inventory_mismatch');
  assert.equal(baseline.additionalFields.semanticFaultEmitException, false);
  assert.ok(baseline.steps.every(step => !step.hasError && step.chaosDirective.enabled === false));
  const token = 'synthetic-ui-baseline-auth-token-32chars';
  const worker = createManualWorker({ authToken: token });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const result = await executeManualJourney(baseline, { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: token });
  assert.equal(result.success, true);
  assert.equal(result.completedSteps, 6);
});

test('pooled adapter does not misclassify worker infrastructure failure as business rejection', async context => {
  const app = express();
  app.use(express.json());
  app.post('/v1/steps/execute', (req, res) => res.status(502).json({ error: 'Synthetic worker unavailable' }));
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => server.close());
  const result = await executeAgenticJourney({ companyName: 'FailureCanary', journeyType: 'Classification', executionEngine: 'agentic',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }] },
  { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: 'synthetic-unit-token' });
  assert.equal(result.success, false);
  assert.equal(result.httpStatus, 502);
  assert.equal(result.failureKind, 'infrastructure');
});
import { createRequire } from 'node:module';
import { createWorkerTelemetry } from '../workers/manual/telemetry.js';
import { EventOutbox } from '../workers/telemetry/event-store.mjs';
import { createEventPublisher } from '../workers/telemetry/event-publisher.mjs';
import { createDynatraceDeliver } from '../workers/telemetry/event-publisher.mjs';
import { projectPooledInventory, groupPooledInventory } from '../services/pooled-inventory.js';
import { expectedBusinessFault, matchesConfiguredBusinessFault, isValidatedModelRejection } from '../services/configured-business-fault.js';

test('activation accepts only typed model decisions without rewriting rejected business outcomes', async context => {
  const app = express();
  app.use(express.json());
  let valid = true;
  app.post('/v1/steps/execute', (req, res) => res.status(422).json(valid ? {
    status: 'error', executionEngine: 'agentic', decisionSource: 'model', stepName: 'CreditCheck', error: 'Synthetic credit rejection',
    result: { stepCompleted: false, duration_actual_ms: 10, metrics: { processed: 1, succeeded: 0, failed: 1 },
      output: { summary: 'The synthetic order was rejected by the credit decision.' } },
  } : { detail: 'Invalid worker request' }));
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => server.close());
  const journey = { companyName: 'ModelDecisionCanary', journeyType: 'Credit', executionEngine: 'agentic',
    steps: [{ stepName: 'CreditCheck', serviceName: 'CreditCheckService' }] };
  const options = { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: 'synthetic-unit-auth' };
  const rejected = await executeAgenticJourney(journey, options);
  assert.equal(rejected.success, false);
  assert.equal(rejected.modelOutcome, true);
  assert.equal(rejected.steps[0].status, 'error');
  assert.equal(isValidatedModelRejection(rejected), true);
  assert.equal(isValidatedModelRejection({ ...rejected, failureKind: 'infrastructure' }), false);
  valid = false;
  const malformed = await executeAgenticJourney(journey, options);
  assert.equal(malformed.modelOutcome, false);
  assert.equal(isValidatedModelRejection(malformed), false);
});

test('activation distinguishes configured business faults from blueprints and unexpected failures', () => {
  const journey = { steps: [{ stepName: 'Discovery', chaosDirective: { faultType: 'stale_price' } }] };
  assert.equal(expectedBusinessFault(journey), null);
  const active = { ...journey, additionalFields: { semanticFaultEmitException: true, semanticFaultStepName: 'Discovery', semanticFaultType: 'stale_price' } };
  const outcome = { failureKind: 'business', failedStep: 'Discovery', faultType: 'stale_price', explicitFault: true };
  assert.equal(matchesConfiguredBusinessFault(active, outcome), true);
  assert.equal(matchesConfiguredBusinessFault(active, { ...outcome, failureKind: 'infrastructure' }), false);
  assert.equal(matchesConfiguredBusinessFault(active, { ...outcome, failedStep: 'Other' }), false);
  assert.equal(matchesConfiguredBusinessFault(journey, outcome), false);
});

test('pooled inventory preserves logical identities without fabricating step processes', () => {
  const definition = { companyName: 'PooledCompany', journeyType: 'Checkout', executionEngine: 'manual',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] };
  const records = [{ key: 'manual-load', desired: true, definition, created_at: new Date(), uncertain: 0 },
    { key: 'agentic-load', desired: false, definition: { ...definition, executionEngine: 'agentic' }, created_at: new Date(), uncertain: 0 }];
  const items = projectPooledInventory(records, { manual: { status: 'ok' }, agentic: { status: 'ok' } });
  assert.equal(items.length, 4);
  assert.equal(items.filter(item => item.running).length, 2);
  assert.equal(items.filter(item => item.dormant).length, 2);
  assert.ok(items.every(item => item.pid === null && item.port === null && item.logicalService));
  assert.notEqual(items[0].serviceName, items[2].serviceName);
  assert.equal(groupPooledInventory(items).companies[0].totalServices, 4);
  assert.equal(projectPooledInventory([{ ...records[0], uncertain: 1 }], { manual: { status: 'ok' } })[0].healthStatus, 'uncertain');
});

test('event publisher authenticates and delivers a stable event only once locally', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-publisher-'));
  const store = new EventOutbox(path.join(directory, 'events.sqlite'));
  const delivered = [];
  const authToken = 'synthetic-publisher-auth-token-32chars';
  const publisher = createEventPublisher({ store, authToken, deliver: async (event, traceparent) => {
    delivered.push({ event, traceparent }); return 202;
  } });
  await new Promise(resolve => publisher.server.listen(0, '127.0.0.1', resolve));
  context.after(async () => { await publisher.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${publisher.server.address().port}/v1/events`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const event = { specversion: '1.0', id: 'publisher-test:0', source: 'Canary', type: 'Checkout', data: { currency: 'GBP' } };
  const options = { method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, traceparent: '00-11111111111111111111111111111111-2222222222222222-01' }) };
  assert.equal((await fetch(url, options)).status, 202);
  const duplicate = await fetch(url, options);
  assert.equal((await duplicate.json()).duplicate, true);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].event, event);
});

test('confirmed chaos failures keep native error telemetry and do not create Davis event records', async () => {
  const event = { id: 'synthetic-run:1', data: { chaosOutcome: true, chaosTargetServiceId: 'SERVICE-0123456789ABCDEF',
    chaosId: 'synthetic-chaos-id', chaosType: 'enable_errors', chaosExpiresAt: '2026-10-07T12:04:30.000Z',
    serviceName: 'synthetic-service', stepName: 'SyntheticStep', error: { message: 'Synthetic targeted failure', http_status: 503 } } };
  const requests = [];
  const deliver = createDynatraceDeliver({ bizeventEndpoint: 'https://synthetic.live.dynatrace.com/api/v2/bizevents/ingest',
    token: 'dt0c01.synthetic-token',
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), authorization: options.headers.Authorization, body: JSON.parse(options.body) });
      return new Response('', { status: 202 });
    } });
  assert.equal(await deliver(event, undefined), 202);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://synthetic.live.dynatrace.com/api/v2/bizevents/ingest');
  assert.deepEqual(requests[0].body, event);
  assert.equal(requests[0].authorization, 'Api-Token dt0c01.synthetic-token');
});

test('workflow service matching only selects a unique targeted active chaos fault', async () => {
  const { findActiveFaultsForService } = await import('../dist/agents/gremlin/gremlinAgent.js');
  const target = 'accountactivationandcreditlimitassignmentservice-theverygroup-financeapplicationactivation';
  const fault = { chaosId: 'chaos-targeted', type: 'enable_errors', target: 'Finance step', injectedAt: '2026-10-07T12:00:00.000Z',
    revertInfo: { targetService: target }, status: 'active' };
  const unrelated = { ...fault, chaosId: 'chaos-other', revertInfo: { targetService: 'another-service' } };
  assert.deepEqual(findActiveFaultsForService(target.toUpperCase(), [fault, unrelated]), [fault]);
  assert.deepEqual(findActiveFaultsForService('unknown-service', [fault, unrelated]), []);
  assert.deepEqual(findActiveFaultsForService(target, [fault, { ...fault, chaosId: 'chaos-duplicate' }]).map(item => item.chaosId),
    ['chaos-targeted', 'chaos-duplicate']);
});

test('verified workflow resolution reverts only one active fault matching a closed problem service', async () => {
  const { findChaosFaultForResolvedProblem } = await import('../dist/agents/fixit/chaosRecovery.js');
  const service = 'accountactivationandcreditlimitassignmentservice-theverygroup-financeapplicationactivation';
  const fault = { chaosId: 'chaos-matching', type: 'enable_errors', target: service, injectedAt: '2026-10-07T12:00:00.000Z',
    revertInfo: { targetService: service }, status: 'active' };
  const problem = { problemId: 'P-123', status: 'CLOSED', affectedEntities: [{ entityId: 'SERVICE-1', name: service }] };
  assert.deepEqual(findChaosFaultForResolvedProblem({ ...problem, status: 'ACTIVE' }, [fault]), { reason: 'problem_not_closed' });
  assert.deepEqual(findChaosFaultForResolvedProblem({ ...problem, affectedEntities: [{ entityId: 'SERVICE-2', name: 'unrelated' }] }, [fault]),
    { reason: 'no_active_fault_matches_problem_services' });
  assert.equal(findChaosFaultForResolvedProblem(problem, [fault]).fault?.chaosId, 'chaos-matching');
  assert.equal(findChaosFaultForResolvedProblem(problem, [fault, { ...fault, chaosId: 'chaos-second' }]).reason,
    'ambiguous_active_fault_matches');
});

test('manual worker fails closed when business-event persistence is unavailable', async context => {
  const authToken = 'synthetic-worker-event-test-32chars';
  let captured;
  const worker = createManualWorker({ authToken, eventSink: async value => { captured = value; throw new Error('Synthetic outbox failure'); } });
  const server = await new Promise(resolve => { const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/steps/execute`, {
    method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ journey: { companyName: 'EventCanary', journeyType: 'Fields', executionEngine: 'manual' },
      step: { stepName: 'Checkout', serviceName: 'CheckoutService' }, executionId: 'event-test:0',
      payload: { journeyId: 'event-test', additionalFields: { currency: 'GBP' } } }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, 'error');
  assert.equal(captured.event.id, 'event-test:0');
  assert.equal(captured.event.data.additionalFields.currency, 'GBP');
  assert.equal(JSON.parse(captured.event.data.rqBody).companyName, 'EventCanary');
});

test('event outbox persists, deduplicates and recovers claimed events after restart', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-outbox-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'events.sqlite');
  const event = { specversion: '1.0', id: 'synthetic-run:0', source: 'Canary', type: 'Checkout', data: { currency: 'GBP' } };
  let store = new EventOutbox(filename, { maxPending: 1 });
  assert.equal(store.put(event).duplicate, false);
  assert.equal(store.put(event).duplicate, true);
  assert.throws(() => store.put({ ...event, id: 'overflow' }), /capacity/);
  const claimed = store.claim();
  assert.deepEqual(claimed.event, event);
  assert.equal(store.claim(), null);
  store.close();
  store = new EventOutbox(filename);
  assert.equal(store.claim().id, event.id);
  store.delivered(event.id);
  assert.equal(store.put(event).duplicate, true);
  assert.equal(store.stats().delivered, 1);
  assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
  store.close();
});

test('worker telemetry exports logical service resources, linked parents and errors', async () => {
  const workerRequire = createRequire(new URL('../workers/manual/package.json', import.meta.url));
  const { InMemorySpanExporter } = workerRequire('@opentelemetry/sdk-trace-base');
  const exporter = new InMemorySpanExporter();
  const telemetry = createWorkerTelemetry({ exporter, immediate: true, maxServices: 1 });
  const journey = { companyName: 'Trace Canary', journeyType: 'BNPL Checkout', domain: 'very.co.uk', industryType: 'Retail' };
  const payload = { journeyId: 'private-synthetic-run' };
  const first = telemetry.startStep({ headers: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
    serviceName: 'first-tracecanary-checkout', journey, step: { stepName: 'First' }, payload, executionId: 'run:0' });
  first.finish({ status: 'success' }, 200);
  const second = telemetry.startStep({ headers: first.headers, serviceName: 'second-tracecanary-checkout',
    journey, step: { stepName: 'Second' }, payload, executionId: 'run:1' });
  second.finish({ status: 'error', error: 'Synthetic deterministic failure' }, 500);
  await telemetry.flush();
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(span.resource.attributes['primary_tags.company'], 'trace_canary');
    assert.equal(span.resource.attributes['primary_tags.journey_type'], 'bnpl_checkout');
    assert.equal(span.resource.attributes['primary_tags.domain'], 'very_co_uk');
    assert.equal(span.resource.attributes['primary_tags.industry'], 'retail');
    for (const field of ['company', 'journey_type', 'domain', 'industry']) {
      assert.equal(span.resource.attributes[`bizobs.primary.${field}`], span.resource.attributes[`primary_tags.${field}`]);
    }
  }
  assert.equal(spans[0].resource.attributes['service.name'], 'first-tracecanary-checkout');
  assert.equal(spans[0].spanContext().traceId, '11111111111111111111111111111111');
  assert.equal(spans[0].parentSpanContext.spanId, '2222222222222222');
  assert.equal(spans[1].resource.attributes['service.name'], 'second-tracecanary-checkout');
  assert.equal(spans[1].spanContext().traceId, spans[0].spanContext().traceId);
  assert.equal(spans[1].parentSpanContext.spanId, spans[0].spanContext().spanId);
  assert.equal(spans[1].status.code, 2);
  assert.ok(spans[1].events.some(event => event.name === 'exception'));
  await telemetry.shutdown();
  const collectorTelemetry = createWorkerTelemetry({ endpoint: 'http://collector:4318/v1/traces' });
  await collectorTelemetry.shutdown();
});

test('worker telemetry refreshes primary tags for changed journey metadata', async () => {
  const workerRequire = createRequire(new URL('../workers/manual/package.json', import.meta.url));
  const { InMemorySpanExporter } = workerRequire('@opentelemetry/sdk-trace-base');
  const exporter = new InMemorySpanExporter();
  const telemetry = createWorkerTelemetry({ exporter, immediate: true, maxServices: 1 });
  const input = { headers: {}, serviceName: 'checkout-canary',
    journey: { companyName: 'Canary', journeyType: 'Checkout', domain: 'canary.test', industryType: 'Retail' },
    step: { stepName: 'Checkout' }, payload: { journeyId: 'synthetic-run' }, executionId: 'run:0' };
  try {
    telemetry.startStep(input).finish({}, 200);
    telemetry.startStep({ ...input, journey: { ...input.journey, industryType: 'Banking' } }).finish({}, 200);
    telemetry.startStep({ ...input, journey: { companyName: 'Canary', journeyType: 'Checkout' } }).finish({}, 200);
    await telemetry.flush();
    const spans = exporter.getFinishedSpans();
    assert.equal(spans[0].resource.attributes['primary_tags.industry'], 'retail');
    assert.equal(spans[1].resource.attributes['primary_tags.industry'], 'banking');
    assert.equal(spans[2].resource.attributes['primary_tags.industry'], 'unknown');
    assert.equal(spans[2].resource.attributes['primary_tags.domain'], 'unknown');
  } finally {
    await telemetry.shutdown();
  }
});

test('primary tag mappings use scoped worker fields and preserve source metadata', () => {
  const configuration = JSON.parse(fs.readFileSync(new URL('../dynatrace-monaco/projects/bizobs-app/primary-grail-tags.json', import.meta.url), 'utf8'));
  assert.equal(configuration.schemaId, 'builtin:openpipeline.primary-grail-tag');
  assert.equal(configuration.scope, 'environment');
  assert.deepEqual(configuration.rules.map(rule => rule.primaryTagFieldName), ['company', 'journey_type', 'domain', 'industry']);
  for (const rule of configuration.rules) {
    assert.equal(rule.enabled, true);
    assert.equal(rule.keepFields, true);
    assert.match(rule.matchingCondition, /bizobs.worker.pool/);
    assert.deepEqual(rule.sourceFields, [{ fieldExpression: `bizobs.primary.${rule.primaryTagFieldName}` }]);
  }
});

test('primary-tag node upserts preserve detected identity and never invent nodes or relationships', () => {
  const record = { id: 'SERVICE-0123456789ABCDEF', 'primary_tags.company': 'synthetic_company',
    'primary_tags.journey_type': 'checkout', 'primary_tags.domain': 'synthetic_test', 'primary_tags.industry': 'retail' };
  const events = buildPrimaryTagUpserts([record, { ...record, 'primary_tags.company': 'older_company' },
    { ...record, id: 'HOST-0123456789ABCDEF' }, { ...record, id: 'invented-name' },
    { ...record, id: 'SERVICE-1111111111111111', 'primary_tags.domain': null }]);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, record.id);
  assert.equal(events[0]['primary_tags.company'], 'synthetic_company');
  assert.equal(events[0].update_lifetime, false);
  assert.deepEqual(Object.keys(events[0]).sort(), ['event.version', 'id', 'primary_tags.company',
    'primary_tags.domain', 'primary_tags.industry', 'primary_tags.journey_type', 'update_lifetime'].sort());
});

test('automatic service tagging retries discovery, avoids duplicate upserts and reports permissions', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-auto-tags-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tokenFile = saveSmartscapeToken(directory, 'dt0s16.synthetic-auto-tags');
  const record = { id: 'SERVICE-0123456789ABCDEF', name: 'synthetic-logical-service', 'primary_tags.company': 'synthetic',
    'primary_tags.journey_type': 'returns', 'primary_tags.domain': 'synthetic_test', 'primary_tags.industry': 'retail' };
  const writes = [];
  let visible = false;
  let denied = false;
  const call = { source_id: 'SERVICE-2222222222222222', target_id: record.id, observed_at: '2026-10-06T12:00:00.000Z' };
  const sync = createServiceTagSync({ baseUrl: 'https://synthetic.live.dynatrace.com', tokenFile, logger: { warn() {} },
    fetchImpl: async (url, options) => {
      if (url.pathname.includes('query:execute')) {
        if (denied) return new Response('{}', { status: 403 });
        const callsQuery = JSON.parse(options.body).query.includes('| join [');
        if (callsQuery) assert.match(JSON.parse(options.body).query, /or isNotNull\(bizobs.worker.pool\)/);
        return new Response(JSON.stringify({ state: 'SUCCEEDED', result: { records: visible ? [callsQuery ? call : record] : [] } }));
      }
      assert.equal(url.pathname, '/platform/ingest/v1/smartscape.events');
      assert.equal(options.headers.Authorization, 'Bearer dt0s16.synthetic-auto-tags');
      writes.push(JSON.parse(options.body));
      return new Response(null, { status: 202 });
    } });
  await sync.tick();
  assert.equal(writes.length, 0);
  visible = true;
  await sync.tick();
  await sync.tick();
  assert.equal(writes.length, 2);
  assert.equal(writes[0][0].id, record.id);
  assert.equal(writes[0][0].update_lifetime, false);
  assert.equal(sync.status().syncedServices, 1);
  assert.equal(sync.getServiceId('synthetic-logical-service'), record.id);
  assert.equal(sync.status().syncedCalls, 1);
  assert.deepEqual(writes[1][0].dynamic_edges, { calls: [{ id: record.id }] });
  call.observed_at = '2026-10-06T12:01:00.000Z';
  await sync.tick();
  assert.equal(writes.length, 3);
  assert.equal(writes[2][0].timestamp, call.observed_at);
  denied = true;
  await sync.tick();
  assert.match(sync.status().lastError, /HTTP 403/);
  denied = false;
  await sync.tick();
  assert.equal(sync.status().lastError, null);
  sync.stop();
});

test('primary-tag tenant guard accepts CLI config shapes and rejects mismatched endpoints', () => {
  const endpoint = new URL('https://synthetic.live.dynatrace.com/platform/ingest/v1/smartscape.events');
  const uppercase = { Contexts: [{ Name: 'test', Context: { Environment: 'https://synthetic.apps.dynatrace.com' } }] };
  assert.doesNotThrow(() => assertPrimaryTagTenant(uppercase, 'test', endpoint));
  assert.doesNotThrow(() => assertPrimaryTagTenant({ contexts: { test: { environment: 'https://synthetic.live.dynatrace.com' } } }, 'test', endpoint));
  assert.throws(() => assertPrimaryTagTenant(uppercase, 'other', endpoint), /does not match/);
  assert.throws(() => assertPrimaryTagTenant(uppercase, 'test', 'https://other.live.dynatrace.com'), /does not match/);
  assert.throws(() => assertPrimaryTagTenant(uppercase, 'test', 'http://synthetic.live.dynatrace.com'), /does not match/);
});

test('calling-map upserts contain only observed pairs with their original timestamps', () => {
  const record = { source_id: 'SERVICE-0123456789ABCDEF', target_id: 'SERVICE-1111111111111111',
    observed_at: '2026-10-06T12:00:00.000Z' };
  const events = buildObservedCallUpserts([record, { ...record, observed_at: '2026-10-06T11:59:00.000Z' },
    { ...record, target_id: record.source_id }, { ...record, source_id: 'invented-name' },
    { ...record, observed_at: 'invalid' }]);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, record.source_id);
  assert.equal(events[0].timestamp, record.observed_at);
  assert.equal(events[0].update_lifetime, false);
  assert.deepEqual(events[0].dynamic_edges, { calls: [{ id: record.target_id }] });
  assert.deepEqual(Object.keys(events[0]).sort(), ['event.version', 'id', 'timestamp', 'update_lifetime', 'dynamic_edges'].sort());
});

test('Smartscape credentials select platform bearer or native API authentication safely', () => {
  assert.equal(smartscapeTokenAuthorization('dt0s16.synthetic-test\n'), 'Bearer dt0s16.synthetic-test');
  assert.equal(smartscapeTokenAuthorization('dt0c01.synthetic-test\n'), 'Api-Token dt0c01.synthetic-test');
  assert.throws(() => smartscapeTokenAuthorization('dt0s02.synthetic-client-secret'), /not an OAuth client secret/);
  assert.throws(() => smartscapeTokenAuthorization(''), /Use a Dynatrace platform token/);
  assert.throws(() => smartscapeTokenAuthorization('dt0s16.synthetic\ninvalid'), /invalid whitespace/);
});

test('deployment stores a separate private Smartscape credential without changing trace ingestion', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-credential-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const traceFile = path.join(directory, 'dynatrace-ingest-token');
  fs.writeFileSync(traceFile, 'dt0c01.synthetic-trace');
  const tokenFile = saveSmartscapeToken(directory, 'dt0s16.synthetic-platform\n');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'dt0s16.synthetic-platform\n');
  assert.equal(fs.readFileSync(traceFile, 'utf8'), 'dt0c01.synthetic-trace');
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const runtimeToken = path.join(directory, 'dynatrace-smartscape-runtime-token');
  assert.equal(fs.statSync(runtimeToken).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(runtimeToken, 'utf8'), 'dt0s16.synthetic-platform\n');
  assert.throws(() => saveSmartscapeToken(directory, 'dt0s02.synthetic-secret'), /not an OAuth client secret/);
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'dt0s16.synthetic-platform\n');
});

test('unattended bootstrap provisions the Smartscape credential from a private file without echoing it', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-bootstrap-credential-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'scripts'));
  fs.mkdirSync(path.join(directory, 'lib'));
  fs.mkdirSync(path.join(directory, '.canary-secrets'));
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.copyFileSync(new URL('./configure-smartscape-token.sh', import.meta.url), path.join(directory, 'scripts/configure-smartscape-token.sh'));
  fs.copyFileSync(new URL('../lib/primary-tag-upserts.js', import.meta.url), path.join(directory, 'lib/primary-tag-upserts.js'));
  const source = path.join(directory, 'provided-token');
  const token = 'dt0s16.synthetic-bootstrap';
  fs.writeFileSync(source, token, { mode: 0o600 });
  const traceFile = path.join(directory, '.canary-secrets/dynatrace-ingest-token');
  fs.writeFileSync(traceFile, 'dt0c01.synthetic-trace');
  const run = () => spawnSync('bash', [path.join(directory, 'scripts/configure-smartscape-token.sh'), '--if-missing'], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, BIZOBS_SMARTSCAPE_TOKEN_FILE: source },
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
  const stored = path.join(directory, '.canary-secrets/dynatrace-smartscape-token');
  assert.equal(fs.readFileSync(stored, 'utf8').trim(), token);
  assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(stored)).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(traceFile, 'utf8'), 'dt0c01.synthetic-trace');
  fs.writeFileSync(source, 'dt0s16.synthetic-new-file');
  assert.equal(run().status, 0);
  assert.equal(fs.readFileSync(stored, 'utf8').trim(), token);
});

test('worker telemetry keeps an HTTP journey on one trace through legacy handlers', async context => {
  const workerRequire = createRequire(new URL('../workers/manual/package.json', import.meta.url));
  const { InMemorySpanExporter } = workerRequire('@opentelemetry/sdk-trace-base');
  const exporter = new InMemorySpanExporter();
  const telemetry = createWorkerTelemetry({ exporter, immediate: true });
  const worker = createManualWorker({ authToken: 'synthetic-auth-token-for-trace-test', telemetry });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(async () => { server.close(); await telemetry.shutdown(); });
  const result = await executeManualJourney({ companyName: 'HttpTraceCanary', journeyType: 'Linked', executionEngine: 'manual',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] },
  { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: 'synthetic-auth-token-for-trace-test',
    incomingHeaders: { traceparent: '00-44444444444444444444444444444444-5555555555555555-01' } });
  assert.equal(result.success, true);
  await telemetry.flush();
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  assert.equal(spans[0].spanContext().traceId, '44444444444444444444444444444444');
  assert.equal(spans[1].spanContext().traceId, spans[0].spanContext().traceId);
  assert.equal(spans[1].parentSpanContext.spanId, spans[0].spanContext().spanId);
});

test('scheduler dispatch exports a six-service customer journey with one trace and linked edges', async context => {
  const workerRequire = createRequire(new URL('../workers/manual/package.json', import.meta.url));
  const { InMemorySpanExporter } = workerRequire('@opentelemetry/sdk-trace-base');
  const exporter = new InMemorySpanExporter();
  const telemetry = createWorkerTelemetry({ exporter, immediate: true });
  const dispatch = createDispatchTelemetry({ exporter, immediate: true });
  const token = 'synthetic-dispatch-auth-token-32characters';
  const worker = createManualWorker({ authToken: token, telemetry });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(async () => { server.close(); await telemetry.shutdown(); await dispatch.shutdown(); });
  const journey = { companyName: 'Dispatch Test', journeyType: 'Linked Checkout', executionEngine: 'manual',
    steps: Array.from({ length: 6 }, (_, index) => ({ stepName: `Step${index + 1}`, serviceName: `Step${index + 1}Service` })) };
  const runTrace = dispatch.startRun({ id: 'synthetic-dispatch-run', definition: journey, mode: 'manual', trace_headers: {} });
  const result = await executeManualJourney(journey, { workerUrl: `http://127.0.0.1:${server.address().port}`,
    authToken: token, incomingHeaders: runTrace.headers, traceDispatch: dispatch.dispatch });
  runTrace.finish(result.success);
  assert.equal(result.success, true);
  await telemetry.flush();
  await dispatch.flush();
  const spans = exporter.getFinishedSpans();
  assert.equal(new Set(spans.map(span => span.spanContext().traceId)).size, 1);
  const root = spans.find(span => span.name === 'journey.execute');
  assert.equal(root.parentSpanContext, undefined);
  const calls = spans.filter(span => span.kind === 2);
  const services = spans.filter(span => span.kind === 1);
  assert.equal(calls.length, 6);
  assert.equal(services.length, 6);
  assert.equal(new Set(services.map(span => span.resource.attributes['service.name'])).size, 6);
  assert.equal(calls[0].parentSpanContext.spanId, root.spanContext().spanId);
  for (let index = 0; index < services.length; index++) {
    assert.equal(services[index].parentSpanContext.spanId, calls[index].spanContext().spanId);
    assert.equal(calls[index].attributes['peer.service'], services[index].resource.attributes['service.name']);
  }
  for (let index = 1; index < calls.length; index++) {
    assert.equal(calls[index].parentSpanContext.spanId, services[index - 1].spanContext().spanId);
  }
});

test('manual semantic faults reject only their targeted step and disabled faults allow all six steps', async context => {
  const token = 'synthetic-scoped-fault-auth-token-32chars';
  const worker = createManualWorker({ authToken: token });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const journey = { companyName: 'Fault Scope Test', journeyType: 'Finance', executionEngine: 'manual',
    steps: Array.from({ length: 6 }, (_, index) => ({ stepName: `Step${index + 1}`, serviceName: `Step${index + 1}Service` })),
    additionalFields: { semanticFaultType: 'approval_mismatch', semanticFaultStepName: 'Step2',
      semanticFaultEmitException: true, semanticFaultExceptionMessage: 'Synthetic approval mismatch' } };
  const options = { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: token };
  const rejected = await executeManualJourney(journey, options);
  assert.equal(rejected.success, false);
  assert.equal(rejected.completedSteps, 1);
  assert.equal(rejected.failedStep, 'Step2');
  assert.equal(rejected.httpStatus, 409);
  const healthy = await executeManualJourney({ ...journey,
    additionalFields: { ...journey.additionalFields, semanticFaultEmitException: false } }, options);
  assert.equal(healthy.success, true);
  assert.equal(healthy.completedSteps, 6);
});

test('manual adapter preserves returned step parent context for the next step', async context => {
  const firstParent = '00-11111111111111111111111111111111-2222222222222222-01';
  const secondParent = '00-11111111111111111111111111111111-3333333333333333-01';
  const parents = [];
  const app = express();
  app.use(express.json());
  app.post('/v1/steps/execute', (req, res) => {
    parents.push(req.headers.traceparent);
    res.setHeader('traceparent', secondParent);
    res.json({ status: 'success', additionalFields: {} });
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const result = await executeManualJourney({ companyName: 'TraceTest', journeyType: 'Chain', executionEngine: 'manual',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] },
  { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: 'isolated-test-token', incomingHeaders: { traceparent: firstParent } });
  assert.equal(result.success, true);
  assert.deepEqual(parents, [firstParent, secondParent]);
});

test('manual steps make five actual outbound HTTP calls to the next logical service', async context => {
  const workerRequire = createRequire(new URL('../workers/manual/package.json', import.meta.url));
  const { InMemorySpanExporter } = workerRequire('@opentelemetry/sdk-trace-base');
  const exporter = new InMemorySpanExporter();
  const telemetry = createWorkerTelemetry({ exporter, immediate: true });
  const token = 'synthetic-direct-handoff-token-32chars';
  const worker = createManualWorker({ authToken: token, telemetry, maxConcurrency: 1 });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(async () => { server.close(); await telemetry.shutdown(); });
  const journey = { companyName: 'Direct Flow', journeyType: 'Six Steps', executionEngine: 'manual',
    steps: Array.from({ length: 6 }, (_, index) => ({ stepName: `Step${index + 1}`, serviceName: `Step${index + 1}Service` })) };
  const result = await executeManualJourney(journey, { workerUrl: `http://127.0.0.1:${server.address().port}`,
    authToken: token, forwardSteps: true });
  assert.equal(result.success, true);
  assert.equal(result.completedSteps, 6);
  await telemetry.flush();
  const spans = exporter.getFinishedSpans();
  const calls = spans.filter(span => span.kind === 2);
  assert.equal(calls.length, 5);
  assert.equal(new Set(spans.map(span => span.spanContext().traceId)).size, 1);
  for (let index = 0; index < calls.length; index++) {
    const source = `step${index + 1}service-directflow-sixsteps`;
    const target = `step${index + 2}service-directflow-sixsteps`;
    assert.equal(calls[index].resource.attributes['service.name'], source);
    assert.equal(calls[index].attributes['peer.service'], target);
    assert.ok(calls[index].attributes['url.full'].endsWith(`/v1/services/${target}/process`));
    const incoming = spans.find(span => span.kind === 1 && span.name === 'POST /process' && span.resource.attributes['service.name'] === target);
    assert.equal(incoming.parentSpanContext.spanId, calls[index].spanContext().spanId);
  }
  assert.equal(worker.status().active, 0);
});

test('real handoffs stop at a business rejection and never trust arbitrary targets', async context => {
  const token = 'synthetic-handoff-failure-token-32chars';
  const worker = createManualWorker({ authToken: token });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const journey = { companyName: 'Direct Fault', journeyType: 'Three Steps', executionEngine: 'manual',
    steps: Array.from({ length: 3 }, (_, index) => ({ stepName: `Step${index + 1}`, serviceName: `Step${index + 1}Service` })),
    additionalFields: { semanticFaultEmitException: true, semanticFaultType: 'approval_mismatch', semanticFaultStepName: 'Step2' } };
  const result = await executeManualJourney(journey, { workerUrl: url, authToken: token, forwardSteps: true });
  assert.equal(result.success, false);
  assert.equal(result.failedStep, 'Step2');
  assert.equal(result.completedSteps, 1);
  assert.equal(result.httpStatus, 409);
  assert.equal(result.steps.length, 2);
  const bad = await fetch(url + '/v1/steps/dispatch', { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ journey, callerStep: journey.steps[0], step: journey.steps[2], executionId: 'invalid:1',
    payload: { journeyId: 'invalid', stepIndex: 2, deadlineEpochMs: Date.now() + 10000 }, targetUrl: 'https://untrusted.invalid' }) });
  assert.equal(bad.status, 400);
});

test('manual adapter executes steps in order and does not hide failed steps', { timeout: 15000 }, async context => {
  const originalLog = console.log;
  console.log = () => {};
  context.after(() => { console.log = originalLog; });
  const token = 'isolated-adapter-token-000000000000000000';
  const worker = createManualWorker({ authToken: token });
  const server = await new Promise(resolve => { const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => server.close());
  const journey = { companyName: 'AdapterTest', journeyType: 'OrderedCheckout', executionEngine: 'manual',
    additionalFields: { currency: 'GBP', marker: 'preserved' }, errorConfig: { errors_per_transaction: 0 },
    steps: [{ stepName: 'First', serviceName: 'FirstService' }, { stepName: 'Second', serviceName: 'SecondService' }] };
  const options = { workerUrl: `http://127.0.0.1:${server.address().port}`, authToken: token };
  const result = await executeManualJourney(journey, options);
  assert.equal(result.success, true);
  assert.deepEqual(result.steps.map(step => step.stepName), ['First', 'Second']);
  assert.equal(result.additionalFields.marker, 'preserved');
  assert.equal(result.steps[1].previousResults.First.status, 'completed');
  const failed = await executeManualJourney({ ...journey, steps: [{ ...journey.steps[0], hasError: true,
    errorMessage: 'Intentional isolated adapter fault' }, journey.steps[1]] }, options);
  assert.equal(failed.success, false);
  assert.equal(failed.steps.length, 1);
  assert.equal(failed.failedStep, 'First');
});

test('manual worker authenticates, bounds concurrency and isolates company context', { timeout: 15000 }, async context => {
  const originalLog = console.log;
  console.log = () => {};
  context.after(() => { console.log = originalLog; });
  const token = 'isolated-test-worker-token-0000000000000000';
  const worker = createManualWorker({ authToken: token, maxConcurrency: 1 });
  const server = await new Promise(resolve => {
    const listener = worker.app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/steps/execute`;
  const body = company => ({ journey: { companyName: company, journeyType: 'Checkout', executionEngine: 'manual',
    steps: [{ stepName: 'Checkout', serviceName: 'CheckoutService' }, { stepName: 'MustNotExecute', serviceName: 'MustNotExecuteService' }] },
    step: { stepName: 'Checkout', serviceName: 'CheckoutService' }, executionId: `execution-${company}`,
    payload: { journeyId: `journey-${company}`, additionalFields: { marker: company },
      estimatedDurationMs: 10, thinkTimeMs: 1, errorConfig: { errors_per_transaction: 0 } } });
  const send = (company, authorization = `Bearer ${token}`) => fetch(endpoint, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization }, body: JSON.stringify(body(company)) });
  assert.equal((await send('CompanyA', 'Bearer wrong')).status, 401);
  const first = send('CompanyA');
  await new Promise(resolve => setTimeout(resolve, 50));
  const blocked = await send('CompanyB');
  assert.equal(blocked.status, 429);
  const responseA = await first;
  assert.equal(responseA.status, 200);
  const dataA = await responseA.json();
  assert.equal(dataA.companyName, 'CompanyA');
  assert.equal(dataA.next, undefined);
  assert.equal(dataA.nextError, undefined);
  assert.equal(responseA.headers.get('x-service-name'), 'checkoutservice-companya-checkout');
  const responseB = await send('CompanyB');
  assert.equal(responseB.status, 200);
  const dataB = await responseB.json();
  assert.equal(dataB.companyName, 'CompanyB');
  assert.equal(responseB.headers.get('x-service-name'), 'checkoutservice-companyb-checkout');
  assert.equal(worker.status().active, 0);
  assert.equal(worker.status().handlers, 2);
  worker.drain();
  assert.equal((await send('CompanyC')).status, 503);
});

test('container state directory preserves atomic state writes and leaves host defaults unchanged', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-container-state-'));
  const previous = process.env.BIZOBS_STATE_DIR;
  context.after(() => {
    if (previous === undefined) delete process.env.BIZOBS_STATE_DIR;
    else process.env.BIZOBS_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  delete process.env.BIZOBS_STATE_DIR;
  assert.equal(runtimeStatePath('/legacy', '.journey-loads.json'), '/legacy/.journey-loads.json');
  process.env.BIZOBS_STATE_DIR = path.join(directory, 'persisted');
  const stateFile = getServiceStateFilePath('/legacy');
  assert.equal(stateFile, path.join(directory, 'persisted', '.service-state.json'));
  await persistServiceStateAtomic(stateFile, { activeServices: { Checkout: { companyName: 'Test' } }, dormantServices: {} });
  await persistServiceStateAtomic(stateFile, { activeServices: { Checkout: { companyName: 'Updated' } }, dormantServices: {} });
  assert.equal(loadServiceState(stateFile).activeServices.Checkout.companyName, 'Updated');
});

test('container image context excludes credentials, private state and local runtimes', () => {
  const patterns = fs.readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').split('\n').map(line => line.trim());
  for (const required of ['.env', '.env.*', 'setup.conf', '.dt-credentials.json', '.journey-loads.json*',
    '.service-state*.json', '.dt-app/.tokens.json', 'edgeconnect/edgeConnect.yaml', '.venv', 'dist']) {
    assert.ok(patterns.includes(required), `Missing image-context exclusion: ${required}`);
  }
});

test('baseline reports delivered throughput, skipped ticks and resets accurately', () => {
  const initial = { id: 'load-1', companyName: 'Very', journeyType: 'Checkout', executionEngine: 'manual',
    stepsCount: 6, ratePerMinute: 10, iterations: 20, success: 19, errors: 0, skipped: 20 };
  const final = { ...initial, iterations: 25, success: 24, skipped: 25 };
  const result = summarizeLoads([initial], [final], 60)[0];
  assert.equal(result.completedPerMinute, 5);
  assert.equal(result.skippedTicks, 5);
  assert.equal(result.configuredRatePerMinute, 10);
  assert.equal(summarizeLoads([initial], [{ ...final, id: 'restarted' }], 60)[0].completed, null);
});

test('baseline process stat handles spaces in process names and p95 uses measured samples', () => {
  const fields = Array.from({ length: 25 }, () => '0');
  fields[0] = 'S'; fields[11] = '120'; fields[12] = '30'; fields[19] = '5000';
  assert.deepEqual(parseProcessStat(`123 (worker with spaces) ${fields.join(' ')}`), { cpuTicks: 150, startTicks: '5000' });
  assert.equal(percentile([5, 1, 2, 3, 4], 0.95), 5);
  assert.equal(percentile([], 0.95), null);
});

test('baseline separates CPU cores and pressure increments from lifetime counters', () => {
  assert.deepEqual(cgroupWindow({ cpuUsageUsec: 1000000, memoryEvents: { high: 100, oom: 0 } },
    { cpuUsageUsec: 31000000, memoryEvents: { high: 105, oom: 0 } }, 60),
  { averageCpuCores: 0.5, memoryEventsDelta: { high: 5, oom: 0 } });
  assert.equal(cgroupWindow(null, null, 60), null);
});

test('baseline trace summary distinguishes resolved parents from missing boundaries', () => {
  const summary = summarizeTrace([
    { 'span.id': 'root', 'span.kind': 'server', 'service.name': 'Checkout' },
    { 'span.id': 'child', 'span.parent_id': 'root', 'span.kind': 'client', 'service.name': 'Checkout' },
    { 'span.id': 'remote', 'span.parent_id': 'not-exported', 'span.kind': 'server', 'service.name': 'Payment' },
  ]);
  assert.deepEqual(summary, { spans: 3, serverServices: ['Checkout', 'Payment'],
    resolvedParentLinks: 1, unresolvedParentLinks: 1, possiblyTruncated: false });
});

function temporaryStore(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-loads-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'loads.json');
  return { filePath, store: new JourneyLoadStore(filePath) };
}

test('100 complete journeys survive reload with their modes, fields and rates', context => {
  const { filePath, store } = temporaryStore(context);
  for (let index = 0; index < 100; index++) {
    store.upsert({
      journey: {
        companyName: 'The Very Group',
        journeyType: `Journey ${index}`,
        executionEngine: index % 2 ? 'agentic' : 'manual',
        steps: [{ stepName: 'Checkout', additionalFields: { currency: 'GBP' } }],
        additionalFields: { basketValue: 99 },
      },
      ratePerMinute: index % 2 ? 1 : 10,
    });
  }
  assert.deepEqual(new JourneyLoadStore(filePath).list(), store.list());
  assert.equal(store.list().length, 100);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('intentional stop stays stopped after restart and expired loads are not restored', context => {
  const { filePath, store } = temporaryStore(context);
  const journey = { companyName: 'Very', journeyType: 'Checkout' };
  store.upsert({ journey, ratePerMinute: 10 });
  store.remove(journeyLoadKey(journey));
  assert.deepEqual(new JourneyLoadStore(filePath).list(), []);
  store.upsert({ journey, ratePerMinute: 10, endAt: 100 });
  assert.equal(store.list(99).length, 1);
  assert.equal(store.list(100).length, 0);
});

test('manual and agentic journeys have separate identities', () => {
  const journey = { companyName: 'Very', journeyType: 'Checkout' };
  assert.notEqual(journeyLoadKey(journey), journeyLoadKey({ ...journey, executionEngine: 'agentic' }));
});

test('capacity bounds 100 journeys and prevents overlapping iterations', () => {
  const capacity = new JourneyLoadCapacity({ manual: 16, agentic: 2 });
  const releases = [];
  for (let index = 0; index < 100; index++) {
    const release = capacity.acquire(`journey-${index}`, index % 2 ? 'agentic' : 'manual');
    if (release) releases.push(release);
  }
  assert.deepEqual(capacity.status().inFlight, { manual: 16, agentic: 2 });
  assert.equal(capacity.acquire('journey-0', 'manual'), null);
  releases.forEach(release => { release(); release(); });
  assert.deepEqual(capacity.status().inFlight, { manual: 0, agentic: 0 });
  assert.equal(typeof capacity.acquire('journey-0', 'manual'), 'function');
});

test('corrupt state is reported rather than silently discarding desired loads', context => {
  const { filePath } = temporaryStore(context);
  fs.writeFileSync(filePath, '{');
  assert.throws(() => new JourneyLoadStore(filePath));
});

test('bounded FIFO gives every journey a turn without duplicate pending work', () => {
  const capacity = new JourneyLoadCapacity({ manual: 16, agentic: 2 });
  const started = [];
  const releases = [];
  for (let index = 0; index < 100; index++) {
    assert.equal(capacity.enqueue(`journey-${index}`, 'agentic', release => {
      started.push(index);
      releases.push(release);
    }), true);
    assert.equal(capacity.enqueue(`journey-${index}`, 'agentic', () => {}), false);
  }
  assert.equal(capacity.status().queued.agentic, 98);
  while (releases.length) releases.shift()();
  assert.deepEqual(started, Array.from({ length: 100 }, (_, index) => index));
  assert.equal(capacity.status().queued.agentic, 0);
  assert.equal(capacity.status().inFlight.agentic, 0);
});

test('real load API admits 100 journeys, bounds execution and restores them after restart', { timeout: 35000 }, async context => {
  const { filePath } = temporaryStore(context);
  process.env.BIZOBS_JOURNEY_LOAD_STATE_FILE = filePath;
  process.env.LOADRUNNER_MEMORY_BUDGET_MB = '128000';
  const originalLog = console.log;
  console.log = () => {};
  context.after(() => { console.log = originalLog; });
  const seen = new Set();
  const executing = { manual: 0, agentic: 0 };
  const peak = { manual: 0, agentic: 0 };
  let complete;
  const allExecuted = new Promise(resolve => { complete = resolve; });
  async function createServer(module) {
    const app = express();
    app.use(express.json());
    app.use('/api/loadrunner-service', module.default);
    app.post('/api/journey-simulation/simulate-journey', (req, res) => {
      const mode = req.body.journey.executionEngine;
      executing[mode]++;
      peak[mode] = Math.max(peak[mode], executing[mode]);
      setTimeout(() => {
        executing[mode]--;
        seen.add(req.body.journey.journeyType);
        res.json({ success: true });
        if (seen.size === 100) complete();
      }, 10);
    });
    const server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    context.after(() => server.close());
    process.env.MAIN_SERVER_PORT = String(server.address().port);
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  }
  const firstModule = await import('../routes/loadrunner-service.js?capacity-first');
  const first = await createServer(firstModule);
  for (let index = 0; index < 100; index++) {
    const response = await fetch(`${first.base}/api/loadrunner-service/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ journey: { companyName: 'Isolated capacity test', journeyType: `Journey ${index}`,
        executionEngine: index % 2 ? 'agentic' : 'manual', steps: [{ stepName: 'Test', serviceName: 'TestService' }],
        additionalFields: { currency: 'GBP', preserved: true } }, ratePerMinute: 1 }),
    });
    assert.equal(response.status, 200);
  }
  await allExecuted;
  assert.equal(seen.size, 100);
  assert.ok(peak.manual <= 16 && peak.agentic <= 2);
  const originalLoads = new JourneyLoadStore(filePath).list();
  assert.equal(originalLoads.length, 100);
  const rejected = await fetch(`${first.base}/api/loadrunner-service/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ journey: { companyName: 'Test', journeyType: 'Overflow', steps: [{ stepName: 'Test' }] } }),
  });
  assert.equal(rejected.status, 429);
  firstModule.stopJourneyLoads({ preserveDesiredState: true });
  await new Promise(resolve => first.server.close(resolve));
  const secondModule = await import('../routes/loadrunner-service.js?capacity-restart');
  const second = await createServer(secondModule);
  context.after(() => secondModule.stopJourneyLoads());
  await secondModule.restoreJourneyLoads(second.server.address().port);
  const status = await (await fetch(`${second.base}/api/loadrunner-service/status`)).json();
  assert.equal(status.activeTests, 100);
  assert.deepEqual(new JourneyLoadStore(filePath).list(), originalLoads);
  secondModule.stopJourneyLoads();
  assert.equal(new JourneyLoadStore(filePath).list().length, 0);
  context.diagnostic(JSON.stringify({ admitted: 100, executed: seen.size, restored: status.activeTests, peak }));
});

test('worker memory budget rejects a journey before persistence or execution', async context => {
  const { filePath } = temporaryStore(context);
  process.env.BIZOBS_JOURNEY_LOAD_STATE_FILE = filePath;
  process.env.LOADRUNNER_MEMORY_BUDGET_MB = '600';
  const module = await import('../routes/loadrunner-service.js?memory-limit');
  const app = express();
  app.use(express.json());
  app.use('/api/loadrunner-service', module.default);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/loadrunner-service/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ journey: { companyName: 'Test', journeyType: 'Too large', executionEngine: 'agentic',
      steps: Array.from({ length: 6 }, (_, index) => ({ stepName: `Step ${index}` })) } }),
  });
  assert.equal(response.status, 429);
  assert.equal(new JourneyLoadStore(filePath).list().length, 0);
  const status = await (await fetch(`http://127.0.0.1:${server.address().port}/api/loadrunner-service/status`)).json();
  assert.equal(status.activeTests, 0);
});