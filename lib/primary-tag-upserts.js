import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function smartscapeTokenAuthorization(token) {
  const value = String(token || '').trim();
  if (/\s/.test(value)) throw new Error('Smartscape token contains invalid whitespace; enter it locally as one token.');
  if (value.startsWith('dt0s16.')) return `Bearer ${value}`;
  if (value.startsWith('dt0c01.')) return `Api-Token ${value}`;
  throw new Error('Use a Dynatrace platform token (dt0s16) or native API token (dt0c01) for Smartscape ingest, not an OAuth client secret.');
}

export function saveSmartscapeToken(directory, token) {
  const value = String(token || '').trim();
  smartscapeTokenAuthorization(value);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const destination = path.join(directory, 'dynatrace-smartscape-token');
  const temporary = path.join(directory, `.smartscape-${randomUUID()}`);
  try {
    fs.writeFileSync(temporary, value + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, destination);
    const runtime = path.join(directory, 'dynatrace-smartscape-runtime-token');
    const runtimeTemporary = path.join(directory, `.smartscape-runtime-${randomUUID()}`);
    try {
      fs.writeFileSync(runtimeTemporary, value + '\n', { mode: 0o640, flag: 'wx' });
      const workerToken = path.join(directory, 'manual-worker-token');
      if (fs.existsSync(workerToken)) fs.chownSync(runtimeTemporary, -1, fs.statSync(workerToken).gid);
      fs.renameSync(runtimeTemporary, runtime);
    } finally { fs.rmSync(runtimeTemporary, { force: true }); }
  } finally { fs.rmSync(temporary, { force: true }); }
  return destination;
}

export function assertPrimaryTagTenant(config, contextName, endpoint) {
  const contexts = config.contexts || config.Contexts;
  const entry = Array.isArray(contexts) ? contexts.find(item => (item.name || item.Name) === contextName) : contexts?.[contextName];
  const selected = entry?.context || entry?.Context || entry;
  const target = selected?.environment || selected?.environmentUrl || selected?.Environment;
  const canonicalHost = value => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) return undefined;
      return url.hostname.replace('.sprint.apps.dynatracelabs.com', '.sprint.dynatracelabs.com')
        .replace('.apps.dynatrace.com', '.live.dynatrace.com');
    } catch { return undefined; }
  };
  if (!target || !canonicalHost(target) || canonicalHost(target) !== canonicalHost(endpoint)) {
    throw new Error('dtctl context does not match the locally configured ingest tenant; no service nodes were changed.');
  }
}

export function buildPrimaryTagUpserts(records) {
  const events = new Map();
  for (const record of records) {
    if (!/^SERVICE-[0-9A-F]{16}$/.test(record.id || '')) continue;
    if (events.has(record.id)) continue;
    const fields = ['company', 'journey_type', 'domain', 'industry'];
    if (!fields.every(field => typeof record[`primary_tags.${field}`] === 'string' && record[`primary_tags.${field}`].length > 0)) continue;
    events.set(record.id, { id: record.id, 'event.version': 1, update_lifetime: false,
      ...Object.fromEntries(fields.map(field => [`primary_tags.${field}`, record[`primary_tags.${field}`]])),
    });
  }
  return [...events.values()];
}

export function buildObservedCallUpserts(records) {
  const events = new Map();
  for (const record of records) {
    if (!/^SERVICE-[0-9A-F]{16}$/.test(record.source_id || '') ||
        !/^SERVICE-[0-9A-F]{16}$/.test(record.target_id || '') || record.source_id === record.target_id) continue;
    if (typeof record.observed_at !== 'string' || !Number.isFinite(Date.parse(record.observed_at))) continue;
    const key = `${record.source_id}:${record.target_id}`;
    const timestamp = new Date(record.observed_at).toISOString();
    const previous = events.get(key);
    if (previous && previous.timestamp >= timestamp) continue;
    events.set(key, { id: record.source_id, 'event.version': 1, update_lifetime: false, timestamp,
      dynamic_edges: { calls: [{ id: record.target_id }] },
    });
  }
  return [...events.values()];
}