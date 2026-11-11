/**
 * Grail DQL query helper — executes DQL against Dynatrace Grail.
 * Falls back to local server APIs when Grail OAuth scopes are not yet configured.
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.js';
import { withAgentSpan } from './otelTracing.js';

const log = createLogger('grail');

const APP_PORT = process.env.PORT || '8080';
const APP_BASE = `http://127.0.0.1:${APP_PORT}`;

// ─── Credentials ─────────────────────────────────────────────

function loadCreds(): { environmentUrl: string; apiToken: string } {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const candidates = [
    join(__dirname, '..', '.dt-credentials.json'),
    join(__dirname, '..', '..', '.dt-credentials.json'),
    join(process.cwd(), '.dt-credentials.json'),
  ];
  for (const p of candidates) {
    try {
      return JSON.parse(readFileSync(p, 'utf-8')) as { environmentUrl: string; apiToken: string };
    } catch { /* try next */ }
  }
  return { environmentUrl: process.env.DT_ENVIRONMENT || '', apiToken: process.env.DT_PLATFORM_TOKEN || process.env.DT_API_TOKEN || '' };
}

interface OAuthCreds { clientId: string; clientSecret: string; resource: string; tokenEndpoint: string; }
interface TokenCache { token: string; expiresAt: number; }

let _oauthCreds: OAuthCreds | null = null;
let _tokenCache: TokenCache | null = null;

function loadOAuthCreds(): OAuthCreds | null {
  if (_oauthCreds) return _oauthCreds;
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const candidates = [
    join(__dirname, '..', 'edgeconnect', 'edgeConnect.yaml'),
    join(process.cwd(), 'edgeconnect', 'edgeConnect.yaml'),
  ];
  for (const p of candidates) {
    try {
      const lines = readFileSync(p, 'utf-8').split('\n');
      const get = (key: string) => {
        const line = lines.find(l => l.trim().startsWith(`${key}:`));
        return line ? line.split(':').slice(1).join(':').trim().replace(/^['"]|['"]$/g, '') : '';
      };
      const clientId      = get('client_id');
      const clientSecret  = get('client_secret');
      const resource      = get('resource');
      const tokenEndpoint = get('endpoint');
      if (clientId && clientSecret && tokenEndpoint) {
        _oauthCreds = { clientId, clientSecret, resource, tokenEndpoint };
        return _oauthCreds;
      }
    } catch { /* try next */ }
  }
  return null;
}

async function getBearerToken(): Promise<string | null> {
  if (_tokenCache && _tokenCache.expiresAt > Date.now() + 30000) return _tokenCache.token;
  const creds = loadOAuthCreds();
  if (!creds) return null;
  try {
    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      resource: creds.resource,
      // scope omitted — client already has storage:bizevents:read from OAuth registration
    });
    const res = await fetch(creds.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { log.warn(`OAuth token exchange failed HTTP ${res.status}`); return null; }
    const data = await res.json() as { access_token: string; expires_in: number };
    _tokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
    log.info('OAuth Bearer token obtained for Grail DQL');
    return _tokenCache.token;
  } catch (err: any) {
    log.warn(`OAuth token exchange error: ${err.message}`);
    return null;
  }
}

function baseUrl(envUrl: string): string {
  // Platform Storage / Grail DQL uses the .apps. domain, not the classic API domain.
  return String(envUrl || '').trim().replace(/\/+$/, '');
}

// ─── Types ───────────────────────────────────────────────────

export interface GrailRecord {
  [key: string]: unknown;
}

export interface GrailResult {
  records: GrailRecord[];
  durationMs: number;
  rowCount: number;
}

// ─── Core DQL executor ───────────────────────────────────────

export async function executeDQL(dql: string, timeoutMs = 15000): Promise<GrailResult> {
  const creds = loadCreds();
  if (!creds.environmentUrl || !creds.apiToken) {
    log.warn('No Dynatrace credentials — DQL query skipped');
    return { records: [], durationMs: 0, rowCount: 0 };
  }

  // Grail DQL: try classic /api/v2/dql/queries first, then platform storage path.
  const rawUrl = String(creds.environmentUrl).trim().replace(/\/+$/, '');
  const classicBase  = rawUrl.replace('.apps.', '.');
  const platformBase = rawUrl.includes('.apps.')
    ? rawUrl
    : rawUrl.replace(/\.(sprint|live|dev)\.dynatracelabs\.com/, '.$1.apps.dynatracelabs.com')
             .replace(/\.(sprint|live|dev)\.dynatrace\.com/, '.$1.apps.dynatrace.com');

  const bearerToken = await getBearerToken();
  const endpoints: Array<{ url: string; auth: string }> = [
    ...(bearerToken ? [{ url: `${platformBase}/platform/storage/query/v1/query:execute`, auth: `Bearer ${bearerToken}` }] : []),
    { url: `${classicBase}/api/v2/dql/queries`, auth: `Api-Token ${creds.apiToken}` },
  ];

  const start = Date.now();

  for (const { url, auth } of endpoints) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': auth,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: dql,
          requestTimeoutMilliseconds: timeoutMs,
          maxResultRecords: 1000,
        }),
        signal: AbortSignal.timeout(timeoutMs + 2000),
      });

      if (res.status === 404) continue;

      if (!res.ok) {
        const body = await res.text();
        if (res.status === 403 || res.status === 401) {
          log.warn(
            `Grail DQL blocked HTTP ${res.status} at ${url}. ` +
            `To fix: In Dynatrace → Settings → OAuth Clients, ` +
            `add scopes 'storage:bizevents:read' and 'storage:buckets:read' ` +
            `to OAuth client dt0s10.* .`
          );
        } else {
          log.warn(`DQL query failed HTTP ${res.status} at ${url}: ${body.substring(0, 200)}`);
        }
        return { records: [], durationMs: Date.now() - start, rowCount: 0 };
      }

      const data = await res.json() as { result?: { records?: GrailRecord[] } };
      const records = data?.result?.records ?? [];
      return { records, durationMs: Date.now() - start, rowCount: records.length };
    } catch (err: any) {
      if (err.name !== 'AbortError') log.error(`DQL execution error at ${url}: ${err.message}`);
    }
  }

  log.warn('DQL: all endpoints failed — add storage:bizevents:read scope to the API token in Dynatrace');
  return { records: [], durationMs: Date.now() - start, rowCount: 0 };
}

// ─── Local server data fallback ──────────────────────────────
// Used when Grail OAuth scopes are not configured on the OAuth client.

export interface LocalJourneyMetrics {
  company: string;
  journeyType: string;
  iterationsPerMinute: number;
  totalIterations: number;
  errorCount: number;
  successCount: number;
  errorRatePct: number;
  servicesRunning: number;
  source: 'local';
}

export async function queryJourneyLocal(company: string, journeyType: string): Promise<LocalJourneyMetrics | null> {
  try {
    const [autoLoadRes, statusRes] = await Promise.all([
      fetch(`${APP_BASE}/api/admin/auto-load/status`, { signal: AbortSignal.timeout(5000) }),
      fetch(`${APP_BASE}/api/admin/services/status`, { signal: AbortSignal.timeout(5000) }),
    ]);
    const autoLoad = autoLoadRes.ok ? await autoLoadRes.json() as { tests: any[] } : { tests: [] };
    const status   = statusRes.ok  ? await statusRes.json()  as { services: any[] } : { services: [] };

    const test = (autoLoad.tests ?? []).find(
      (t: any) => String(t.companyName ?? '').toLowerCase() === company.toLowerCase()
    );
    const svcs = (status.services ?? []).filter(
      (s: any) => String(s.companyName ?? '').toLowerCase() === company.toLowerCase() &&
                  (s.journeyType ? String(s.journeyType).toLowerCase() === journeyType.toLowerCase() : true)
    );

    const iters  = Number(test?.iterations ?? 0);
    const errors = Number(test?.errors ?? 0);
    const success = Number(test?.success ?? iters - errors);

    return {
      company, journeyType,
      iterationsPerMinute: Number(test?.ratePerMinute ?? 0),
      totalIterations: iters,
      errorCount: errors,
      successCount: success,
      errorRatePct: iters > 0 ? (errors / iters) * 100 : 0,
      servicesRunning: svcs.filter((s: any) => s.status === 'running').length,
      source: 'local',
    };
  } catch {
    return null;
  }
}

// ─── Journey-scoped Grail helpers ────────────────────────────

/** Revenue and conversion metrics for a company/journey over the last N minutes. */
export async function queryJourneyRevenue(company: string, journeyType: string, windowMinutes = 60): Promise<GrailResult> {
  return withAgentSpan('grail', 'queryJourneyRevenue', { 'journey.company': company, 'journey.type': journeyType }, async () => {
    const safe = (v: string) => v.replace(/["\\]/g, '');
    const dql = `
fetch bizevents
| filter event.kind == "BIZ_EVENT"
| filter json.companyName == "${safe(company)}"
| filter json.journeyType == "${safe(journeyType)}"
| filter now() - timestamp < ${windowMinutes}m
| fields timestamp,
         stepName = json.stepName,
         transactionValue = toDouble(json.additionalFields.transactionValue),
         orderTotal        = toDouble(json.additionalFields.orderTotal),
         revenuePerCustomer = toDouble(json.additionalFields.revenuePerCustomer),
         conversionRate    = toDouble(json.additionalFields.conversionRate),
         conversionProbability = toDouble(json.additionalFields.conversionProbability),
         acquisitionCost   = toDouble(json.additionalFields.acquisitionCost),
         customerLifetimeValue = toDouble(json.additionalFields.customerLifetimeValue),
         hasError          = json.hasError,
         journeyStatus     = json.journeyStatus`;
    return executeDQL(dql);
  });
}

/** Processing time (latency) and operational cost per step. */
export async function queryJourneyOperations(company: string, journeyType: string, windowMinutes = 60): Promise<GrailResult> {
  return withAgentSpan('grail', 'queryJourneyOperations', { 'journey.company': company, 'journey.type': journeyType }, async () => {
    const safe = (v: string) => v.replace(/["\\]/g, '');
    const dql = `
fetch bizevents
| filter event.kind == "BIZ_EVENT"
| filter json.companyName == "${safe(company)}"
| filter json.journeyType == "${safe(journeyType)}"
| filter now() - timestamp < ${windowMinutes}m
| fields timestamp,
         stepName          = json.stepName,
         processingTime    = toDouble(json.additionalFields.processingTime),
         operationalCost   = toDouble(json.additionalFields.operationalCost),
         efficiencyRating  = toDouble(json.additionalFields.efficiencyRating),
         resourceUtilization = toDouble(json.additionalFields.resourceUtilization),
         errorRate         = toDouble(json.additionalFields.errorRate),
         hasError          = json.hasError`;
    return executeDQL(dql);
  });
}

/** Error rates and satisfaction scores — used by Support agent. */
export async function queryJourneyHealth(company: string, journeyType: string, windowMinutes = 30): Promise<GrailResult> {
  return withAgentSpan('grail', 'queryJourneyHealth', { 'journey.company': company, 'journey.type': journeyType }, async () => {
    const safe = (v: string) => v.replace(/["\\]/g, '');
    const dql = `
fetch bizevents
| filter event.kind == "BIZ_EVENT"
| filter json.companyName == "${safe(company)}"
| filter json.journeyType == "${safe(journeyType)}"
| filter now() - timestamp < ${windowMinutes}m
| fields timestamp,
         stepName          = json.stepName,
         hasError          = json.hasError,
         journeyStatus     = json.journeyStatus,
         satisfactionRating = toDouble(json.additionalFields.satisfactionRating),
         netPromoterScore  = toDouble(json.additionalFields.netPromoterScore),
         churnRisk         = json.additionalFields.churnRisk,
         abandonmentRisk   = json.additionalFields.abandonmentRisk
| sort timestamp desc
| limit 200`;
    return executeDQL(dql);
  });
}

/** Aggregate metrics across all journeys for a company — CEO summary view. */
export async function queryCompanySummary(company: string, windowMinutes = 60): Promise<GrailResult> {
  return withAgentSpan('grail', 'queryCompanySummary', { 'journey.company': company }, async () => {
    const safe = (v: string) => v.replace(/["\\]/g, '');
    const dql = `
fetch bizevents
| filter event.kind == "BIZ_EVENT"
| filter json.companyName == "${safe(company)}"
| filter now() - timestamp < ${windowMinutes}m
| summarize
    totalEvents = count(),
    errorCount  = countIf(json.hasError == true),
    avgRevenue  = avg(toDouble(json.additionalFields.transactionValue)),
    avgConversion = avg(toDouble(json.additionalFields.conversionRate)),
    avgLatency  = avg(toDouble(json.additionalFields.processingTime)),
    by: journeyType = json.journeyType`;
    return executeDQL(dql);
  });
}
