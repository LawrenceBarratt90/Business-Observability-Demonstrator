import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { buildPrimaryTagUpserts, assertPrimaryTagTenant, smartscapeTokenAuthorization } from '../lib/primary-tag-upserts.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configuration = JSON.parse(fs.readFileSync(path.join(root,
  'dynatrace-monaco/projects/bizobs-app/primary-grail-tags.json'), 'utf8'));
const args = process.argv.slice(2);
if (args.some(argument => !['--check', '--sync'].includes(argument))) throw new Error('Usage: ./bizobs tags [--check|--sync]');
const checkOnly = args.includes('--check');
const syncNodes = args.includes('--sync');
if (checkOnly && syncNodes) throw new Error('--check cannot be combined with --sync');
const command = argumentsList => execFileSync('dtctl', argumentsList, {
  encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, DTCTL_TOKEN_STORAGE: process.env.DTCTL_TOKEN_STORAGE || 'file' },
});
const readRules = () => {
  const data = JSON.parse(command(['get', 'settings', '--schema', configuration.schemaId, '-o', 'json']));
  return Array.isArray(data) ? data : data?.items || data?.records || [];
};
const existing = readRules();
const matches = (record, rule) => Object.entries(rule).every(([key, value]) => isDeepStrictEqual(record.value?.[key], value));
const missing = [];
for (const rule of configuration.rules) {
  const record = existing.find(item => item.value?.primaryTagFieldName === rule.primaryTagFieldName);
  if (!record) missing.push(rule);
  else if (!matches(record, rule)) throw new Error(`Primary tag '${rule.primaryTagFieldName}' already has a different rule; no existing rules were changed.`);
}
if (checkOnly && missing.length) throw new Error(`Missing BizObs primary tag rules: ${missing.map(rule => rule.primaryTagFieldName).join(', ')}`);
if (existing.length + missing.length > 20) throw new Error('Primary tag rule limit would be exceeded; no rules were changed.');
if (missing.length) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bizobs-primary-tags-'));
  try {
    for (const rule of missing) {
      const filename = path.join(directory, `${rule.primaryTagFieldName}.json`);
      fs.writeFileSync(filename, JSON.stringify(rule), { mode: 0o600 });
      command(['create', 'settings', '-f', filename, '--schema', configuration.schemaId,
        '--scope', configuration.scope, '-o', 'json']);
      console.log(`Created ${rule.ruleName}`);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
const confirmed = readRules();
for (const rule of configuration.rules) {
  if (!confirmed.some(record => matches(record, rule))) throw new Error(`Could not verify ${rule.ruleName}`);
}
console.log('All four BizObs primary-tag mappings are configured in the current dtctl tenant.');

if (syncNodes) {
  const environment = dotenv.parse(fs.readFileSync(path.join(root, '.canary-secrets/telemetry.env')));
  const endpoint = new URL('/platform/ingest/v1/smartscape.events', environment.DT_OTLP_BASE_URL);
  const config = JSON.parse(command(['config', 'view', '-o', 'json']));
  const contextName = command(['config', 'current-context']).trim();
  assertPrimaryTagTenant(config, contextName, endpoint);
  const query = 'fetch spans, from:now()-1h | filter isNotNull(bizobs.worker.pool) and isNotNull(dt.smartscape.service) ' +
    '| sort start_time desc | fields id=toString(dt.smartscape.service), primary_tags.company, primary_tags.journey_type, ' +
    'primary_tags.domain, primary_tags.industry | dedup id | limit 1000';
  const result = JSON.parse(command(['query', query, '-o', 'json']));
  const events = buildPrimaryTagUpserts(result.records || []);
  const tokenFile = path.join(root, '.canary-secrets/dynatrace-smartscape-token');
  if (!fs.existsSync(tokenFile)) {
    throw new Error('Smartscape credential is missing. Run ./bizobs tags --configure to enter it locally.');
  }
  const authorization = smartscapeTokenAuthorization(fs.readFileSync(tokenFile, 'utf8'));
  for (let offset = 0; offset < events.length; offset += 100) {
    const response = await fetch(endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: authorization,
    }, body: JSON.stringify(events.slice(offset, offset + 100)), signal: AbortSignal.timeout(15000) });
    if (response.status !== 202) {
      throw new Error(`Service primary-tag upsert failed: HTTP ${response.status}. Platform tokens require openpipeline:events.smartscape:ingest; native API tokens require openpipeline.events_smartscape. Keep credentials local.`);
    }
  }
  console.log(`Accepted primary-tag updates for ${events.length} detected services; verify the resulting Smartscape node fields.`);
}