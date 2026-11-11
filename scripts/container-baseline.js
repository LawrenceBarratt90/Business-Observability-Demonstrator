import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadIdentity(load) {
  return JSON.stringify([load.companyName, load.journeyType, load.executionEngine]);
}

export function summarizeLoads(first, last, elapsedSeconds) {
  const before = new Map(first.map(load => [loadIdentity(load), load]));
  return last.map(load => {
    const previous = before.get(loadIdentity(load));
    const reset = !previous || previous.id !== load.id || load.iterations < previous.iterations;
    const delta = field => reset ? null : load[field] - previous[field];
    const completed = delta('success');
    return {
      company: load.companyName,
      journey: load.journeyType,
      mode: load.executionEngine,
      steps: load.stepsCount,
      configuredRatePerMinute: load.ratePerMinute,
      iterations: delta('iterations'),
      completed,
      errors: delta('errors'),
      skippedTicks: delta('skipped'),
      completedPerMinute: completed === null ? null : Number((completed * 60 / elapsedSeconds).toFixed(3)),
      inFlightAtEnd: load.inFlight,
      counterReset: reset,
    };
  });
}

export function parseProcessStat(text) {
  const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { cpuTicks: Number(fields[11]) + Number(fields[12]), startTicks: fields[19] };
}

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

async function readNumber(file) {
  try {
    const text = (await fs.readFile(file, 'utf8')).trim();
    return text === 'max' ? null : Number(text);
  } catch { return null; }
}

async function processMemory(pid) {
  try {
    const text = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    const rssKiB = Number(text.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0);
    const stat = parseProcessStat(await fs.readFile(`/proc/${pid}/stat`, 'utf8'));
    let pssKiB = null;
    try {
      const rollup = await fs.readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
      pssKiB = Number(rollup.match(/^Pss:\s+(\d+)/m)?.[1] || 0);
    } catch {}
    return { pid, rssKiB, pssKiB, ...stat };
  } catch { return null; }
}

async function cgroupSnapshot(directory) {
  if (!directory) return null;
  let cpuUsageUsec = null;
  let memoryEvents = null;
  try {
    const text = await fs.readFile(path.join(directory, 'cpu.stat'), 'utf8');
    cpuUsageUsec = Number(text.match(/^usage_usec (\d+)/m)?.[1]);
    memoryEvents = Object.fromEntries((await fs.readFile(path.join(directory, 'memory.events'), 'utf8'))
      .trim().split('\n').map(line => { const [key, value] = line.split(' '); return [key, Number(value)]; }));
  } catch {}
  return {
    memoryBytes: await readNumber(path.join(directory, 'memory.current')),
    memoryLimitBytes: await readNumber(path.join(directory, 'memory.max')),
    memoryHighBytes: await readNumber(path.join(directory, 'memory.high')),
    cpuUsageUsec,
    memoryEvents,
  };
}

export function cgroupWindow(first, last, elapsedSeconds) {
  if (!first || !last) return null;
  const cpuDelta = first.cpuUsageUsec !== null && last.cpuUsageUsec !== null ? last.cpuUsageUsec - first.cpuUsageUsec : null;
  return {
    averageCpuCores: cpuDelta === null || cpuDelta < 0 ? null : Number((cpuDelta / 1000000 / elapsedSeconds).toFixed(3)),
    memoryEventsDelta: first.memoryEvents && last.memoryEvents
      ? Object.fromEntries(Object.keys(last.memoryEvents).map(key => [key, last.memoryEvents[key] - (first.memoryEvents[key] || 0)])) : null,
  };
}

function queryTenant(context, query, maxRecords = 30) {
  const output = execFileSync('dtctl', ['--context', context, '--plain', '--no-agent', 'query', query,
    '--max-result-records', String(maxRecords), '-o', 'json'], {
    encoding: 'utf8', env: { ...process.env, DTCTL_TOKEN_STORAGE: 'file' }, timeout: 60000, maxBuffer: 2 * 1024 * 1024,
  });
  const result = JSON.parse(output);
  if (result.ok === false) throw new Error(result.error?.message || 'DTCTL query failed');
  return result.result || result;
}

export function summarizeTrace(records) {
  const spanIds = new Set(records.map(record => record['span.id']));
  const children = records.filter(record => record['span.parent_id']);
  return {
    spans: records.length,
    serverServices: [...new Set(records.filter(record => record['span.kind'] === 'server').map(record => record['service.name']))].sort(),
    resolvedParentLinks: children.filter(record => spanIds.has(record['span.parent_id'])).length,
    unresolvedParentLinks: children.filter(record => !spanIds.has(record['span.parent_id'])).length,
    possiblyTruncated: records.length >= 200,
  };
}

export async function telemetryFixtures(context, outputDirectory) {
  const fixtures = { context, capturedAt: new Date().toISOString(), checks: {} };
  const fields = 'service.name, span.name, span.kind, trace.id, span.id, span.parent_id, parent.id, parent_span.id, start_time, end_time, journey.type, journey.step.name, journey.execution.engine';
  const queries = {
    businessEvents: 'fetch bizevents, from:now()-15m, to:now(), scanLimitGBytes:1 | filter event.provider == "bizobs.agentic" or event.provider == "The Very Group" | summarize events=count(), lastSeen=max(timestamp), by:{event.provider, event.type, journeyType} | sort lastSeen desc | limit 30',
    manualSpan: `fetch spans, from:now()-15m, to:now(), scanLimitGBytes:1 | filter contains(service.name, "theverygroup") and span.kind == "server" and span.name == "POST /process" and not contains(service.name, "agentic") | fieldsKeep ${fields} | limit 1`,
    agenticSpans: `fetch spans, from:now()-15m, to:now(), scanLimitGBytes:1 | filter journey.company == "The Very Group" or contains(service.name, "theverygroup") | filter journey.execution.engine == "agentic" or contains(service.name, "agentic") | fieldsKeep ${fields} | limit 8`,
  };
  for (const [name, query] of Object.entries(queries)) {
    try {
      const result = queryTenant(context, query);
      fixtures.checks[name] = { query, result };
    } catch (error) { fixtures.checks[name] = { query, error: error.message }; }
  }
  for (const [sampleName, traceName] of [['manualSpan', 'manualTrace'], ['agenticSpans', 'agenticTrace']]) {
    const traceId = fixtures.checks[sampleName].result?.records?.[0]?.['trace.id'];
    if (!traceId || !/^[a-f0-9]+$/i.test(traceId)) continue;
    const query = `fetch spans, from:now()-30m, to:now(), scanLimitGBytes:1 | filter toString(trace.id) == "${traceId}" | fieldsKeep ${fields} | limit 200`;
    try { fixtures.checks[traceName] = { query, result: queryTenant(context, query, 200) }; }
    catch (error) { fixtures.checks[traceName] = { query, error: error.message }; }
  }
  await fs.writeFile(path.join(outputDirectory, 'telemetry-fixtures.json'), JSON.stringify(fixtures, null, 2), { mode: 0o600 });
  return Object.fromEntries(Object.entries(fixtures.checks).map(([name, check]) => [name,
    { records: check.result?.records?.length || 0, error: check.error || null,
      ...(name.endsWith('Trace') && check.result ? { traceSummary: summarizeTrace(check.result.records || []) } : {}) }]));
}

async function request(base, endpoint) {
  const started = performance.now();
  const response = await fetch(new URL(endpoint, base), { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(`${endpoint}: HTTP ${response.status}`);
  return { data: await response.json(), latencyMs: performance.now() - started };
}

async function sample(base, controllerPid, cgroupDirectory, modelCgroupDirectory) {
  const load = await request(base, '/api/loadrunner-service/status');
  const inventory = await request(base, '/api/admin/services/inventory?fresh=1&pageSize=200');
  if (inventory.data.hasMore) throw new Error('Inventory is paginated; extend baseline collector before measuring more than 200 services');
  const groups = { manual: [], agentic: [], controller: [] };
  const controller = await processMemory(controllerPid);
  if (controller) groups.controller.push(controller);
  const seen = new Set();
  for (const service of inventory.data.items || []) {
    if (!service.running || !service.pid || seen.has(service.pid)) continue;
    seen.add(service.pid);
    const process = await processMemory(service.pid);
    if (process) groups[service.runtime === 'python-langgraph' ? 'agentic' : 'manual'].push(process);
  }
  return {
    timestamp: new Date().toISOString(),
    monotonicMs: performance.now(),
    loads: load.data.tests,
    capacity: load.data.capacity,
    estimatedMemory: load.data.memory,
    apiLatencyMs: load.latencyMs,
    resources: {
      groups,
      cgroup: await cgroupSnapshot(cgroupDirectory),
      modelCgroup: await cgroupSnapshot(modelCgroupDirectory),
      host: { totalMemoryBytes: os.totalmem(), freeMemoryBytes: os.freemem(), loadAverage: os.loadavg() },
    },
  };
}

function memorySummary(samples, group) {
  const totals = samples.map(sample => sample.resources.groups[group].reduce((total, process) => total + process.rssKiB, 0));
  const pss = samples.map(sample => sample.resources.groups[group].every(process => process.pssKiB !== null)
    ? sample.resources.groups[group].reduce((total, process) => total + process.pssKiB, 0) : null);
  return { processCountAtEnd: samples.at(-1).resources.groups[group].length,
    peakRssMiB: Number((Math.max(...totals) / 1024).toFixed(1)),
    peakPssMiB: pss.every(value => value !== null) ? Number((Math.max(...pss) / 1024).toFixed(1)) : null };
}

async function collect() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : fallback; };
  const durationSeconds = Number(value('--duration', '60'));
  const intervalSeconds = Number(value('--interval', '5'));
  if (!Number.isFinite(durationSeconds) || durationSeconds < 10 || !Number.isFinite(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > durationSeconds) {
    throw new Error('Use --duration >= 10 seconds and --interval between 1 and duration');
  }
  const base = value('--url', 'http://127.0.0.1:8080');
  const outputDirectory = path.resolve(value('--output', path.join(root, 'logs', `container-baseline-${Date.now()}`)));
  const controllerPid = Number(execFileSync('systemctl', ['show', 'bizobs-server.service', '--property=MainPID', '--value'], { encoding: 'utf8' }).trim());
  if (!controllerPid) throw new Error('Live controller PID unavailable');
  const cgroupRecord = (await fs.readFile(`/proc/${controllerPid}/cgroup`, 'utf8')).split('\n').find(line => line.startsWith('0::'));
  if (!cgroupRecord) throw new Error('Baseline currently requires Linux cgroup v2');
  const cgroupDirectory = path.join('/sys/fs/cgroup', cgroupRecord.slice(3));
  const modelUnit = value('--model-unit', 'ollama.service');
  let modelCgroupDirectory = null;
  try {
    const directory = execFileSync('systemctl', ['show', modelUnit, '--property=ControlGroup', '--value'], { encoding: 'utf8' }).trim();
    if (directory) modelCgroupDirectory = path.join('/sys/fs/cgroup', directory);
  } catch {}
  await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const registry = JSON.parse(await fs.readFile(path.join(root, '.journey-loads.json'), 'utf8'));
  const definitions = Object.values(registry.loads || {});
  const candidates = ['manual', 'agentic'].map(mode => definitions.find(load => (load.journey.executionEngine || 'manual') === mode)).filter(Boolean);
  await fs.writeFile(path.join(outputDirectory, 'private-fixtures.json'), JSON.stringify({ loads: candidates }, null, 2), { mode: 0o600 });
  const samples = [];
  const started = performance.now();
  do {
    samples.push(await sample(base, controllerPid, cgroupDirectory, modelCgroupDirectory));
    if (performance.now() - started >= durationSeconds * 1000) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalSeconds * 1000, durationSeconds * 1000 - (performance.now() - started))));
  } while (true);
  const first = samples[0];
  const last = samples.at(-1);
  const elapsedSeconds = (last.monotonicMs - first.monotonicMs) / 1000;
  const appWindow = cgroupWindow(first.resources.cgroup, last.resources.cgroup, elapsedSeconds);
  const modelWindow = cgroupWindow(first.resources.modelCgroup, last.resources.modelCgroup, elapsedSeconds);
  const report = {
    schemaVersion: 1,
    capturedAt: last.timestamp,
    window: { startedAt: first.timestamp, endedAt: last.timestamp, elapsedSeconds, sampleCount: samples.length },
    readOnly: true,
    workload: summarizeLoads(first.loads, last.loads, elapsedSeconds),
    removedLoads: first.loads.filter(load => !last.loads.some(current => loadIdentity(current) === loadIdentity(load))).map(load => loadIdentity(load)),
    resources: {
      manual: memorySummary(samples, 'manual'), agentic: memorySummary(samples, 'agentic'), controller: memorySummary(samples, 'controller'),
      peakCgroupMemoryMiB: Number((Math.max(...samples.map(sample => sample.resources.cgroup.memoryBytes || 0)) / 1024 / 1024).toFixed(1)),
      cgroupMemoryLimitMiB: last.resources.cgroup.memoryLimitBytes === null ? null : last.resources.cgroup.memoryLimitBytes / 1024 / 1024,
      ...appWindow,
      hostCpuCount: os.availableParallelism(),
      memoryEventsAtEnd: last.resources.cgroup.memoryEvents,
      memoryHighMiB: last.resources.cgroup.memoryHighBytes === null ? null : last.resources.cgroup.memoryHighBytes / 1024 / 1024,
      modelService: { unit: modelUnit, measured: modelWindow !== null, ...modelWindow,
        peakMemoryMiB: modelWindow ? Number((Math.max(...samples.map(sample => sample.resources.modelCgroup?.memoryBytes || 0)) / 1024 / 1024).toFixed(1)) : null },
      apiP95LatencyMs: Number(percentile(samples.map(sample => sample.apiLatencyMs), 0.95).toFixed(1)),
    },
    fixtures: candidates.map(load => ({ company: load.journey.companyName, journey: load.journey.journeyType,
      mode: load.journey.executionEngine || 'manual', steps: load.journey.steps.length,
      definitionSha256: crypto.createHash('sha256').update(JSON.stringify(load.journey)).digest('hex'),
      additionalFieldNames: Object.keys(load.journey.additionalFields || {}).sort(), recovery: load.recovery || null })),
    limitations: [
      'Load success is the current HTTP success counter, not proof of every business step succeeding.',
      'Sampled peak memory is not a continuous high-water mark; RSS may double-count shared pages.',
      'Cgroup CPU/memory excludes model serving outside the app cgroup.',
      'API p95 measures the status endpoint, not journey or model latency.',
      'Short windows may contain no completed agentic runs; use a longer window for capacity decisions.',
      'Real traces, event schemas, model throughput and cloud costs require separate verification.',
    ],
  };
  await fs.writeFile(path.join(outputDirectory, 'samples.json'), JSON.stringify(samples, null, 2), { mode: 0o600 });
  if (args.includes('--telemetry')) report.telemetry = await telemetryFixtures(value('--context', 'oku'), outputDirectory);
  await fs.writeFile(path.join(outputDirectory, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ outputDirectory, window: report.window, workload: report.workload, resources: report.resources,
    telemetry: report.telemetry, frozenFixtures: report.fixtures.map(({ company, journey, mode, steps }) => ({ company, journey, mode, steps })),
    limitations: report.limitations }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  collect().catch(error => { console.error(error.message); process.exitCode = 1; });
}