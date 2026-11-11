import crypto from 'node:crypto';
import { executeManualJourney, executeAgenticJourney } from '../../services/worker-execution.js';
import { createSqsBroker } from './sqs.js';

export function createSchedulerRuntime({ store, workers, manualConcurrency = 2, agenticConcurrency = 1,
  leaseSeconds = 120, tickMillis = 500, agenticTimeoutMs = 420000,
  execute = { manual: executeManualJourney, agentic: executeAgenticJourney },
  telemetry = null,
  queues = null, region, brokerFactory = createSqsBroker }) {
  const owner = crypto.randomUUID();
  const broker = queues ? brokerFactory({ store, queues, region, owner, leaseSeconds }) : null;
  const active = new Map();
  const activeByMode = { manual: 0, agentic: 0 };
  const limits = { manual: manualConcurrency, agentic: agenticConcurrency };
  if (Object.values(limits).some(value => !Number.isInteger(value) || value < 1)) throw new Error('Scheduler concurrency must be positive');
  if (!Number.isFinite(agenticTimeoutMs) || agenticTimeoutMs < 1) throw new Error('Agentic execution timeout must be positive');
  let stopping = false;
  let ticking = false;
  let lastPrune = 0;
  let failures = 0;

  const executeRun = async (run, delivery) => {
    const abort = new AbortController();
    let runTrace;
    let succeeded = false;
    let heartbeatBusy = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      try {
        if (!await store.renew(run, leaseSeconds)) abort.abort(new Error('Execution lease or generation lost'));
        else await delivery?.renew();
      }
      catch { abort.abort(new Error('Datastore heartbeat unavailable')); }
      finally { heartbeatBusy = false; }
    }, Math.max(1000, leaseSeconds * 1000 / 4));
    heartbeat.unref();
    try {
      runTrace = telemetry?.startRun(run);
      if (runTrace) run.trace_headers = runTrace.headers;
      for (let index = run.next_step; index < run.definition.steps.length; index++) {
        if (stopping) {
          if (!await store.release(run)) await store.finish(run, 'cancelled');
          return;
        }
        if (!await store.renew(run, leaseSeconds)) {
          await store.finish(run, 'cancelled');
          return;
        }
        const step = run.definition.steps[index];
        const result = await execute[run.mode]({ ...run.definition, steps: [step] }, {
          ...workers[run.mode], journeyId: run.id, correlationId: run.id, stepOffset: index,
          allSteps: run.definition.steps, priorResults: run.previous_results, additionalFields: run.fields,
          incomingHeaders: run.trace_headers, traceDispatch: telemetry?.dispatch,
          signal: abort.signal, timeoutMs: run.mode === 'agentic' ? agenticTimeoutMs : 60000,
        });
        if (!result.success) {
          const response = result.steps?.at(-1);
          const fields = response?.additionalFields || {};
          const directive = step.chaosDirective;
          await store.finish(run, result.failureKind === 'infrastructure' ? 'uncertain' : 'failed', {
            failureKind: result.failureKind || 'business', failedStep: step.stepName, httpStatus: result.httpStatus,
            modelOutcome: result.modelOutcome === true,
            chaosOutcome: result.chaosOutcome === true,
            faultType: fields.semanticFaultType || (directive?.enabled === true ? directive.faultType : null),
            explicitFault: result.chaosOutcome === true || fields.semanticFaultEmitException === true && fields.semanticFaultStepName === step.stepName || directive?.enabled === true,
          });
          return;
        }
        const response = result.steps[0];
        const previousResults = { ...run.previous_results, [step.stepName]: {
          status: response.status, result: response.result, metadata: response.metadata,
          additionalFields: response.additionalFields, error: response.error, duration: response.duration,
          stepName: step.stepName, service: response.serviceName || response.service,
        } };
        const fields = result.additionalFields || run.fields;
        const traceHeaders = result.traceContext || run.trace_headers;
        if (!await store.checkpoint(run, { nextStep: index + 1, previousResults, fields, traceHeaders })) {
          await store.finish(run, 'cancelled');
          return;
        }
        run.next_step = index + 1;
        run.previous_results = previousResults;
        run.fields = fields;
        run.trace_headers = traceHeaders;
      }
      await store.finish(run, 'completed');
      succeeded = true;
    } catch {
      failures++;
      await store.finish(run, 'uncertain').catch(() => {});
    } finally {
      runTrace?.finish(succeeded);
      clearInterval(heartbeat);
      if (delivery) {
        const row = (await store.pool.query('SELECT state FROM runs WHERE id=$1', [run.id]).catch(() => ({ rows: [] }))).rows[0];
        if (row && !['active', 'pending', 'queued'].includes(row.state)) await delivery.ack().catch(() => { failures++; });
      }
      active.delete(run.id);
      activeByMode[run.mode]--;
    }
  };

  const tick = async () => {
    if (ticking || stopping) return;
    ticking = true;
    try {
      await store.tick();
      if (broker) await broker.dispatch();
      for (const mode of ['manual', 'agentic']) {
        while (!stopping && activeByMode[mode] < limits[mode]) {
          const delivery = broker ? await broker.receive(mode) : null;
          const run = broker ? delivery?.run : await store.claim(mode, owner, leaseSeconds);
          if (!run) break;
          activeByMode[mode]++;
          const task = executeRun(run, delivery).catch(() => { failures++; });
          active.set(run.id, task);
        }
      }
      if (Date.now() - lastPrune > 60000) { await store.prune(); lastPrune = Date.now(); }
    } catch { failures++; }
    finally { ticking = false; }
  };
  const timer = setInterval(() => { void tick(); }, tickMillis);
  timer.unref();
  void tick();
  return {
    status: () => ({ owner, active: { ...activeByMode }, limits: { ...limits }, stopping, failures }),
    async close() {
      stopping = true;
      clearInterval(timer);
      await Promise.allSettled([...active.values()]);
      broker?.close();
    },
  };
}