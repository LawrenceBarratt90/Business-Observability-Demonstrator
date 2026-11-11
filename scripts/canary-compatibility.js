import assert from 'node:assert/strict';
import { buildInternalServiceName } from '../lib/normalizers.js';

const base = 'http://127.0.0.1:8088/api';
const journey = { companyName: 'Container Canary', journeyType: 'UI and Chaos Proof', executionEngine: 'manual', executionBackend: 'manual-pool',
  additionalFields: { canaryMarker: 'ui-chaos-proof', currency: 'GBP', orderTotal: 42.5 },
  steps: [{ stepName: 'Checkout', serviceName: 'CheckoutService', category: 'Revenue' },
    { stepName: 'Confirmation', serviceName: 'ConfirmationService', category: 'Fulfilment' }] };
const target = buildInternalServiceName(journey.steps[0].serviceName, journey.companyName, journey.journeyType);
let loadTestId;
async function request(endpoint, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', 'x-loadrunner-test': 'true' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  return { status: response.status, data: await response.json() };
}
try {
  const start = await request('/loadrunner-service/start', { journey, ratePerMinute: 0.001 });
  assert.equal(start.status, 200);
  loadTestId = start.data.loadTestId;
  const inventory = await request('/admin/services/inventory?scope=active&pageSize=200');
  assert.equal(inventory.status, 200);
  const steps = inventory.data.items.filter(item => item.loadTestId === loadTestId);
  assert.equal(steps.length, 2);
  assert.ok(steps.every(item => item.logicalService && item.pid === null && item.port === null));
  const grouped = await request('/admin/services/by-company?fresh=1');
  assert.ok(grouped.data.companies.some(item => item.companyName === journey.companyName && item.logicalServices));
  const flagged = await request('/feature_flag', { targetService: target, flags: { errors_per_transaction: 1,
    semanticFaultType: 'zero_order_total', semanticFaultStepName: 'Checkout', semanticFaultEmitException: true,
    semanticFaultExceptionClass: 'ZeroOrderTotalBusinessRuleError', semanticFaultExceptionMessage: 'Intentional pooled UI/chaos proof',
    semanticFaultHttpStatus: 422, hasError: true, orderTotal: 0 } });
  assert.equal(flagged.status, 200);
  const failed = await request('/journey-simulation/simulate-journey', { journey, loadRunnerTest: true });
  assert.equal(failed.data.success, false);
  assert.equal(failed.data.failedStep, 'Checkout');
  await request('/feature_flag/service/' + encodeURIComponent(target), undefined, 'DELETE');
  const recovered = await request('/journey-simulation/simulate-journey', { journey, loadRunnerTest: true });
  assert.equal(recovered.data.success, true);
  assert.equal(recovered.data.completedSteps, 2);
  const stopped = await request('/admin/services/stop', { serviceName: target });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.scope, 'journey');
  assert.equal(stopped.data.workerStopped, false);
  const dormant = await request('/admin/services/status');
  assert.ok(dormant.data.services.some(item => item.serviceName === target && item.dormant && item.logicalService));
  const restarted = await request('/admin/ensure-service', { serviceName: target, context: { companyName: journey.companyName } });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.data.scope, 'journey');
  assert.equal(restarted.data.workerRestarted, false);
  console.log(JSON.stringify({ logicalServices: steps.length, processMetadataTruthful: true, targetedFaultStoppedAt: failed.data.failedStep,
    recoveredSteps: recovered.data.completedSteps, pooledStartStopScope: 'journey', sharedWorkerUnchanged: true, liveBackendUnchanged: true }));
} finally {
  await request('/feature_flag/service/' + encodeURIComponent(target), undefined, 'DELETE').catch(() => {});
  if (loadTestId) await request('/loadrunner-service/stop', { loadTestId }).catch(() => {});
}