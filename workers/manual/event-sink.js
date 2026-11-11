import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';

export function createEventSink({ url, authToken }) {
  if (!url) return null;
  if (!authToken) throw new Error('Event publisher authentication is required');
  return async ({ event, traceparent }) => {
    const response = await context.with(suppressTracing(context.active()), () => fetch(new URL('/v1/events', url), {
      method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json', ...(traceparent ? { traceparent } : {}) },
      body: JSON.stringify({ event, traceparent }), signal: AbortSignal.timeout(10000),
    }));
    await response.arrayBuffer();
    if (response.status !== 202) throw new Error('Business event was not durably accepted');
  };
}