import { context, propagation, trace, SpanKind, SpanStatusCode, ROOT_CONTEXT } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { BatchSpanProcessor, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';

export function createWorkerTelemetry({ exporter, endpoint, token, register = false, immediate = false, maxServices = 1024 } = {}) {
  if (!exporter && !endpoint) return null;
  const target = exporter || new OTLPTraceExporter({ url: endpoint,
    headers: token ? { Authorization: `Api-Token ${token}` } : {}, timeoutMillis: 10000 });
  const processor = immediate ? new SimpleSpanProcessor(target) : new BatchSpanProcessor(target, {
    maxQueueSize: 2048, maxExportBatchSize: 256, scheduledDelayMillis: 1000, exportTimeoutMillis: 10000,
  });
  const primary = new NodeTracerProvider({ resource: resourceFromAttributes({ 'service.name': 'bizobs-manual-pool' }), spanProcessors: [processor] });
  if (register) primary.register({ propagator: new W3CTraceContextPropagator() });
  const propagator = new W3CTraceContextPropagator();
  const getter = { keys: carrier => Object.keys(carrier), get: (carrier, key) => carrier[key] };
  const providers = new Map();
  return {
    startStep({ headers, serviceName, journey, step, payload, executionId, route = '/process' }) {
      const normalizeTag = value => String(value || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
      const primaryTags = {
        'primary_tags.company': normalizeTag(journey.companyName),
        'primary_tags.journey_type': normalizeTag(journey.journeyType),
        'primary_tags.domain': normalizeTag(journey.domain),
        'primary_tags.industry': normalizeTag(journey.industryType),
      };
      const providerKey = JSON.stringify([serviceName, primaryTags]);
      if (!providers.has(providerKey)) {
        if (providers.size >= maxServices) providers.delete(providers.keys().next().value);
        providers.set(providerKey, new NodeTracerProvider({ resource: resourceFromAttributes({
          'service.name': serviceName,
          'service.instance.id': `${process.env.HOSTNAME || 'local'}:${serviceName}`,
          'bizobs.worker.pool': 'manual',
          ...primaryTags,
          ...Object.fromEntries(Object.entries(primaryTags).map(([key, value]) =>
            [key.replace('primary_tags.', 'bizobs.primary.'), value])),
        }), spanProcessors: [processor] }));
      } else {
        const provider = providers.get(providerKey);
        providers.delete(providerKey);
        providers.set(providerKey, provider);
      }
      const parent = propagator.extract(ROOT_CONTEXT, headers, getter);
      const tracer = providers.get(providerKey).getTracer('bizobs.manual-worker', '1.0.0');
      const span = tracer.startSpan(`POST ${route}`, {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': 'POST', 'http.route': route,
          'journey.company': journey.companyName, 'journey.type': journey.journeyType,
          'journey.step.name': step.stepName, 'journey.execution.engine': 'manual',
          'journey.id': payload.journeyId, 'journey.correlationId': payload.correlationId || payload.journeyId,
          'bizobs.execution.id': executionId },
      }, parent);
      const activeContext = trace.setSpan(parent, span);
      const carrier = {};
      propagator.inject(activeContext, carrier, { set: (target, key, value) => { target[key] = value; } });
      let ended = false;
      return {
        headers: carrier,
        run: callback => context.with(activeContext, callback),
        async forward({ url, targetService }, send) {
          const client = tracer.startSpan(`POST ${url.pathname}`, { kind: SpanKind.CLIENT, attributes: {
            'http.request.method': 'POST', 'http.method': 'POST', 'url.full': url.toString(), 'http.url': url.toString(),
            'server.address': url.hostname, 'server.port': Number(url.port || 80), 'peer.service': targetService,
            'journey.id': payload.journeyId, 'journey.step.name': step.stepName,
          } }, activeContext);
          const outboundContext = trace.setSpan(activeContext, client);
          const outbound = {};
          propagator.inject(outboundContext, outbound, { set: (target, key, value) => { target[key] = value; } });
          try {
            const response = await context.with(outboundContext, () => send(outbound));
            client.setAttribute('http.response.status_code', response.status);
            client.setStatus({ code: response.ok ? SpanStatusCode.OK : SpanStatusCode.ERROR });
            return response;
          } catch (error) {
            client.recordException(error);
            client.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
            throw error;
          } finally { client.end(); }
        },
        finish(body, statusCode) {
          if (ended) return;
          ended = true;
          span.setAttribute('http.response.status_code', statusCode);
          if (statusCode >= 400 || body?.status === 'error' || body?.status === 'failed') {
            const message = String(body?.error || body?.message || `Step failed with HTTP ${statusCode}`);
            span.recordException(new Error(message));
            span.setStatus({ code: SpanStatusCode.ERROR, message });
          } else span.setStatus({ code: SpanStatusCode.OK });
          span.end();
        },
      };
    },
    flush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
  };
}