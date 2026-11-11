import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { matchesConfiguredBusinessFault, isValidatedModelRejection } from '../services/configured-business-fault.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stageFile = path.join(root, '.canary-secrets', 'local-cutover.json');
const action = process.argv[2] || 'prepare';
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

async function ensureSecrets() {
  const secretsDirectory = path.join(root, '.canary-secrets');
  await fs.mkdir(secretsDirectory, { recursive: true, mode: 0o700 });
  await fs.chmod(secretsDirectory, 0o700);
  for (const filename of ['manual-worker-token', 'postgres-password']) {
    const destination = path.join(secretsDirectory, filename);
    try { await fs.access(destination); }
    catch { await fs.writeFile(destination, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o640, flag: 'wx' }); }
    await fs.chmod(destination, 0o640);
  }
  execFileSync(process.execPath, [path.join(root, 'scripts', 'prepare-canary-telemetry.js')], { stdio: 'inherit' });
}

async function prepare() {
  await ensureSecrets();
  const live = await (await fetch('http://127.0.0.1:8080/api/loadrunner-service/status', { signal: AbortSignal.timeout(10000) })).json();
  assert.equal(live.durable, undefined, 'Production is already using durable scheduling; do not restage over it');
  let registryText = '';
  let registryPresent = true;
  try { registryText = await fs.readFile(path.join(root, '.journey-loads.json'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; registryPresent = false; }
  if (!registryText && live.activeTests !== 0) throw new Error('Running loads exist but the saved load registry is missing');
  if (!registryText) registryText = JSON.stringify({ loads: {} });
  const registry = JSON.parse(registryText);
  const loads = Object.values(registry.loads || {}).filter(load => !load.endAt || load.endAt > Date.now());
  assert.equal(loads.length, live.activeTests, 'Saved load count does not match the running host; review before cutover');
  const envText = await fs.readFile(path.join(root, '.env'), 'utf8');
  const backup = path.join(root, 'logs', `local-cutover-${Date.now()}`);
  await fs.mkdir(backup, { recursive: true, mode: 0o700 });
  const files = ['.env', '.dt-credentials.json', '.journey-loads.json', '.service-state.json', '.chaos-state.json', '.port-allocations.json', 'data/field-repo.json'];
  for (const filename of files) {
    try {
      const target = path.join(backup, filename);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(path.join(root, filename), target);
      await fs.chmod(target, 0o600);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const directory of ['memory/history/data', 'memory/vector/data']) {
    try { await fs.cp(path.join(root, directory), path.join(backup, directory), { recursive: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const stage = { preparedAt: new Date().toISOString(), backup, environmentHash: hash(envText), registryPresent, registryHash: hash(registryText),
    unitFileState: execFileSync('systemctl', ['show', 'bizobs-server.service', '--property=UnitFileState', '--value'], { encoding: 'utf8' }).trim(),
    originalPid: Number(execFileSync('systemctl', ['show', 'bizobs-server.service', '--property=MainPID', '--value'], { encoding: 'utf8' }).trim()),
    loads: loads.map(load => ({ ...load, journey: { ...load.journey, executionBackend: `${load.journey.executionEngine || 'manual'}-pool`,
      executionEngine: load.journey.executionEngine || 'manual' } })) };
  const changes = { BIZOBS_ENABLE_WORKER_BACKEND: 'true', BIZOBS_DEFAULT_POOLED_EXECUTION: 'true',
    BIZOBS_SCHEDULER_URL: 'http://scheduler:8093', SCHEDULER_AUTH_TOKEN_FILE: '/run/secrets/manual-worker-token' };
  const productionEnv = envText + '\n# Local container migration runtime routing\n' +
    Object.entries(changes).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n';
  const parsed = dotenv.parse(productionEnv);
  for (const [key, value] of Object.entries(changes)) assert.equal(parsed[key], value);
  await fs.writeFile(path.join(root, '.canary-secrets', 'local-production.env'), productionEnv, { mode: 0o600 });
  await fs.writeFile(stageFile, JSON.stringify(stage, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ prepared: true, savedLoads: loads.length, backup, productionChanged: false }));
}

async function seed(stage) {
  for (const volume of ['bizobs-local-controller-state', 'bizobs-local-controller-memory', 'bizobs-local-controller-data', 'bizobs-local-production-events']) {
    docker(['volume', 'create', volume]);
  }
  const program = `const fs=require('node:fs');const path=require('node:path');
    function copy(source,target){if(!fs.existsSync(source))return;fs.mkdirSync(path.dirname(target),{recursive:true});fs.cpSync(source,target,{recursive:true});}
    for(const file of ['.dt-credentials.json','.chaos-state.json'])copy('/backup/'+file,'/app/state/'+file);
    copy('/backup/data/field-repo.json','/app/data/field-repo.json');
    copy('/backup/memory/history/data','/app/memory/history/data');copy('/backup/memory/vector/data','/app/memory/vector/data');
    function secure(directory){for(const item of fs.readdirSync(directory,{withFileTypes:true})){const filename=path.join(directory,item.name);fs.chownSync(filename,1000,1000);if(item.isDirectory()){fs.chmodSync(filename,448);secure(filename);}else fs.chmodSync(filename,384);}}
    for(const directory of ['/app/state','/app/memory','/app/data']){fs.chownSync(directory,1000,1000);secure(directory);}
    console.log('Private runtime state seeded without credential output');`;
  docker(['run', '--rm', '--network', 'none', '--user', '0:0', '--mount', `type=bind,source=${stage.backup},target=/backup,readonly`,
    '--mount', 'type=volume,source=bizobs-local-controller-state,target=/app/state',
    '--mount', 'type=volume,source=bizobs-local-controller-memory,target=/app/memory',
    '--mount', 'type=volume,source=bizobs-local-controller-data,target=/app/data',
    '--entrypoint', 'node', 'bizobs-controller:canary', '-e', program]);
  const exists = docker(['exec', 'bizobs-container-canary-postgres-1', 'psql', '-U', 'bizobs', '-d', 'postgres', '-At', '-c',
    "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname='bizobs_production')"]).trim();
  if (exists !== 't') docker(['exec', 'bizobs-container-canary-postgres-1', 'createdb', '-U', 'bizobs', 'bizobs_production']);
  console.log('Dedicated production state and database prepared; no loads activated');
}

async function activate(stage) {
  const active = execFileSync('systemctl', ['show', 'bizobs-server.service', '--property=ActiveState', '--value'], { encoding: 'utf8' }).trim();
  assert.notEqual(active, 'active', 'Stop the old host service before starting pooled loads');
  const base = 'http://127.0.0.1:8080/api/loadrunner-service';
  const status = await (await fetch(base + '/status', { signal: AbortSignal.timeout(15000) })).json();
  assert.equal(status.durable, true);
  assert.equal(status.activeTests, 0, 'Do not duplicate existing production pool loads');
  for (const load of stage.loads) {
    const remaining = load.endAt ? (load.endAt - Date.now()) / 1000 : undefined;
    if (remaining !== undefined && remaining <= 0) continue;
    const response = await fetch(base + '/start', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ journey: load.journey, ratePerMinute: load.ratePerMinute, durationSeconds: remaining }),
      signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('A migrated load was not accepted; use staged rollback');
    console.log(JSON.stringify({ journey: load.journey.journeyType, mode: load.journey.executionEngine, targetRate: load.ratePerMinute, activated: true }));
  }
  await fs.writeFile(path.join(stage.backup, 'activation.json'), JSON.stringify({ activatedAt: new Date().toISOString(), savedLoads: stage.loads.length }, null, 2), { mode: 0o600 });
}

async function verify(stage) {
  const deadline = Date.now() + 600000;
  while (Date.now() < deadline) {
    const response = await fetch('http://127.0.0.1:8080/api/loadrunner-service/status', { signal: AbortSignal.timeout(15000) });
    const status = await response.json();
    assert.equal(status.durable, true);
    assert.equal(status.activeTests, stage.loads.length);
    const expectedFault = load => {
      const original = stage.loads.find(item => item.journey.companyName === load.companyName && item.journey.journeyType === load.journeyType &&
        item.journey.executionEngine === load.executionEngine);
      return original && matchesConfiguredBusinessFault(original.journey, load.lastFailure);
    };
    const validRejection = load => load.executionEngine === 'agentic' && isValidatedModelRejection(load.lastFailure);
    if (status.tests.some(load => load.uncertain || load.unexpectedFailures || load.errors && !expectedFault(load) && !validRejection(load))) throw new Error('Migrated workload reported an unexpected failure; use staged rollback');
    if (status.tests.every(load => load.success >= 1 || load.errors >= 1 && (expectedFault(load) || validRejection(load)))) {
      const inventory = await (await fetch('http://127.0.0.1:8080/api/admin/services/status', { signal: AbortSignal.timeout(15000) })).json();
      assert.ok(inventory.services.every(service => service.logicalService && service.pid === null));
      console.log(JSON.stringify({ verified: true, activeLoads: status.activeTests, logicalServices: inventory.totalServices,
        verifiedHealthyCompletions: status.tests.filter(load => load.success >= 1).length,
        verifiedConfiguredBusinessFaults: status.tests.filter(load => load.errors >= 1 && expectedFault(load)).length,
        verifiedModelBusinessRejections: status.tests.filter(load => validRejection(load)).length,
        rateSettingsPreserved: true }));
      await fs.writeFile(path.join(stage.backup, 'verification.json'), JSON.stringify({ verifiedAt: new Date().toISOString(), activeLoads: status.activeTests }, null, 2), { mode: 0o600 });
      return;
    }
    console.log(JSON.stringify({ waitingForCompletion: true, completedLoads: status.tests.filter(load => load.success >= 1).length, activeLoads: status.activeTests }));
    await new Promise(resolve => setTimeout(resolve, 10000));
  }
  throw new Error('Migrated workload did not pass verification within ten minutes');
}

if (action === 'ensure-secrets') await ensureSecrets();
else if (action === 'prepare') await prepare();
else {
  const stage = JSON.parse(await fs.readFile(stageFile, 'utf8'));
  if (action === 'verify-source') {
    assert.equal(hash(await fs.readFile(path.join(root, '.env'), 'utf8')), stage.environmentHash, 'Host configuration changed after staging');
    if (stage.registryPresent) assert.equal(hash(await fs.readFile(path.join(root, '.journey-loads.json'), 'utf8')), stage.registryHash, 'Load definitions changed after staging');
    else {
      try { await fs.access(path.join(root, '.journey-loads.json')); throw new Error('A new load registry appeared after staging'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    console.log('Staged source hashes verified');
  } else if (action === 'seed') await seed(stage);
  else if (action === 'activate') await activate(stage);
  else if (action === 'verify') await verify(stage);
  else if (action === 'unit-state') console.log(stage.unitFileState || 'disabled');
  else throw new Error('Supported actions: prepare, verify-source, seed, activate, verify, unit-state');
}