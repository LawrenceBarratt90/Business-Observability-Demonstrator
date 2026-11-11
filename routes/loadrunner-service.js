import express from 'express';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JourneyLoadStore, JourneyLoadCapacity, journeyLoadKey, journeyMemoryBudget } from '../lib/journey-load-state.js';
import { runtimeStatePath } from '../lib/runtime-state.js';
import { captureFields } from '../services/field-repo.js';
const router = express.Router();
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loadStore = new JourneyLoadStore(process.env.BIZOBS_JOURNEY_LOAD_STATE_FILE || runtimeStatePath(projectRoot, '.journey-loads.json'));
const capacity = new JourneyLoadCapacity({
  manual: Number(process.env.LOADRUNNER_MANUAL_CONCURRENCY || 16),
  agentic: Number(process.env.LOADRUNNER_AGENTIC_CONCURRENCY || 2),
});
const maxActiveJourneys = Number(process.env.LOADRUNNER_MAX_ACTIVE_JOURNEYS || 100);
const memoryBudget = journeyMemoryBudget();
const stepMemoryMiB = {
  manual: Number(process.env.LOADRUNNER_MANUAL_STEP_MEMORY_MB || 80),
  agentic: Number(process.env.LOADRUNNER_AGENTIC_STEP_MEMORY_MB || 96),
};
if (!Number.isInteger(maxActiveJourneys) || maxActiveJourneys < 1 ||
    Object.values(stepMemoryMiB).some(value => !Number.isFinite(value) || value <= 0)) {
  throw new Error('Journey and memory limits must be positive numbers');
}
const reservedMemory = () => 512 * 1024 * 1024 + [...activeLoadTests.values()]
  .reduce((total, test) => total + test.memoryReservation, 0);
let shuttingDown = false;

async function schedulerRequest(endpoint, body) {
  const token = process.env.SCHEDULER_AUTH_TOKEN_FILE
    ? fs.readFileSync(process.env.SCHEDULER_AUTH_TOKEN_FILE, 'utf8').trim() : process.env.SCHEDULER_AUTH_TOKEN;
  if (!token) throw new Error('Scheduler authentication is not configured');
  const response = await fetch(new URL(endpoint, process.env.BIZOBS_SCHEDULER_URL), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Scheduler HTTP ${response.status}`);
  return data;
}

router.use(async (req, res, next) => {
  if (!process.env.BIZOBS_SCHEDULER_URL) return next();
  try {
    if (req.method === 'GET' && req.path === '/status') return res.json(await schedulerRequest('/v1/loads'));
    if (req.method === 'POST' && req.path === '/start') {
      if (shuttingDown || global.stoppingEverything) return res.status(409).json({ error: 'Controller is stopping' });
      const { journey, ratePerMinute, durationSeconds, durationMinutes, duration } = req.body;
      const seconds = durationSeconds ?? (durationMinutes !== undefined ? Number(durationMinutes) * 60 : duration);
      const result = await schedulerRequest('/v1/loads/start', { journey, ratePerMinute, durationSeconds: seconds });
      try { captureFields(journey.companyName, journey.journeyType, journey.additionalFields || {},
        journey.steps.map(step => step.serviceName), journey.steps.map(step => step.stepName)); }
      catch (error) { console.warn('[scheduler] Field schema capture failed:', error.message); }
      return res.json(result);
    }
    if (req.method === 'POST' && req.path === '/stop') {
      if (!req.body.loadTestId) return res.status(400).json({ error: 'loadTestId required' });
      return res.json(await schedulerRequest('/v1/loads/stop', { key: req.body.loadTestId }));
    }
    if (req.method === 'POST' && req.path === '/stop-all') return res.json(await schedulerRequest('/v1/loads/stop', {}));
    return res.status(404).json({ error: 'Unknown durable load operation' });
  } catch {
    return res.status(503).json({ error: 'Durable load scheduler operation failed; load state was not confirmed' });
  }
});

// Feature flag config cache - refreshed periodically from the API
let _featureFlagCache = { regenerate_every_n_transactions: 100 };

function globalFeatureFlagConfig() {
  return _featureFlagCache;
}

// Refresh the feature flag cache every 30 seconds
setInterval(() => {
  const req = http.request({
    hostname: 'localhost',
    port: process.env.MAIN_SERVER_PORT || 8080,
    path: '/api/feature_flag',
    method: 'GET',
    timeout: 5000
  }, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        if (parsed.flags) _featureFlagCache = parsed.flags;
      } catch (e) { /* ignore parse errors */ }
    });
  });
  req.on('error', () => { /* ignore */ });
  req.end();
}, 30000).unref();

// Active load tests in memory
const activeLoadTests = new Map();

function getLoadKey(journey) {
  return journeyLoadKey(journey);
}

/**
 * Start a load test using journey data from UI
 * This replaces the old static test-config.json approach
 */
router.post('/start', (req, res) => {
  const { journey, ratePerMinute = 2, duration, durationMinutes, durationSeconds } = req.body;
  if (shuttingDown || global.stoppingEverything) {
    return res.status(409).json({ error: 'Server is stopping; load was not started.' });
  }
  
  if (!journey || !journey.steps || journey.steps.length === 0) {
    return res.status(400).json({ 
      error: 'Invalid journey data. Must include journey.steps array.' 
    });
  }
  
  const loadTestId = `load_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const companyName = journey.companyName || 'Unknown';
  const loadKey = getLoadKey(journey);
  const existingTest = [...activeLoadTests.values()].find(test => test.loadKey === loadKey);
  if (existingTest) {
    return res.json({
      success: true,
      loadTestId: existingTest.id,
      companyName,
      ratePerMinute: existingTest.ratePerMinute,
      durationSeconds: existingTest.duration,
      alreadyActive: true,
      message: `Load test already active for ${companyName} / ${journey.journeyType || 'journey'}`,
      stepsCount: journey.steps.length
    });
  }
  if (activeLoadTests.size >= maxActiveJourneys) {
    return res.status(429).json({ error: `Active journey limit reached (${maxActiveJourneys}).` });
  }
  if (!['manual', 'agentic'].includes(journey.executionEngine || 'manual')) {
    return res.status(400).json({ error: 'executionEngine must be manual or agentic.' });
  }
  const memoryReservation = journey.steps.length * stepMemoryMiB[journey.executionEngine || 'manual'] * 1024 * 1024;
  if (reservedMemory() + memoryReservation > memoryBudget) {
    return res.status(429).json({ error: 'Worker memory budget reached. Increase worker capacity before starting more journeys.',
      memoryBudgetMiB: Math.floor(memoryBudget / 1024 / 1024),
      reservedMemoryMiB: Math.floor(reservedMemory() / 1024 / 1024) });
  }
  const requestedRate = Number(ratePerMinute);
  if (!Number.isFinite(requestedRate) || requestedRate <= 0) {
    return res.status(400).json({ error: 'ratePerMinute must be a finite number greater than zero.' });
  }

  const isAgentic = journey.executionEngine === 'agentic';
  const configuredAgenticMax = Number(process.env.LOADRUNNER_AGENTIC_MAX_RATE_PER_MINUTE || 1);
  const agenticMax = Number.isFinite(configuredAgenticMax) && configuredAgenticMax > 0
    ? configuredAgenticMax
    : 1;
  const manualMax = Number(process.env.LOADRUNNER_MANUAL_MAX_RATE_PER_MINUTE || 60);
  if (!Number.isFinite(manualMax) || manualMax <= 0) {
    return res.status(500).json({ error: 'Manual rate limit must be a positive number.' });
  }
  const effectiveRate = Math.min(requestedRate, isAgentic ? agenticMax : manualMax);
  const requestedDurationSeconds = durationSeconds !== undefined
    ? Number(durationSeconds)
    : durationMinutes !== undefined
      ? Number(durationMinutes) * 60
      : duration === undefined
        ? null
        : Number(duration);
  if (requestedDurationSeconds !== null &&
      (!Number.isFinite(requestedDurationSeconds) || requestedDurationSeconds <= 0)) {
    return res.status(400).json({ error: 'durationSeconds or durationMinutes must be greater than zero.' });
  }
  const endAt = requestedDurationSeconds ? Date.now() + requestedDurationSeconds * 1000 : null;
  try {
    loadStore.upsert({ journey, ratePerMinute: effectiveRate, endAt });
  } catch (error) {
    return res.status(500).json({ error: `Cannot persist journey load: ${error.message}` });
  }
  
  console.log(`[LoadRunner] Starting load test ${loadTestId} for ${companyName}`);
  console.log(`[LoadRunner] Rate: ${effectiveRate} requests/minute${isAgentic ? ` (requested ${requestedRate}, AI cap ${agenticMax})` : ''}`);
  console.log(`[LoadRunner] Journey: ${journey.steps.length} steps`);
  
  // Calculate interval in ms
  const intervalMs = Math.floor(60000 / effectiveRate);
  
  // Customer profiles for diversity
  const customerProfiles = [
    { name: 'Alice Thompson', tier: 'Gold', segment: 'Premium' },
    { name: 'Bob Martinez', tier: 'Silver', segment: 'Standard' },
    { name: 'Carol Chen', tier: 'Platinum', segment: 'VIP' },
    { name: 'David Kumar', tier: 'Bronze', segment: 'Basic' },
    { name: 'Emma Wilson', tier: 'Platinum', segment: 'VIP' },
    { name: 'Frank Rodriguez', tier: 'Silver', segment: 'Standard' },
    { name: 'Grace Park', tier: 'Gold', segment: 'Premium' },
    { name: 'Henry Lee', tier: 'Bronze', segment: 'Basic' }
  ];
  
  // Priority levels for diversity
  const priorities = ['Critical', 'High', 'Medium', 'Low'];
  
  let iterationCount = 0;
  let successCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  let inFlight = false;
  let stopped = false;
  let currentRequest = null;
  const faultInjectionEnabled = process.env.LOADRUNNER_FAULT_INJECTION_ENABLED === 'true';
  let errorsCurrentlyEnabled = faultInjectionEnabled;
  
  // Main load generation loop. Start one journey immediately so a newly
  // started test produces visible traffic before its first interval elapses.
  const runIteration = async release => {
    if (stopped || shuttingDown || global.stoppingEverything) {
      release();
      return;
    }
    inFlight = true;
    let completed = false;
    const finish = successful => {
      if (completed) return;
      completed = true;
      inFlight = false;
      currentRequest = null;
      release();
      if (successful) successCount++;
      else errorCount++;
    };
    iterationCount++;
    try {
    
    // 🚦 Feature Flag Toggle: Every N transactions, flip the error injection
    const triggerThreshold = globalFeatureFlagConfig().regenerate_every_n_transactions || 100;
    if (faultInjectionEnabled && iterationCount > 0 && iterationCount % triggerThreshold === 0) {
      errorsCurrentlyEnabled = !errorsCurrentlyEnabled;
      const flagAction = errorsCurrentlyEnabled ? 'enabled' : 'disabled';
      
      console.log(`\n🚦 [LoadRunner] ═══════════════════════════════════════════`);
      console.log(`🚦 [LoadRunner] FEATURE FLAG TOGGLE at iteration ${iterationCount}`);
      console.log(`🚦 [LoadRunner] Error injection now: ${flagAction.toUpperCase()}`);
      console.log(`🚦 [LoadRunner] Company: ${companyName}`);
      console.log(`🚦 [LoadRunner] ═══════════════════════════════════════════\n`);
      
      // Toggle the global feature flag
      try {
        const flagPayload = JSON.stringify({
          flags: { errors_per_transaction: errorsCurrentlyEnabled ? 0.1 : 0 }
        });
        
        const flagReq = http.request({
          hostname: 'localhost',
          port: process.env.MAIN_SERVER_PORT || 8080,
          path: '/api/feature_flag',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(flagPayload)
          }
        }, (flagRes) => {
          let data = '';
          flagRes.on('data', chunk => data += chunk);
          flagRes.on('end', () => {
            console.log(`🚦 [LoadRunner] Feature flag API response: ${flagRes.statusCode}`);
          });
        });
        flagReq.on('error', (err) => console.error(`🚦 [LoadRunner] Feature flag toggle error:`, err.message));
        flagReq.write(flagPayload);
        flagReq.end();
      } catch (err) {
        console.error(`🚦 [LoadRunner] Feature flag toggle failed:`, err.message);
      }
      
      // Send Dynatrace deployment event for the feature flag change
      try {
        const eventPayload = JSON.stringify({
          eventType: 'CUSTOM_DEPLOYMENT',
          title: `Feature Flag: error_injection ${flagAction}`,
          timeout: 15,
          properties: {
            'deployment.name': `Feature Flag: error_injection ${flagAction}`,
            'deployment.version': new Date().toISOString(),
            'deployment.source': 'LoadRunner',
            'feature.flag': 'error_injection',
            'feature.flag.value': flagAction,
            'triggered.by': 'LoadRunner',
            'trigger.reason': `Iteration threshold ${triggerThreshold} reached (iteration ${iterationCount})`,
            'company': companyName,
            'errors_per_transaction': errorsCurrentlyEnabled ? '0.1' : '0'
          }
        });
        
        const DT_ENV = process.env.DT_ENVIRONMENT || process.env.DYNATRACE_URL;
        const DT_TOKEN = process.env.DT_PLATFORM_TOKEN || process.env.DYNATRACE_TOKEN || process.env.DT_API_TOKEN;
        
        if (DT_ENV && DT_TOKEN) {
          const dtUrl = new URL(`${DT_ENV}/api/v2/events/ingest`);
          const transport = dtUrl.protocol === 'https:' ? https : http;
          const dtReq = transport.request({
            hostname: dtUrl.hostname,
            port: dtUrl.port || (dtUrl.protocol === 'https:' ? 443 : 80),
            path: dtUrl.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Api-Token ${DT_TOKEN}`,
              'Content-Length': Buffer.byteLength(eventPayload)
            }
          }, (dtRes) => {
            console.log(`🚦 [LoadRunner] Dynatrace deployment event sent: ${dtRes.statusCode}`);
          });
          dtReq.on('error', (err) => console.error(`🚦 [LoadRunner] Dynatrace event error:`, err.message));
          dtReq.write(eventPayload);
          dtReq.end();
        } else {
          console.log(`🚦 [LoadRunner] No Dynatrace credentials - skipping deployment event`);
        }
      } catch (err) {
        console.error(`🚦 [LoadRunner] Dynatrace event failed:`, err.message);
      }
    }
    
    // Generate unique journey ID
    const journeyId = `lr_journey_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const correlationId = crypto.randomUUID();
    
    // Pick random customer and priority for diversity
    const customer = customerProfiles[Math.floor(Math.random() * customerProfiles.length)];
    const priority = priorities[Math.floor(Math.random() * priorities.length)];
    
    // Build payload matching UI's structure
    const payload = {
      journey: {
        ...journey,
        journeyId,
        correlationId,
        journeyStartTime: new Date().toISOString()
      },
      customerProfile: {
        userId: `user_${companyName.toLowerCase()}_${iterationCount}`,
        customerName: customer.name,
        email: `${customer.name.toLowerCase().replace(/\s+/g, '.')}@${journey.domain || 'example.com'}`,
        userSegment: customer.segment,
        loyaltyTier: customer.tier
      },
      traceMetadata: {
        correlationId,
        sessionId: `session_${companyName}_${Date.now()}`,
        businessContext: {
          campaignSource: 'LoadRunner',
          customerSegment: customer.segment,
          priority
        }
      },
      chained: false,  // Changed to false - orchestrator calls all steps sequentially, each generates bizevent
      thinkTimeMs: 250,
      errorSimulationEnabled: errorsCurrentlyEnabled,
      loadRunnerTest: true
    };
    
    // Make HTTP request to journey simulation
    const postData = JSON.stringify(payload);
    const requestTimeout = journey.executionEngine === 'agentic'
      ? Number(process.env.LOADRUNNER_AGENTIC_TIMEOUT_MS || 300000)
      : Number(process.env.LOADRUNNER_MANUAL_TIMEOUT_MS || 60000);
    const options = {
      hostname: 'localhost',
      port: process.env.MAIN_SERVER_PORT || 8080,
      path: '/api/journey-simulation/simulate-journey',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        'x-loadrunner-test': 'true',
        'x-load-test-id': loadTestId,
        'x-correlation-id': correlationId
      },
      timeout: requestTimeout
    };
    
    const req = http.request(options, (httpRes) => {
      httpRes.resume();
      httpRes.on('error', () => finish(false));
      httpRes.on('aborted', () => finish(false));
      httpRes.on('end', () => {
        if (httpRes.statusCode === 200) {
          finish(true);
          console.log(`[LoadRunner] ✅ ${journeyId} - ${customer.name} (${customer.tier}) - ${priority} - Success ${successCount}/${iterationCount}`);
        } else {
          finish(false);
          console.error(`[LoadRunner] ❌ ${journeyId} - Error ${httpRes.statusCode}`);
        }
      });
    });
    currentRequest = req;
    
    req.on('error', (err) => {
      finish(false);
      console.error(`[LoadRunner] ❌ ${journeyId} - Request error:`, err.message);
    });
    
    req.on('timeout', () => {
      finish(false);
      console.error(`[LoadRunner] ⏱️ ${journeyId} - Timeout`);
      req.destroy();
    });
    
    req.write(postData);
    req.end();
    } catch (error) {
      finish(false);
      console.error(`[LoadRunner] Iteration failed: ${error.message}`);
    }
    
  };
  const scheduleIteration = () => {
    if (stopped || shuttingDown || global.stoppingEverything) return;
    if (!capacity.enqueue(loadKey, journey.executionEngine, runIteration)) skippedCount++;
  };
  const intervalId = setInterval(scheduleIteration, intervalMs);
  
  // Store load test info
  const loadTest = {
    id: loadTestId,
    journey,
    companyName,
    loadKey,
    memoryReservation,
    ratePerMinute: effectiveRate,
    intervalMs,
    intervalId,
    startTime: new Date().toISOString(),
    duration: requestedDurationSeconds,
    durationTimer: null,
    cancel: () => { stopped = true; capacity.cancel(loadKey); currentRequest?.destroy(); },
    getStats: () => ({ iterationCount, successCount, errorCount, skippedCount, inFlight })
  };
  
  activeLoadTests.set(loadTestId, loadTest);
  scheduleIteration();
  
  // Auto-stop after duration if specified
  if (requestedDurationSeconds) {
    loadTest.durationTimer = setTimeout(() => {
      stopLoadTest(loadTestId);
    }, requestedDurationSeconds * 1000);
  }
  
  res.json({
    success: true,
    loadTestId,
    companyName,
    ratePerMinute: effectiveRate,
    durationSeconds: requestedDurationSeconds,
    message: `Load test started for ${companyName}`,
    stepsCount: journey.steps.length
  });
});

/**
 * Stop a running load test
 */
router.post('/stop', (req, res) => {
  const { loadTestId } = req.body;
  
  if (!loadTestId) {
    return res.status(400).json({ error: 'loadTestId required' });
  }
  
  const stopped = stopLoadTest(loadTestId);
  
  if (stopped) {
    res.json({
      success: true,
      message: `Load test ${loadTestId} stopped`,
      stats: stopped.stats
    });
  } else {
    res.status(404).json({ error: 'Load test not found' });
  }
});

/**
 * Get status of all load tests
 */
router.get('/status', (req, res) => {
  const tests = [];
  
  for (const [id, test] of activeLoadTests.entries()) {
    const stats = test.getStats();
    const runtime = Math.floor((Date.now() - new Date(test.startTime).getTime()) / 1000);
    
    tests.push({
      id,
      companyName: test.companyName,
      journeyType: test.journey.journeyType || test.journey.journeyName || 'journey',
      executionEngine: test.journey.executionEngine || 'manual',
      ratePerMinute: test.ratePerMinute,
      startTime: test.startTime,
      runtime,
      stepsCount: test.journey.steps.length,
      iterations: stats.iterationCount,
      success: stats.successCount,
      errors: stats.errorCount,
      skipped: stats.skippedCount,
      inFlight: stats.inFlight,
      queued: capacity.pending.has(test.loadKey),
      successRate: stats.iterationCount > 0 ? 
        ((stats.successCount / stats.iterationCount) * 100).toFixed(2) + '%' : 'N/A'
    });
  }
  
  res.json({
    activeTests: tests.length,
    maxActiveJourneys,
    capacity: capacity.status(),
    memory: {
      budgetMiB: Math.floor(memoryBudget / 1024 / 1024),
      reservedMiB: Math.floor(reservedMemory() / 1024 / 1024),
      stepEstimatesMiB: stepMemoryMiB,
    },
    tests
  });
});

/**
 * Stop all load tests
 */
router.post('/stop-all', (req, res) => {
  const stoppedCount = activeLoadTests.size;
  stopJourneyLoads();
  
  res.json({
    success: true,
    message: `Stopped ${stoppedCount} load test(s)`
  });
});

// Helper function to stop a load test
function stopLoadTest(loadTestId, { preserveDesiredState = false } = {}) {
  const test = activeLoadTests.get(loadTestId);
  
  if (!test) {
    return null;
  }
  
  if (!preserveDesiredState) loadStore.remove(test.loadKey);
  clearInterval(test.intervalId);
  clearTimeout(test.durationTimer);
  test.cancel();
  activeLoadTests.delete(loadTestId);
  
  const stats = test.getStats();
  const runtime = Math.floor((Date.now() - new Date(test.startTime).getTime()) / 1000);
  
  console.log(`[LoadRunner] Stopped load test ${loadTestId} for ${test.companyName}`);
  console.log(`[LoadRunner] Runtime: ${runtime}s, Iterations: ${stats.iterationCount}, Success: ${stats.successCount}, Errors: ${stats.errorCount}`);
  
  return { test, stats };
}

export async function stopJourneyLoads({ companyName, journeyType, runtime, preserveDesiredState = false } = {}) {
  if (preserveDesiredState) shuttingDown = true;
  if (process.env.BIZOBS_SCHEDULER_URL) {
    if (preserveDesiredState) return;
    return schedulerRequest('/v1/loads/stop', { companyName, journeyType, mode: runtime ? runtime === 'python-langgraph' ? 'agentic' : 'manual' : undefined });
  }
  const matches = journey =>
    (!companyName || journey.companyName === companyName) &&
    (!journeyType || String(journey.journeyType || journey.journeyName || '').trim().toLowerCase() === String(journeyType).trim().toLowerCase()) &&
    (!runtime || (journey.executionEngine === 'agentic' ? 'python-langgraph' : 'node') === runtime);
  for (const test of [...activeLoadTests.values()]) {
    if (matches(test.journey)) stopLoadTest(test.id, { preserveDesiredState });
  }
  if (!preserveDesiredState) {
    for (const load of loadStore.list()) {
      if (matches(load.journey)) loadStore.remove(journeyLoadKey(load.journey));
    }
  }
}

export async function restoreJourneyLoads(port) {
  if (process.env.BIZOBS_SCHEDULER_URL) {
    await schedulerRequest('/v1/loads');
    console.log('[startup-restore] Durable scheduler owns restoration; local timers disabled');
    return;
  }
  for (const load of loadStore.list()) {
    const remainingSeconds = load.endAt ? (load.endAt - Date.now()) / 1000 : undefined;
    if (remainingSeconds !== undefined && remainingSeconds <= 0) continue;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/loadrunner-service/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ journey: load.journey, ratePerMinute: load.ratePerMinute, durationSeconds: remainingSeconds }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      console.log(`[startup-restore] Restored ${load.journey.companyName} / ${load.journey.journeyType} (${load.journey.executionEngine || 'manual'})`);
    } catch (error) {
      console.error(`[startup-restore] Failed to restore ${load.journey.companyName} / ${load.journey.journeyType}: ${error.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

export default router;
