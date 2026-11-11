import fs from 'node:fs';
import { smartscapeTokenAuthorization, buildPrimaryTagUpserts, buildObservedCallUpserts } from '../lib/primary-tag-upserts.js';

export function createServiceTagSync({ baseUrl, tokenFile, fetchImpl = fetch, intervalMs = 15000, logger = console } = {}) {
  const target = new URL(baseUrl);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Service tagging requires an HTTPS Dynatrace tenant URL');
  const platform = new URL(target);
  platform.hostname = platform.hostname.replace('.sprint.dynatracelabs.com', '.sprint.apps.dynatracelabs.com')
    .replace('.live.dynatrace.com', '.apps.dynatrace.com');
  const ingest = new URL(target);
  ingest.hostname = ingest.hostname.replace('.sprint.apps.dynatracelabs.com', '.sprint.dynatracelabs.com')
    .replace('.apps.dynatrace.com', '.live.dynatrace.com');
  const state = { enabled: true, running: false, lastSuccess: null, lastError: null, syncedServices: 0, syncedCalls: 0 };
  const confirmed = new Map();
  const serviceIds = new Map();
  const confirmedCalls = new Map();
  let timer;
  let stopped = false;
  const tick = async () => {
    if (stopped || state.running) return;
    state.running = true;
    try {
      const authorization = smartscapeTokenAuthorization(fs.readFileSync(tokenFile, 'utf8'));
      const headers = { Authorization: authorization, 'Content-Type': 'application/json' };
      const query = 'fetch spans, from:now()-1h | filter isNotNull(bizobs.worker.pool) and isNotNull(dt.smartscape.service) ' +
        '| sort start_time desc | fields id=toString(dt.smartscape.service), name=service.name, primary_tags.company, primary_tags.journey_type, ' +
        'primary_tags.domain, primary_tags.industry | dedup id | limit 1000';
      const queryRecords = async queryText => {
        const response = await fetchImpl(new URL('/platform/storage/query/v1/query:execute', platform), {
          method: 'POST', headers, body: JSON.stringify({ query: queryText, requestTimeoutMilliseconds: 1000, maxResultRecords: 1000 }),
          signal: AbortSignal.timeout(20000),
        });
        if (!response.ok) throw new Error(`Service discovery HTTP ${response.status}; check storage:spans:read and storage:buckets:read`);
        let result = await response.json();
        for (let attempt = 0; result.state !== 'SUCCEEDED' && result.requestToken && attempt < 10; attempt++) {
          const poll = new URL('/platform/storage/query/v1/query:poll', platform);
          poll.searchParams.set('request-token', result.requestToken);
          poll.searchParams.set('request-timeout-milliseconds', '1000');
          const polled = await fetchImpl(poll, { headers, signal: AbortSignal.timeout(10000) });
          if (!polled.ok) throw new Error(`Service discovery poll HTTP ${polled.status}`);
          result = await polled.json();
        }
        if (result.state !== 'SUCCEEDED') throw new Error('Service discovery did not complete; it will retry automatically');
        return result.result?.records || [];
      };
      const records = await queryRecords(query);
      for (const record of records) {
        if (typeof record.name === 'string' && /^SERVICE-[0-9A-F]{16}$/.test(record.id || '')) serviceIds.set(record.name, record.id);
      }
      while (serviceIds.size > 2000) serviceIds.delete(serviceIds.keys().next().value);
      const events = buildPrimaryTagUpserts(records);
      const changed = events.filter(event => confirmed.get(event.id) !== JSON.stringify(event));
      for (let offset = 0; offset < changed.length; offset += 100) {
        const batch = changed.slice(offset, offset + 100);
        const updated = await fetchImpl(new URL('/platform/ingest/v1/smartscape.events', ingest), {
          method: 'POST', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(15000),
        });
        if (updated.status !== 202) throw new Error(`Service tagging HTTP ${updated.status}; check openpipeline:events.smartscape:ingest`);
        for (const event of batch) confirmed.set(event.id, JSON.stringify(event));
      }
      while (confirmed.size > 2000) confirmed.delete(confirmed.keys().next().value);
      state.syncedServices = confirmed.size;
      const callsQuery = 'fetch spans, from:now()-15m | filter span.kind=="server" and isNotNull(bizobs.worker.pool) and isNotNull(dt.smartscape.service) ' +
        '| fields trace=toString(trace.id), parent=toString(span.parent_id), target_id=toString(dt.smartscape.service), observed_at=start_time ' +
        '| join [fetch spans, from:now()-15m | filter span.kind=="client" and (service.name=="bizobs-journey-scheduler" or isNotNull(bizobs.worker.pool)) and isNotNull(dt.smartscape.service) ' +
        '| fields trace=toString(trace.id), parent=toString(span.id), source_id=toString(dt.smartscape.service)], on:{trace,parent}, prefix:"caller." ' +
        '| fields source_id=caller.source_id, target_id, observed_at | summarize observed_at=max(observed_at), by:{source_id,target_id} | limit 1000';
      const callEvents = buildObservedCallUpserts(await queryRecords(callsQuery));
      const callKey = event => `${event.id}:${event.dynamic_edges.calls[0].id}`;
      const newer = callEvents.filter(event => (confirmedCalls.get(callKey(event)) || '') < event.timestamp);
      for (let offset = 0; offset < newer.length; offset += 100) {
        const batch = newer.slice(offset, offset + 100);
        const updated = await fetchImpl(new URL('/platform/ingest/v1/smartscape.events', ingest), {
          method: 'POST', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(15000),
        });
        if (updated.status !== 202) throw new Error(`Service calling-map update HTTP ${updated.status}`);
        for (const event of batch) confirmedCalls.set(callKey(event), event.timestamp);
      }
      while (confirmedCalls.size > 2000) confirmedCalls.delete(confirmedCalls.keys().next().value);
      state.syncedCalls = confirmedCalls.size;
      state.lastSuccess = new Date().toISOString();
      state.lastError = null;
    } catch (error) {
      state.lastError = error.message;
      logger.warn(`[service-tags] ${error.message}`);
    } finally { state.running = false; }
  };
  return {
    tick,
    getServiceId: name => serviceIds.get(name),
    start() {
      if (timer || stopped) return;
      void tick();
      timer = setInterval(() => { void tick(); }, intervalMs);
      timer.unref();
    },
    stop() { stopped = true; clearInterval(timer); },
    status: () => ({ ...state }),
  };
}