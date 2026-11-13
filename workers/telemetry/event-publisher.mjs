import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EventOutbox } from './event-store.mjs';

export function createDynatraceDeliver({ bizeventEndpoint, token, fetchImpl = fetch } = {}) {
  if (!bizeventEndpoint || !token) throw new Error('Dynatrace business-event endpoint and ingest token are required');
  const authorization = token.startsWith('dt0s16.') ? `Bearer ${token}` : `Api-Token ${token}`;
  return async (event, traceparent) => {
    const headers = { Authorization: authorization, 'Content-Type': 'application/cloudevents+json', ...(traceparent ? { traceparent } : {}) };
    const business = await fetchImpl(bizeventEndpoint, { method: 'POST', headers, body: JSON.stringify(event), signal: AbortSignal.timeout(15000) });
    await business.arrayBuffer();
    return business.status;
  };
}

export function createEventPublisher({ store, authToken, deliver, concurrency = 4 }) {
  if (!authToken || authToken.length < 32) throw new Error('Event publisher authentication is required');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Publisher concurrency must be positive');
  let accepting = true;
  let pumping = null;
  let lastPrune = 0;
  const consume = async () => {
    while (accepting) {
      const item = store.claim();
      if (!item) return;
      try {
        const status = await deliver(item.event, item.traceparent);
        if (status >= 200 && status < 300) store.delivered(item.id);
        else store.retry(item.id, item.attempts, [400, 401, 403, 404, 413, 422].includes(status));
      } catch { store.retry(item.id, item.attempts); }
    }
  };
  const pump = () => {
    if (pumping || !accepting) return;
    pumping = Promise.all(Array.from({ length: concurrency }, consume)).finally(() => { pumping = null; });
  };
  const timer = setInterval(() => {
    if (Date.now() - lastPrune > 60000) { store.prune(); lastPrune = Date.now(); }
    pump();
  }, 500);
  timer.unref();
  const server = http.createServer(async (req, res) => {
    const respond = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/health' && req.method === 'GET') {
      const counts = store.stats();
      // Healthy unless draining or events failed permanently in the last 15 minutes; old failures are reported in counts only.
      const recentFailed = store.recentFailures();
      return respond(accepting && !recentFailed ? 200 : 503, { status: accepting ? 'running' : 'draining', counts, recentFailed });
    }
    const provided = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    const expected = Buffer.from(authToken);
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return respond(401, { error: 'Authentication required' });
    if (req.method !== 'POST' || req.url !== '/v1/events') return respond(404, { error: 'Unknown operation' });
    if (!accepting) return respond(503, { error: 'Publisher draining' });
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) return respond(413, { error: 'Event payload limit reached' });
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.traceparent && !/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/.test(body.traceparent)) return respond(400, { error: 'Invalid event trace context' });
      const result = store.put(body.event, body.traceparent);
      respond(202, { accepted: true, ...result });
      pump();
    } catch (error) {
      respond(error.message.includes('capacity') ? 503 : 400, { error: 'Event persistence failed' });
    }
  });
  return { server, async close() {
    accepting = false;
    clearInterval(timer);
    await new Promise(resolve => server.close(resolve));
    await pumping;
    store.close();
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const endpoint = new URL(process.env.DT_BIZEVENT_ENDPOINT);
  if (endpoint.protocol !== 'https:' || !/\.(?:sprint\.dynatracelabs\.com|live\.dynatrace\.com)$/.test(endpoint.hostname)) throw new Error('Publisher must target an HTTPS Dynatrace SaaS ingest endpoint');
  const token = fs.readFileSync(process.env.DT_INGEST_TOKEN_FILE, 'utf8').trim();
  const authToken = fs.readFileSync(process.env.WORKER_AUTH_TOKEN_FILE, 'utf8').trim();
  const store = new EventOutbox(process.env.EVENT_OUTBOX_PATH || '/app/state/events.sqlite');
  const deliver = createDynatraceDeliver({ bizeventEndpoint: endpoint, token });
  const publisher = createEventPublisher({ store, authToken, deliver });
  publisher.server.listen(Number(process.env.PORT || 8091), '0.0.0.0');
  const close = () => {
    publisher.close().then(() => process.exit(0), () => process.exit(1));
    setTimeout(() => process.exit(1), 25000).unref();
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}