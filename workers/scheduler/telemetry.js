import { trace, SpanKind, SpanStatusCode, ROOT_CONTEXT } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { BatchSpanProcessor, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { buildInternalServiceName } from '../../lib/normalizers.js';

export function createDispatchTelemetry({ endpoint, exporter, immediate = false } = {}) {
  if (!endpoint && !exporter) return null;
  const target = exporter || new OTLPTraceExporter({ url: endpoint, timeoutMillis: 10000 });
  const processor = immediate ? new SimpleSpanProcessor(target) : new BatchSpanProcessor(target);
  const provider = new NodeTracerProvider({ resource: resourceFromAttributes({
    'service.name': 'bizobs-journey-scheduler',
  }), spanProcessors: [processor] });
  const tracer = provider.getTracer('bizobs.scheduler', '1.0.0');
  const propagator = new W3CTraceContextPropagator();
  const getter = { keys: carrier => Object.keys(carrier), get: (carrier, key) => carrier[key] };
  const setter = { set: (carrier, key, value) => { carrier[key] = value; } };
  const extract = headers => propagator.extract(ROOT_CONTEXT, headers || {}, getter);
  const inject = (parent, span, headers) => propagator.inject(trace.setSpan(parent, span), headers, setter);
  return {
    startRun(run, { http = false } = {}) {
      const parent = extract(run.trace_headers);
      const span = tracer.startSpan('journey.execute', { kind: http ? SpanKind.SERVER : SpanKind.CONSUMER, attributes: {
        ...(http ? { 'http.request.method': 'POST', 'http.route': '/v1/journeys/execute' } : {
          'messaging.system': 'postgresql', 'messaging.destination.name': 'runs',
          'messaging.operation.type': 'process', 'messaging.message.id': run.id,
        }),
        'journey.id': run.id, 'journey.company': run.definition.companyName,
        'journey.type': run.definition.journeyType, 'journey.execution.engine': run.mode,
      } }, parent);
      const headers = {};
      inject(parent, span, headers);
      return { headers, finish(success) {
        span.setStatus({ code: success ? SpanStatusCode.OK : SpanStatusCode.ERROR });
        span.end();
      } };
    },
    async dispatch({ journey, step, url, headers, executionId, journeyId }, send) {
      const parent = extract(headers);
      const serviceName = buildInternalServiceName(step.serviceName, journey.companyName, journey.journeyType) +
        (journey.executionEngine === 'agentic' ? '-agentic' : '');
      const span = tracer.startSpan(`POST ${step.stepName}`, { kind: SpanKind.CLIENT, attributes: {
        'http.request.method': 'POST', 'url.full': url.toString(),
        'server.address': url.hostname, 'server.port': Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
        'peer.service': serviceName, 'journey.id': journeyId,
        'journey.step.name': step.stepName, 'bizobs.execution.id': executionId,
      } }, parent);
      inject(parent, span, headers);
      try {
        const response = await send();
        span.setAttribute('http.response.status_code', response.status);
        span.setStatus({ code: response.ok ? SpanStatusCode.OK : SpanStatusCode.ERROR });
        return response;
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        throw error;
      } finally { span.end(); }
    },
    flush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
  };
}