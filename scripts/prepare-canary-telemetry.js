import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const credentials = JSON.parse(await fs.readFile(path.join(root, '.dt-credentials.json'), 'utf8'));
let environment = {};
try { environment = dotenv.parse(await fs.readFile(path.join(root, '.env'))); } catch {}
const token = process.env.DT_OTEL_TOKEN || environment.DT_OTEL_TOKEN || credentials.otelToken || credentials.apiToken;
if (!token) throw new Error('Configure an ingest token locally before preparing canary telemetry');
const target = new URL(credentials.environmentUrl);
const supportedTenant = /\.(?:sprint\.apps\.dynatracelabs\.com|sprint\.dynatracelabs\.com|apps\.dynatrace\.com|live\.dynatrace\.com)$/.test(target.hostname);
if (target.protocol !== 'https:' || !supportedTenant || target.username || target.password) {
  throw new Error('Set environmentUrl to an HTTPS Dynatrace SaaS tenant before enabling OTLP export');
}
target.hostname = target.hostname.replace('.sprint.apps.dynatracelabs.com', '.sprint.dynatracelabs.com')
  .replace('.apps.dynatrace.com', '.live.dynatrace.com');
target.pathname = target.pathname.replace(/\/+$/, '');
target.search = '';
target.hash = '';
const basePath = target.pathname.replace(/\/+$/, '');
const endpoint = `${target.origin}${basePath}/api/v2/otlp`;
const response = await fetch(`${endpoint}/v1/traces`, {
  method: 'POST', headers: { Authorization: `Api-Token ${token}`, 'Content-Type': 'application/x-protobuf' },
  body: new Uint8Array(0), signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error(`Trace-ingest permission check failed: HTTP ${response.status}`);
const directory = path.join(root, '.canary-secrets');
await fs.mkdir(directory, { recursive: true, mode: 0o700 });
await fs.writeFile(path.join(directory, 'dynatrace-ingest-token'), token.trim() + '\n', { mode: 0o640 });
await fs.chmod(path.join(directory, 'dynatrace-ingest-token'), 0o640);
await fs.writeFile(path.join(directory, 'telemetry.env'), `DT_OTLP_BASE_URL=${endpoint}\nDT_BIZEVENT_ENDPOINT=${target.origin}${basePath}/api/v2/bizevents/ingest\n`, { mode: 0o600 });
console.log('Dynatrace trace-ingest permission verified; private collector token and endpoint files prepared.');