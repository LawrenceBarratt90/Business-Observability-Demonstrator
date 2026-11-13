import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildInternalServiceName } from '../../lib/normalizers.js';
import { createWorkerTelemetry } from './telemetry.js';
import { createEventSink } from './event-sink.js';
import { requestBodyForEvent } from './event-body.js';

const require = createRequire(import.meta.url);
const { mountStepService } = require('../../services/runtime/dynamic-step-service.js');

function authorized(header, token) {
  const supplied = Buffer.from(String(header || '').replace(/^Bearer /, ''));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

export function createManualWorker({ authToken, maxConcurrency = 8, maxHandlers = 1024, telemetry = null, eventSink = null, forwardUrl } = {}) {
  if (!authToken || authToken.length < 32) throw new Error('Manual worker requires an authentication token of at least 32 characters');
  if (![maxConcurrency, maxHandlers].every(value => Number.isInteger(value) && value > 0)) throw new Error('Worker limits must be positive integers');
  const app = express();
  const handlers = new Map();
  const activeHandlers = new Map();
  const active = new Set();
  const forwards = new Set();
  let draining = false;
  app.get('/health', (req, res) => res.status(draining ? 503 : 200).json({ status: draining ? 'draining' : 'ok',
    mode: 'manual', active: active.size, forwarding: forwards.size, handlers: handlers.size, maxConcurrency, maxHandlers }));
  app.use((req, res, next) => authorized(req.headers.authorization, authToken)
    ? next() : res.status(401).json({ error: 'Worker authentication required' }));
  app.use(express.json({ limit: '1mb' }));
  app.post('/v1/steps/dispatch', async (req, res) => {
    const { journey, callerStep, step, payload = {}, executionId } = req.body || {};
    const index = payload.stepIndex - 1;
    const expectedCaller = journey?.steps?.[index - 1];
    const expectedTarget = journey?.steps?.[index];
    if ((journey?.executionEngine || 'manual') !== 'manual' || !journey?.companyName || !journey?.journeyType ||
        !Number.isInteger(index) || index < 1 || !expectedCaller || !expectedTarget ||
        callerStep?.serviceName !== expectedCaller.serviceName || callerStep?.stepName !== expectedCaller.stepName ||
        step?.serviceName !== expectedTarget.serviceName || step?.stepName !== expectedTarget.stepName ||
        executionId !== `${payload.journeyId}:${index}` || !payload.journeyId) {
      return res.status(400).json({ error: 'Handoff requires adjacent defined steps and matching run identity' });
    }
    if (draining) return res.status(503).json({ error: 'Worker draining' });
    if (forwards.has(executionId)) return res.status(409).json({ error: 'Handoff already in flight' });
    if (forwards.size >= maxConcurrency) return res.status(429).json({ error: 'Handoff concurrency limit reached' });
    const remaining = Number(payload.deadlineEpochMs) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return res.status(408).json({ error: 'Handoff deadline expired' });
    const serviceName = buildInternalServiceName(callerStep.serviceName, journey.companyName, journey.journeyType);
    const targetService = buildInternalServiceName(step.serviceName, journey.companyName, journey.journeyType);
    const url = new URL(`/v1/services/${encodeURIComponent(targetService)}/process`, forwardUrl || `http://127.0.0.1:${req.socket.localPort}`);
    let handoff;
    forwards.add(executionId);
    try {
      handoff = telemetry?.startStep({ headers: req.headers, serviceName, journey, step: callerStep, payload,
        executionId: `${executionId}:forward`, route: '/v1/steps/dispatch' });
      const send = traceHeaders => fetch(url, { method: 'POST', headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${authToken}`, ...traceHeaders,
      }, body: JSON.stringify({ journey, step, payload, executionId }), signal: AbortSignal.timeout(remaining) });
      const response = handoff ? await handoff.forward({ url, targetService }, send) : await send(req.headers.traceparent ? { traceparent: req.headers.traceparent } : {});
      const body = await response.json();
      for (const header of ['traceparent', 'tracestate', 'x-service-name', 'x-worker-execution-id']) {
        const value = response.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      handoff?.finish(body, response.status);
      return res.status(response.status).json(body);
    } catch {
      handoff?.finish({ error: 'Step handoff failed' }, 502);
      return res.status(502).json({ error: 'Step handoff failed; execution outcome may be uncertain' });
    } finally { forwards.delete(executionId); }
  });
  app.post(['/v1/steps/execute', '/v1/services/:logicalService/process'], (req, res) => {
    const { journey, step, payload = {}, executionId } = req.body || {};
    if (!journey?.companyName || !journey.journeyType || !step?.stepName || !step.serviceName ||
        !executionId || typeof executionId !== 'string' || executionId.length > 200 ||
        !payload.journeyId || (journey.executionEngine || 'manual') !== 'manual') {
      return res.status(400).json({ error: 'Manual execution requires journey identity, step identity, executionId and payload.journeyId' });
    }
    if (draining) return res.status(503).json({ error: 'Worker draining' });
    if (active.has(executionId)) return res.status(409).json({ error: 'Execution already in flight' });
    if (active.size >= maxConcurrency) return res.status(429).json({ error: 'Worker concurrency limit reached' });
    if (payload.deadlineEpochMs && Date.now() >= payload.deadlineEpochMs) {
      return res.status(408).json({ error: 'Execution deadline expired' });
    }
    const serviceName = buildInternalServiceName(step.serviceName, journey.companyName, journey.journeyType);
    if (req.params.logicalService && req.params.logicalService !== serviceName) return res.status(400).json({ error: 'Logical service route does not match step identity' });
    const definitionVersion = journey.definitionVersion || crypto.createHash('sha256')
      .update(JSON.stringify({ step, domain: journey.domain, industryType: journey.industryType })).digest('hex');
    const key = JSON.stringify([journey.companyName, journey.journeyType, step.serviceName, step.stepName, definitionVersion]);
    if (!handlers.has(key)) {
      if (handlers.size >= maxHandlers) {
        const idle = [...handlers.keys()].find(candidate => !activeHandlers.get(candidate));
        if (!idle) return res.status(429).json({ error: 'Worker handler limit reached' });
        handlers.delete(idle);
      }
      const router = express.Router();
      mountStepService(router, serviceName, step.stepName, { pooled: true });
      handlers.set(key, router);
    } else {
      const handler = handlers.get(key);
      handlers.delete(key);
      handlers.set(key, handler);
    }
    let stepTrace;
    try {
      stepTrace = telemetry?.startStep({ headers: req.headers, serviceName, journey, step, payload, executionId });
    } catch {
      return res.status(503).json({ error: 'Worker telemetry unavailable' });
    }
    for (const [header, value] of Object.entries(stepTrace?.headers || {})) res.setHeader(header, value);
    active.add(executionId);
    activeHandlers.set(key, (activeHandlers.get(key) || 0) + 1);
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        active.delete(executionId);
        const count = (activeHandlers.get(key) || 1) - 1;
        if (count) activeHandlers.set(key, count);
        else activeHandlers.delete(key);
      }
    };
    const sendJson = res.json.bind(res);
    res.json = async body => {
      if (eventSink) {
        const traceparent = stepTrace?.headers.traceparent || req.headers.traceparent;
        const parts = String(traceparent || '').split('-');
        try {
          await eventSink({ traceparent, event: {
            specversion: '1.0', id: executionId, source: journey.companyName, type: step.stepName, time: new Date().toISOString(),
            data: { 'event.category': 'Business Observability Demonstrator', 'bizobs.event.id': executionId,
              'bizobs.trace.id': parts[1] || '', 'bizobs.span.id': parts[2] || '',
              companyName: journey.companyName, journeyType: journey.journeyType, journeyId: payload.journeyId,
              correlationId: payload.correlationId || payload.journeyId, stepName: step.stepName, serviceName,
              journeyStatus: body.status || (res.statusCode >= 400 ? 'error' : 'completed'), executionEngine: 'manual', executionBackend: 'manual-pool',
              chaosOutcome: body.chaosOutcome === true, chaosId: body.chaosId, chaosType: body.chaosType,
              chaosExpiresAt: body.chaosExpiresAt, chaosTargetServiceId: body.chaosTargetServiceId,
              additionalFields: body.additionalFields || req.body.additionalFields,
              rqBody: JSON.stringify(requestBodyForEvent(req.body, body, res.statusCode)), rsBody: JSON.stringify(body) },
          } });
        } catch {
          res.statusCode = 503;
          body = { status: 'error', error: 'Business event persistence unavailable', executionId };
        }
      }
      for (const [header, value] of Object.entries(stepTrace?.headers || {})) res.setHeader(header, value);
      stepTrace?.finish(body, res.statusCode);
      finish();
      return sendJson(body);
    };
    req.body = {
      ...structuredClone(payload),
      companyName: journey.companyName,
      journeyType: journey.journeyType,
      domain: journey.domain || 'default.com',
      industryType: journey.industryType || 'general',
      stepName: step.stepName,
      serviceName,
      baseServiceName: step.serviceName,
      steps: journey.steps || [step],
      stepDescription: step.description || '',
      stepCategory: step.category || '',
      additionalFields: structuredClone(payload.additionalFields || journey.additionalFields || {}),
      nextServices: [],
      servicePortMap: {},
      autoChain: false,
      chained: false,
    };
    req.correlationId = payload.correlationId || req.headers['x-correlation-id'] || crypto.randomUUID();
    req.serviceName = serviceName;
    req.dynatraceHeaders = {};
    for (const header of ['traceparent', 'tracestate']) {
      if (req.headers[header]) req.dynatraceHeaders[header] = req.headers[header];
    }
    res.setHeader('x-service-name', serviceName);
    res.setHeader('x-worker-execution-id', executionId);
    req.url = '/process';
    const execute = () => handlers.get(key).handle(req, res, error => {
      finish();
      if (!res.headersSent) res.status(error ? 500 : 404).json({ error: error?.message || 'Step handler unavailable' });
    });
    if (stepTrace) stepTrace.run(execute);
    else execute();
  });
  return { app, drain: () => { draining = true; }, status: () => ({ active: active.size, handlers: handlers.size, draining }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.WORKER_AUTH_TOKEN_FILE
    ? fs.readFileSync(process.env.WORKER_AUTH_TOKEN_FILE, 'utf8').trim() : process.env.WORKER_AUTH_TOKEN;
  const telemetry = createWorkerTelemetry({ endpoint: process.env.WORKER_OTLP_ENDPOINT,
    token: process.env.WORKER_OTLP_TOKEN_FILE ? fs.readFileSync(process.env.WORKER_OTLP_TOKEN_FILE, 'utf8').trim() : process.env.WORKER_OTLP_TOKEN,
    register: true });
  const eventSink = createEventSink({ url: process.env.EVENT_PUBLISHER_URL, authToken: token });
  const worker = createManualWorker({ authToken: token, maxConcurrency: Number(process.env.WORKER_MAX_CONCURRENCY || 8), telemetry, eventSink,
    forwardUrl: process.env.WORKER_FORWARD_URL || 'http://manual-worker:8090' });
  const server = worker.app.listen(Number(process.env.PORT || 8090), '0.0.0.0');
  const shutdown = () => {
    worker.drain();
    server.close(async () => {
      try { await telemetry?.shutdown(); process.exit(0); }
      catch { process.exit(1); }
    });
    setTimeout(() => process.exit(1), Number(process.env.WORKER_DRAIN_TIMEOUT_MS || 30000)).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}