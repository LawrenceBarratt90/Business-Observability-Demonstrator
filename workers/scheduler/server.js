import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SchedulerStore } from './store.js';
import { createSchedulerRuntime } from './runtime.js';
import { projectPooledInventory } from '../../services/pooled-inventory.js';
import { executeManualJourney, executeAgenticJourney } from '../../services/worker-execution.js';
import { createDispatchTelemetry } from './telemetry.js';

const token = fs.readFileSync(process.env.WORKER_AUTH_TOKEN_FILE, 'utf8').trim();
if (token.length < 32) throw new Error('Scheduler authentication is required');
const password = fs.readFileSync(process.env.PGPASSWORD_FILE, 'utf8').trim();
const store = new SchedulerStore({ host: process.env.PGHOST || 'postgres', user: process.env.PGUSER || 'bizobs',
  database: process.env.PGDATABASE || 'bizobs', password, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: true } : false }, {
  uncertainRunRetentionMs: Number(process.env.SCHEDULER_UNCERTAIN_RUN_RETENTION_MS || 15 * 60_000),
});
await store.initialize();
const telemetry = createDispatchTelemetry({ endpoint: process.env.SCHEDULER_OTLP_ENDPOINT });
const runtime = createSchedulerRuntime({ store, workers: {
  manual: { workerUrl: process.env.MANUAL_WORKER_URL, authToken: token, forwardSteps: process.env.SCHEDULER_STEP_HANDOFFS === 'true' },
  agentic: { workerUrl: process.env.AGENTIC_WORKER_URL, authToken: token, forwardSteps: process.env.SCHEDULER_STEP_HANDOFFS === 'true' },
}, manualConcurrency: Number(process.env.SCHEDULER_MANUAL_CONCURRENCY || 2),
agenticConcurrency: Number(process.env.SCHEDULER_AGENTIC_CONCURRENCY || 1),
agenticTimeoutMs: Number(process.env.SCHEDULER_AGENTIC_STEP_TIMEOUT_MS || 420000),
queues: process.env.SCHEDULER_QUEUE_MODE === 'sqs' ? { manual: process.env.SQS_MANUAL_QUEUE_URL, agentic: process.env.SQS_AGENTIC_QUEUE_URL } : null,
region: process.env.AWS_REGION, telemetry });
let stopping = false;
const server = http.createServer(async (req, res) => {
  const respond = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, 'http://scheduler');
  try {
    if (url.pathname === '/health' && req.method === 'GET') {
      await store.pool.query('SELECT 1');
      return respond(stopping ? 503 : 200, { status: stopping ? 'draining' : 'ok', durable: true, runtime: runtime.status() });
    }
    const supplied = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return respond(401, { error: 'Scheduler authentication required' });
    if (stopping) return respond(503, { error: 'Scheduler draining' });
    if (url.pathname === '/v1/loads' && req.method === 'GET') return respond(200, { ...await store.status(), runtime: runtime.status() });
    if (url.pathname === '/v1/inventory' && req.method === 'GET') {
      const health = {};
      await Promise.all(['manual', 'agentic'].map(async mode => {
        try {
          const response = await fetch(new URL('/health', mode === 'manual' ? process.env.MANUAL_WORKER_URL : process.env.AGENTIC_WORKER_URL),
            { signal: AbortSignal.timeout(5000) });
          if (response.ok) health[mode] = await response.json();
        } catch {}
      }));
      const records = (await store.pool.query(`SELECT j.*,coalesce(r.uncertain,0)::int AS uncertain FROM journeys j
        LEFT JOIN LATERAL (SELECT count(*) AS uncertain FROM runs WHERE journey_key=j.key AND state='uncertain') r ON true`)).rows;
      return respond(200, { items: projectPooledInventory(records, health), pools: health });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) return respond(413, { error: 'Load payload limit reached' });
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.method === 'POST' && ['/v1/services/start', '/v1/services/stop'].includes(url.pathname)) {
      const records = (await store.pool.query('SELECT * FROM journeys WHERE ($1::text IS NULL OR lower(definition->>\'companyName\')=lower($1))',
        [body.companyName || null])).rows;
      const items = projectPooledInventory(records, { manual: { status: 'ok' }, agentic: { status: 'ok' } });
      const matches = items.filter(item => item.serviceName === body.serviceName);
      if (matches.length !== 1) return respond(matches.length ? 409 : 404, { error: 'Logical service identity must identify one journey' });
      const item = matches[0];
      if (url.pathname.endsWith('/stop')) return respond(200, { ok: true, stoppedCount: await store.stop({ key: item.loadTestId }),
        scope: 'journey', journeyType: item.journeyType, workerStopped: false });
      const record = records.find(record => record.key === item.loadTestId);
      return respond(200, { ok: true, ...await store.start({ journey: record.definition, ratePerMinute: record.rate }),
        scope: 'journey', journeyType: item.journeyType, workerRestarted: false });
    }
    if (req.method === 'POST' && url.pathname === '/v1/journeys/execute') {
      const agentic = body.journey?.executionEngine === 'agentic';
      if (!['manual', 'agentic'].includes(body.journey?.executionEngine) || body.journey.executionBackend !== (agentic ? 'agentic-pool' : 'manual-pool')) {
        return respond(400, { error: 'Explicit matching pooled engine and backend required' });
      }
      const execute = agentic ? executeAgenticJourney : executeManualJourney;
      const journeyId = body.journeyId || body.journey.journeyId || crypto.randomUUID();
      const runTrace = telemetry?.startRun({ id: journeyId, definition: body.journey,
        mode: body.journey.executionEngine, trace_headers: body.traceHeaders || {} }, { http: true });
      let result;
      try {
        result = await execute(body.journey, { workerUrl: agentic ? process.env.AGENTIC_WORKER_URL : process.env.MANUAL_WORKER_URL,
        authToken: token, journeyId, correlationId: body.correlationId,
        customerProfile: body.customerProfile || body.journey.customerProfile || {},
        traceMetadata: body.traceMetadata || body.journey.traceMetadata || {},
        additionalFields: body.additionalFields || body.journey.additionalFields || {},
        incomingHeaders: runTrace?.headers || body.traceHeaders || {}, traceDispatch: telemetry?.dispatch,
        forwardSteps: process.env.SCHEDULER_STEP_HANDOFFS === 'true',
        timeoutMs: agentic ? 480000 : 120000 });
      } finally { runTrace?.finish(result?.success === true); }
      return respond(result.success ? 200 : 422, result);
    }
    if (req.method === 'POST' && url.pathname === '/v1/loads/start') {
      const duration = body.durationSeconds;
      if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0)) return respond(400, { error: 'Duration must be positive' });
      const started = await store.start({ journey: body.journey, ratePerMinute: Number(body.ratePerMinute || 1),
        endAt: duration ? Date.now() + duration * 1000 : null });
      return respond(200, { success: true, loadTestId: started.key, ...started,
        ratePerMinute: Number(body.ratePerMinute || 1), stepsCount: body.journey.steps.length });
    }
    if (req.method === 'POST' && url.pathname === '/v1/loads/stop') {
      return respond(200, { success: true, stoppedCount: await store.stop(body) });
    }
    if (req.method === 'POST' && url.pathname === '/v1/runs/resolve') {
      return respond(200, { resolved: await store.resolveUncertain(body.runId, body.action) });
    }
    respond(404, { error: 'Unknown scheduler operation' });
  } catch (error) {
    const validation = /journey|rate|expiry|duration|terminal|supported|limit/i.test(error.message);
    respond(validation ? 400 : 503, { error: validation ? error.message : 'Durable scheduler operation unavailable' });
  }
});
server.listen(Number(process.env.PORT || 8093), '0.0.0.0');
const close = async () => {
  if (stopping) return;
  stopping = true;
  server.close();
  const deadline = setTimeout(() => process.exit(1), 35000);
  deadline.unref();
  await runtime.close();
  await telemetry?.shutdown();
  await store.close();
  clearTimeout(deadline);
  process.exit(0);
};
process.once('SIGTERM', close);
process.once('SIGINT', close);