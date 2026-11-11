import { normalizeDtEnvironmentUrl } from './dynatrace-url.js';

export function inspectEventIngestResult(body) {
  let data;
  try { data = typeof body === 'string' ? JSON.parse(body) : body; }
  catch { return { success: false, reason: 'invalid_event_ingest_response' }; }
  const results = data?.eventIngestResults;
  if (!Array.isArray(results) || results.length === 0 || !data.reportCount) {
    return { success: false, reason: 'no_event_reports' };
  }
  const failed = results.filter(result => result.status !== 'OK');
  return failed.length ? { success: false, reason: failed.map(result => result.status).join(', ') }
    : { success: true, reportCount: data.reportCount };
}

// Send Dynatrace events with retry and optional fan-out for multi-entity selectors.
export async function sendDynatraceEvent(
  eventType,
  properties,
  dtEnvironmentOverride = null,
  dtTokenOverride = null,
  dtCredentials = {}
) {
  const DT_ENVIRONMENT =
    dtEnvironmentOverride ||
    dtCredentials.environmentUrl ||
    process.env.DT_ENVIRONMENT ||
    process.env.DYNATRACE_URL;
  const DT_TOKEN =
    dtTokenOverride ||
    process.env.DT_API_TOKEN ||
    dtCredentials.apiToken ||
    process.env.DYNATRACE_TOKEN ||
    process.env.DT_PLATFORM_TOKEN;

  if (!DT_ENVIRONMENT || !DT_TOKEN) {
    console.log('[Event API] No Dynatrace credentials configured, skipping event');
    return { success: false, reason: 'no_credentials' };
  }

  if (Array.isArray(properties.entitySelector)) {
    const selectors = properties.entitySelector;
    console.log(`[Event API] Multi-entity event: sending to ${selectors.length} entities`);
    const results = [];

    for (const selector of selectors) {
      const singleProps = { ...properties, entitySelector: selector };
      const result = await sendDynatraceEvent(
        eventType,
        singleProps,
        dtEnvironmentOverride,
        dtTokenOverride,
        dtCredentials
      );
      results.push(result);
    }

    const successCount = results.filter((r) => r.success).length;
    return { success: successCount > 0, totalSent: selectors.length, successCount, results };
  }

  try {
    const deploymentEventType = eventType === 'CUSTOM_CONFIGURATION' ? 'CUSTOM_DEPLOYMENT' : eventType;

    const eventTitle = properties.title || eventType;
    const eventProps = properties.properties || {};

    const descriptionParts = [eventTitle];
    if (eventProps['feature.flag']) descriptionParts.push(`Flag: ${eventProps['feature.flag']}`);
    if (eventProps['previous.value'] && eventProps['new.value']) {
      descriptionParts.push(`Changed: ${eventProps['previous.value']} -> ${eventProps['new.value']}`);
    }
    if (eventProps['feature.flag.targetService']) {
      descriptionParts.push(`Service: ${eventProps['feature.flag.targetService']}`);
    }
    if (eventProps['feature.flag.changes']) descriptionParts.push(`Changes: ${eventProps['feature.flag.changes']}`);
    if (eventProps['change.reason']) descriptionParts.push(`Reason: ${eventProps['change.reason']}`);
    if (eventProps['triggered.by']) descriptionParts.push(`Triggered by: ${eventProps['triggered.by']}`);
    if (eventProps['problem.id'] && eventProps['problem.id'] !== 'N/A') {
      descriptionParts.push(`Problem: ${eventProps['problem.id']}`);
    }
    const autoDescription = descriptionParts.join(' | ');

    const isChaosInjection =
      eventProps['change.type'] === 'chaos-injection' || eventProps['change.type'] === 'configuration-change';
    const shouldStayOpen = properties.keepOpen || isChaosInjection;

    const eventPayload = {
      eventType: deploymentEventType,
      title: eventTitle,
      ...(shouldStayOpen ? {} : { timeout: 15 }),
      properties: {
        'dt.event.description': eventProps['dt.event.description'] || autoDescription,
        'deployment.name': eventProps['deployment.name'] || `Feature Flag: ${eventProps['feature.flag'] || 'unknown'}`,
        'deployment.version': eventProps['deployment.version'] || new Date().toISOString(),
        'deployment.project': eventProps['deployment.project'] || 'BizObs Feature Flags',
        'deployment.source': eventProps['triggered.by'] || 'manual',
        'dt.event.is_rootcause_relevant': 'true',
        'dt.event.deployment.name': eventProps['deployment.name'] || `Feature Flag: ${eventProps['feature.flag'] || 'unknown'}`,
        'dt.event.deployment.version': eventProps['deployment.version'] || new Date().toISOString(),
        'dt.event.deployment.project': eventProps['deployment.project'] || 'BizObs Feature Flags',
        ...eventProps
      },
      ...properties
    };

    if (eventPayload.properties?.['dt.smartscape.service']) delete eventPayload.entitySelector;

    if (shouldStayOpen) {
      console.log('[Event API] Creating OPEN event (no timeout) for configuration change - will stay open until explicitly closed');
    }

    console.log(`[Event API] Sending ${eventPayload.eventType} event to Dynatrace (${eventPayload.title || 'untitled'})`);

    const ingestBaseUrl = normalizeDtEnvironmentUrl(DT_ENVIRONMENT);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let response;
    let result = '';
    let lastError = null;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        response = await fetch(`${ingestBaseUrl}/api/v2/events/ingest`, {
          method: 'POST',
          headers: {
            Authorization: `Api-Token ${DT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(eventPayload)
        });

        result = await response.text();
        if (response.ok) {
          return { ...inspectEventIngestResult(result), status: response.status, body: result };
        }

        console.warn(
          `[Event API] Attempt ${attempt}/${maxAttempts} failed with HTTP ${response.status}. URL: ${ingestBaseUrl}/api/v2/events/ingest. Response: ${result.substring(0, 300)}`
        );

        const shouldRetry = (response.status === 429 || response.status >= 500) && attempt < maxAttempts;
        if (!shouldRetry) {
          console.error('[Event API] Non-retriable error. Response:', response.status, result);
          return { success: false, status: response.status, body: result, reason: `HTTP ${response.status}` };
        }

        await sleep(400 * attempt);
      } catch (err) {
        lastError = err;
        console.warn(
          `[Event API] Attempt ${attempt}/${maxAttempts} network error: ${String(err?.message)}. URL: ${ingestBaseUrl}/api/v2/events/ingest`
        );
        if (attempt === maxAttempts) break;
        await sleep(400 * attempt);
      }
    }

    if (lastError) {
      return { success: false, error: lastError.message, reason: 'network_error' };
    }
    return {
      success: false,
      status: response?.status,
      body: result,
      reason: response ? `HTTP ${response.status}` : 'unknown'
    };
  } catch (error) {
    console.error('[Event API] Error sending event:', error);
    return { success: false, error: error.message };
  }
}