/**
 * Operations Agent — monitors service health, latency, and operational costs
 * for active journeys. Reads from Grail BizEvents AND Dynatrace Metrics API.
 *
 * Answers: Are the microservices behaving? Is latency acceptable?
 * Is the infrastructure cost tracking correctly?
 *
 * Also interfaces with the Nemesis (chaos) agent to assess fault state.
 */

import { chatJSON, isOllamaAvailable } from '../../utils/llmClient.js';
import { queryJourneyOperations, queryJourneyLocal, GrailRecord } from '../../utils/grailQueryHelper.js';
import { getMetrics } from '../../tools/dynatrace/dtTools.js';
import { getActiveFaults } from '../gremlin/gremlinAgent.js';
import { withAgentSpan } from '../../utils/otelTracing.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('operations');

// ─── Types ───────────────────────────────────────────────────

export interface OperationalMetrics {
  avgProcessingTimeMs: number;
  p95ProcessingTimeMs: number;
  avgOperationalCost: number;
  avgEfficiencyRating: number;
  avgResourceUtilization: number;
  stepCount: number;
  slowSteps: string[];          // steps exceeding latency threshold
  activeChaosCount: number;
}

export interface OperationsReport {
  company: string;
  journeyType: string;
  windowMinutes: number;
  metrics: OperationalMetrics | null;
  status: 'healthy' | 'degraded' | 'critical' | 'no_data';
  findings: string[];
  recommendation: string;
  activeFaults: Array<{ type: string; target: string }>;
  analysedAt: string;
}

// ─── Metric computation ───────────────────────────────────────

const LATENCY_WARNING_MS  = 5000;
const LATENCY_CRITICAL_MS = 15000;

function computeOperationalMetrics(
  records: GrailRecord[],
  activeChaosCount: number,
): OperationalMetrics | null {
  if (records.length === 0) return null;

  const times = records
    .map(r => Number(r.processingTime ?? 0))
    .filter(v => v > 0);

  const sorted = [...times].sort((a, b) => a - b);
  const p95Idx = Math.max(0, Math.floor(sorted.length * 0.95) - 1);

  const stepGroups: Record<string, number[]> = {};
  records.forEach(r => {
    const step = String(r.stepName ?? 'unknown');
    if (!stepGroups[step]) stepGroups[step] = [];
    if (Number(r.processingTime) > 0) stepGroups[step].push(Number(r.processingTime));
  });

  const slowSteps = Object.entries(stepGroups)
    .filter(([, vals]) => {
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      return avg > LATENCY_WARNING_MS;
    })
    .map(([step]) => step);

  const avg = (field: keyof GrailRecord) => {
    const vals = records.map(r => Number(r[field] ?? 0)).filter(v => !isNaN(v) && v > 0);
    return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  };

  return {
    avgProcessingTimeMs:    avg('processingTime'),
    p95ProcessingTimeMs:    sorted[p95Idx] ?? 0,
    avgOperationalCost:     avg('operationalCost'),
    avgEfficiencyRating:    avg('efficiencyRating'),
    avgResourceUtilization: avg('resourceUtilization'),
    stepCount:              Object.keys(stepGroups).length,
    slowSteps,
    activeChaosCount,
  };
}

function rulesBasedAnalysis(metrics: OperationalMetrics): {
  status: OperationsReport['status'];
  findings: string[];
} {
  const findings: string[] = [];
  let status: OperationsReport['status'] = 'healthy';

  if (metrics.p95ProcessingTimeMs > LATENCY_CRITICAL_MS) {
    findings.push(`P95 latency critical: ${(metrics.p95ProcessingTimeMs / 1000).toFixed(1)}s (threshold ${LATENCY_CRITICAL_MS / 1000}s)`);
    status = 'critical' as OperationsReport['status'];
  } else if (metrics.p95ProcessingTimeMs > LATENCY_WARNING_MS) {
    findings.push(`P95 latency elevated: ${(metrics.p95ProcessingTimeMs / 1000).toFixed(1)}s (threshold ${LATENCY_WARNING_MS / 1000}s)`);
    if ((status as string) !== 'critical') status = 'degraded';
  }

  if (metrics.slowSteps.length > 0) {
    findings.push(`Slow steps detected: ${metrics.slowSteps.join(', ')}`);
    if (status === 'healthy') status = 'degraded';
  }

  if (metrics.activeChaosCount > 0) {
    findings.push(`${metrics.activeChaosCount} active chaos fault(s) may be causing degradation`);
    if (status === 'healthy') status = 'degraded';
  }

  if (metrics.avgEfficiencyRating > 0 && metrics.avgEfficiencyRating < 50) {
    findings.push(`Low efficiency rating: ${metrics.avgEfficiencyRating.toFixed(0)}/100`);
    if (status === 'healthy') status = 'degraded';
  }

  if (findings.length === 0) {
    findings.push(`Operations healthy: P95 latency ${(metrics.p95ProcessingTimeMs / 1000).toFixed(2)}s, efficiency ${metrics.avgEfficiencyRating.toFixed(0)}/100`);
  }

  return { status, findings };
}

// ─── Core analysis ───────────────────────────────────────────

export async function analyseJourneyOperations(
  company: string,
  journeyType: string,
  windowMinutes = 60,
): Promise<OperationsReport> {
  return withAgentSpan('operations', 'analyseJourneyOperations', {
    'journey.company': company,
    'journey.type': journeyType,
  }, async () => {
    log.info(`⚙️ Operations analysis: ${company} / ${journeyType}`);

    const [grailResult, activeFaults] = await Promise.all([
      queryJourneyOperations(company, journeyType, windowMinutes),
      Promise.resolve(getActiveFaults()),
    ]);

    // Only count faults relevant to this company's services
    const relevantFaults = activeFaults.filter(f =>
      String(f.target || '').toLowerCase().includes(company.toLowerCase().replace(/\s/g, ''))
    );

    const metrics = computeOperationalMetrics(grailResult.records, relevantFaults.length);

    if (!metrics) {
      // Grail unavailable — use local service health as proxy
      const local = await queryJourneyLocal(company, journeyType);
      if (local) {
        const syntheticStatus: OperationsReport['status'] = local.errorRatePct > 15 ? 'degraded' : 'healthy';
        return {
          company, journeyType, windowMinutes,
          metrics: {
            avgProcessingTimeMs: 0, p95ProcessingTimeMs: 0, avgOperationalCost: 0,
            avgEfficiencyRating: local.errorRatePct < 5 ? 85 : 60,
            avgResourceUtilization: 0,
            stepCount: local.servicesRunning,
            slowSteps: [],
            activeChaosCount: relevantFaults.length,
          },
          status: syntheticStatus,
          findings: [
            `Local data (Grail not configured): ${local.servicesRunning} services running, ` +
            `${local.errorRatePct.toFixed(1)}% error rate, ${local.iterationsPerMinute} journeys/min` +
            (relevantFaults.length > 0 ? `, ${relevantFaults.length} chaos fault(s) active` : ''),
          ],
          recommendation: relevantFaults.length > 0
            ? 'Active chaos faults detected — consider reverting'
            : 'Operations normal — add OAuth Grail scopes for latency metrics',
          activeFaults: relevantFaults.map(f => ({ type: f.type, target: f.target })),
          analysedAt: new Date().toISOString(),
        };
      }
      return {
        company, journeyType, windowMinutes, metrics: null,
        status: 'no_data',
        findings: [`No operational data found for ${company} / ${journeyType} in the last ${windowMinutes} minutes`],
        recommendation: 'Verify journey services are running and emitting BizEvents',
        activeFaults: [],
        analysedAt: new Date().toISOString(),
      };
    }

    const { status: rawOpsStatus, findings } = rulesBasedAnalysis(metrics);
    const status = rawOpsStatus;

    let recommendation = 'No action required — operations within normal parameters';
    if (status !== 'healthy') {
      const ollamaUp = await isOllamaAvailable();
      if (ollamaUp) {
        try {
          const llmResult = await chatJSON<{ recommendation: string }>([
            {
              role: 'system',
              content: `You are a Business Observability Operations Agent. Analyse service performance findings for ${company}/${journeyType} and provide ONE specific, actionable recommendation (max 2 sentences). If chaos faults are active, factor that in.`,
            },
            {
              role: 'user',
              content: `Findings: ${findings.join('; ')}\nP95 latency: ${(metrics.p95ProcessingTimeMs/1000).toFixed(2)}s, slow steps: [${metrics.slowSteps.join(', ')}], chaos faults: ${metrics.activeChaosCount}`,
            },
          ]);
          recommendation = llmResult.recommendation;
        } catch {
          recommendation = findings[0];
        }
      } else {
        recommendation = findings[0];
      }
    }

    log.info(`Operations result: ${status} — ${findings[0]}`);
    return {
      company, journeyType, windowMinutes, metrics, status, findings, recommendation,
      activeFaults: relevantFaults.map(f => ({ type: f.type, target: f.target })),
      analysedAt: new Date().toISOString(),
    };
  });
}

export default { analyseJourneyOperations };
