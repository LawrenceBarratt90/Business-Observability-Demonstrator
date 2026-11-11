import crypto from 'node:crypto';
import { context, propagation } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';

export function executeManualJourney(journey, options = {}) {
  return executePooledJourney(journey, options, 'manual');
}

export function executeAgenticJourney(journey, options = {}) {
  return executePooledJourney(journey, options, 'agentic');
}

export function shouldRegisterPooledJourney(body, headers = {}) {
  if (headers['x-loadrunner-test'] === 'true' || body.loadRunnerTest === true) return false;
  if (body.registerOnly !== undefined) return body.registerOnly === true;
  const journey = body.journey || body.journeyData || body.aiJourney || body;
  return Boolean(body.userEmail || body.userName) || journey.executionEngine === 'agentic' ||
    journey.executionBackend === 'agentic-pool';
}

export function prepareUiJourneyBaseline(journey) {
  const baseline = structuredClone(journey);
  const disableFaults = fields => ({ ...(fields || {}), semanticFaultEmitException: false, hasError: false });
  baseline.demoBaseline = true;
  baseline.additionalFields = disableFaults(baseline.additionalFields);
  baseline.hasError = false;
  baseline.steps = (baseline.steps || []).map(step => ({ ...step, hasError: false,
    ...(step.additionalFields ? { additionalFields: disableFaults(step.additionalFields) } : {}),
    ...(step.chaosDirective ? { chaosDirective: { ...step.chaosDirective, enabled: false } } : {}),
  }));
  return baseline;
}

export async function registerPooledJourney(journey, { startUrl, ratePerMinute = 1, fetchImpl = fetch } = {}) {
  const baseline = prepareUiJourneyBaseline(journey);
  const response = await fetchImpl(startUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ journey: baseline, ratePerMinute }), signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok || data.success === false || !data.loadTestId) {
    return { statusCode: response.ok ? 502 : response.status, body: {
      success: false, error: data.error || 'Journey registration failed', executionBackend: journey.executionBackend,
    } };
  }
  const journeyId = journey.journeyId || data.loadTestId;
  return { statusCode: 200, body: {
    success: true, journeyRegistered: true, executionStatus: 'scheduled', journeyId,
    companyName: journey.companyName, executionBackend: journey.executionBackend,
    journey: { ...baseline, journeyId }, continuousGeneration: { ...data, active: true },
  } };
}

async function executePooledJourney(journey, {
  workerUrl,
  authToken,
  journeyId = crypto.randomUUID(),
  correlationId = crypto.randomUUID(),
  customerProfile = journey.customerProfile || {},
  traceMetadata = journey.traceMetadata || {},
  additionalFields = journey.additionalFields || {},
  timeoutMs = 120000,
  incomingHeaders = {},
  traceDispatch,
  forwardSteps = false,
  signal,
  stepOffset = 0,
  priorResults = {},
  allSteps = journey.steps,
} = {}, engine) {
  const backend = `${engine}-pool`;
  if (!workerUrl || !authToken) throw new Error('Worker URL and authentication are required');
  if ((journey.executionEngine || 'manual') !== engine || !Array.isArray(journey.steps) || !journey.steps.length) {
    throw new Error(`Pooled ${engine} execution requires a nonempty matching journey definition`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error('Execution timeout must be positive');
  const deadlineEpochMs = Date.now() + timeoutMs;
  const results = [];
  const previousResults = structuredClone(priorResults);
  let fields = structuredClone(additionalFields);
  let traceparent = incomingHeaders.traceparent;
  let tracestate = incomingHeaders.tracestate;
  for (let index = 0; index < journey.steps.length; index++) {
    signal?.throwIfAborted();
    const step = journey.steps[index];
    if (!step.stepName || !step.serviceName) throw new Error('Pooled step definitions require explicit stepName and serviceName');
    const executionId = `${journeyId}:${index + stepOffset}`;
    let response;
    do {
      const remaining = deadlineEpochMs - Date.now();
      if (remaining <= 0) throw new Error('Pooled journey deadline expired');
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}`, 'x-correlation-id': correlationId };
      if (traceparent) headers.traceparent = traceparent;
      if (tracestate) headers.tracestate = tracestate;
      if (!traceparent) propagation.inject(context.active(), headers);
      const callerStep = forwardSteps ? allSteps[index + stepOffset - 1] : undefined;
      const requestUrl = new URL(callerStep ? '/v1/steps/dispatch' : '/v1/steps/execute', workerUrl);
      const send = () => context.with(suppressTracing(context.active()), () => fetch(requestUrl, {
        method: 'POST', headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining),
        body: JSON.stringify({
          journey: { ...journey, steps: allSteps }, step, callerStep, executionId,
          payload: { journeyId, correlationId, customerProfile, traceMetadata, additionalFields: fields,
            previousResults, deadlineEpochMs, stepIndex: index + stepOffset + 1, totalSteps: allSteps.length,
            estimatedDuration: step.estimatedDuration, businessRationale: step.businessRationale,
            substeps: step.substeps, description: step.description, category: step.category,
            hasError: step.hasError || false, errorMessage: step.errorMessage,
            errorConfig: journey.errorConfig, thinkTimeMs: 1 },
        }),
      }));
      response = traceDispatch
        ? await traceDispatch({ journey, step: callerStep || step, url: requestUrl, headers, executionId, journeyId }, send)
        : await send();
      if (response.status === 429) {
        await response.arrayBuffer();
        await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, deadlineEpochMs - Date.now()))));
      }
    } while (response.status === 429);
    const result = await response.json();
    results.push(result);
    if (!response.ok || result.status === 'error' || result.status === 'failed') {
      const chaosOutcome = result.chaosOutcome === true && result.status === 'error' && result.stepName === step.stepName &&
        response.headers.get('x-worker-execution-id') === executionId;
      const metrics = result.result?.metrics;
      const modelOutcome = engine === 'agentic' && response.status === 422 && result.status === 'error' &&
        result.executionEngine === 'agentic' && result.decisionSource === 'model' && result.stepName === step.stepName &&
        typeof result.result?.stepCompleted === 'boolean' && Number.isInteger(result.result?.duration_actual_ms) &&
        typeof result.result?.output?.summary === 'string' && ['processed', 'succeeded', 'failed'].every(key => Number.isInteger(metrics?.[key]) && metrics[key] >= 0);
      return { success: false, journeyId, correlationId, status: 'failed', failedStep: step.stepName,
        completedSteps: index, totalSteps: journey.steps.length, steps: results, executionBackend: backend,
        httpStatus: response.status, modelOutcome, chaosOutcome,
        failureKind: chaosOutcome ? 'chaos' : response.status >= 500 || response.status === 408 ? 'infrastructure' : 'business' };
    }
    previousResults[step.stepName] = { status: result.status, metadata: result.metadata,
      result: result.result, error: result.error, duration: result.duration,
      additionalFields: result.additionalFields, stepName: result.stepName, service: result.serviceName || result.service };
    fields = result.additionalFields || fields;
    traceparent = response.headers.get('traceparent') || traceparent;
    tracestate = response.headers.get('tracestate') || tracestate;
  }
  return { success: true, journeyId, correlationId, status: 'completed', completedSteps: results.length,
    totalSteps: journey.steps.length, steps: results, additionalFields: fields, traceContext: { traceparent, tracestate }, executionBackend: backend };
}