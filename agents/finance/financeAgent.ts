/**
 * Finance Agent — monitors revenue, conversion, and customer value
 * for each active journey using Grail BizEvent data.
 *
 * Answers: Is this journey making money? Are conversions healthy?
 * Is revenue-per-customer trending correctly?
 *
 * Reports structured findings that the CEO Agent reads.
 */

import { chatJSON, isOllamaAvailable } from '../../utils/llmClient.js';
import { queryJourneyRevenue, queryCompanySummary, queryJourneyLocal, GrailRecord } from '../../utils/grailQueryHelper.js';
import { withAgentSpan } from '../../utils/otelTracing.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('finance');

// ─── Types ───────────────────────────────────────────────────

export interface RevenueMetrics {
  avgTransactionValue: number;
  avgOrderTotal: number;
  avgRevenuePerCustomer: number;
  avgConversionRate: number;
  avgAcquisitionCost: number;
  avgCustomerLifetimeValue: number;
  errorCount: number;
  totalEvents: number;
  roi: number;           // (revenuePerCustomer - acquisitionCost) / acquisitionCost
  conversionHealthPct: number;  // conversionRate as percentage
}

export interface FinanceReport {
  company: string;
  journeyType: string;
  windowMinutes: number;
  metrics: RevenueMetrics | null;
  status: 'healthy' | 'warning' | 'critical' | 'no_data';
  findings: string[];
  recommendation: string;
  analysedAt: string;
}

// ─── Metric computation (no LLM needed for maths) ────────────

function computeMetrics(records: GrailRecord[]): RevenueMetrics | null {
  const valid = records.filter(r => r.transactionValue != null || r.revenuePerCustomer != null);
  if (valid.length === 0) return null;

  const avg = (field: keyof GrailRecord) => {
    const vals = valid.map(r => Number(r[field] ?? 0)).filter(v => !isNaN(v) && v > 0);
    return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  };

  const avgRev  = avg('revenuePerCustomer');
  const avgAcq  = avg('acquisitionCost');
  const roi     = avgAcq > 0 ? (avgRev - avgAcq) / avgAcq : 0;

  return {
    avgTransactionValue:     avg('transactionValue'),
    avgOrderTotal:            avg('orderTotal'),
    avgRevenuePerCustomer:    avgRev,
    avgConversionRate:        avg('conversionRate'),
    avgAcquisitionCost:       avgAcq,
    avgCustomerLifetimeValue: avg('customerLifetimeValue'),
    errorCount:               records.filter(r => r.hasError === true || r.hasError === 'true').length,
    totalEvents:              records.length,
    roi,
    conversionHealthPct:      avg('conversionRate') * 100,
  };
}

function rulesBasedAnalysis(metrics: RevenueMetrics): { status: FinanceReport['status']; findings: string[] } {
  const findings: string[] = [];
  let status: FinanceReport['status'] = 'healthy';

  if (metrics.avgConversionRate < 0.03) {
    findings.push(`Conversion rate critically low: ${(metrics.avgConversionRate * 100).toFixed(1)}% (threshold 3%)`);
    status = 'critical' as FinanceReport['status'];
  } else if (metrics.avgConversionRate < 0.05) {
    findings.push(`Conversion rate below baseline: ${(metrics.avgConversionRate * 100).toFixed(1)}% (baseline 5%)`);
    if ((status as string) !== 'critical') status = 'warning';
  }

  if (metrics.roi < 0) {
    findings.push(`Negative ROI: ${(metrics.roi * 100).toFixed(1)}% — acquisition cost exceeds revenue`);
    status = 'critical' as FinanceReport['status'];
  } else if (metrics.roi < 0.5) {
    findings.push(`Low ROI: ${(metrics.roi * 100).toFixed(1)}% — acquisition cost is high relative to revenue`);
    if ((status as string) !== 'critical') status = 'warning';
  }

  const errorRate = metrics.totalEvents > 0 ? metrics.errorCount / metrics.totalEvents : 0;
  if (errorRate > 0.1) {
    findings.push(`High error rate impacting revenue: ${(errorRate * 100).toFixed(1)}% of journey steps failing`);
    if (status !== 'critical') status = 'warning';
  }

  if (metrics.totalEvents < 5) {
    findings.push(`Low data volume: only ${metrics.totalEvents} events in window — analysis may not be representative`);
  }

  if (findings.length === 0) {
    findings.push(`Revenue healthy: ${(metrics.avgConversionRate * 100).toFixed(1)}% conversion, ROI ${(metrics.roi * 100).toFixed(1)}%`);
  }

  return { status, findings };
}

// ─── Core analysis ───────────────────────────────────────────

export async function analyseJourneyFinance(
  company: string,
  journeyType: string,
  windowMinutes = 60,
): Promise<FinanceReport> {
  return withAgentSpan('finance', 'analyseJourneyFinance', {
    'journey.company': company,
    'journey.type': journeyType,
  }, async () => {
    log.info(`📊 Finance analysis: ${company} / ${journeyType} (${windowMinutes}m window)`);

    const result = await queryJourneyRevenue(company, journeyType, windowMinutes);
    const metrics = computeMetrics(result.records);

    if (!metrics) {
      // Grail unavailable — use local auto-load stats as proxy metrics
      const local = await queryJourneyLocal(company, journeyType);
      if (local) {
        const errorRate = local.errorRatePct / 100;
        const syntheticStatus: FinanceReport['status'] = local.errorRatePct > 15 ? 'warning' : 'healthy';
        return {
          company, journeyType, windowMinutes,
          metrics: {
            avgTransactionValue: 0, avgOrderTotal: 0, avgRevenuePerCustomer: 0,
            avgConversionRate: 1 - errorRate, avgAcquisitionCost: 0,
            avgCustomerLifetimeValue: 0, errorCount: local.errorCount,
            totalEvents: local.totalIterations, roi: 0,
            conversionHealthPct: (1 - errorRate) * 100,
          },
          status: syntheticStatus,
          findings: [
            `Local data (Grail not configured): ${local.iterationsPerMinute}/min, ` +
            `${local.errorRatePct.toFixed(1)}% error rate across ${local.totalIterations} journeys, ` +
            `${local.servicesRunning} services running`,
          ],
          recommendation: local.errorRatePct > 5
            ? 'Error rate elevated — check service logs for root cause'
            : 'Journey is running — add OAuth Grail scopes for full revenue metrics',
          analysedAt: new Date().toISOString(),
        };
      }
      return {
        company, journeyType, windowMinutes, metrics: null,
        status: 'no_data',
        findings: [`No BizEvent data found for ${company} / ${journeyType} in the last ${windowMinutes} minutes`],
        recommendation: 'Verify journey is generating BizEvents — check OneAgent configuration',
        analysedAt: new Date().toISOString(),
      };
    }

    const { status: rawStatus, findings } = rulesBasedAnalysis(metrics);
    const status = rawStatus;

    // Only invoke LLM for recommendation when Ollama is available and status is non-healthy
    let recommendation = 'No action required — metrics within normal range';

    if (status !== 'healthy') {
      const ollamaUp = await isOllamaAvailable();
      if (ollamaUp) {
        try {
          const result = await chatJSON<{ recommendation: string }>([
            {
              role: 'system',
              content: `You are a Business Observability Finance Agent. Analyse these findings for ${company}/${journeyType} and provide ONE specific, actionable recommendation (max 2 sentences).`,
            },
            {
              role: 'user',
              content: `Findings: ${findings.join('; ')}\nMetrics: conversion=${(metrics.avgConversionRate*100).toFixed(1)}%, ROI=${(metrics.roi*100).toFixed(1)}%, avgRevenue=${metrics.avgRevenuePerCustomer.toFixed(2)}, errors=${metrics.errorCount}/${metrics.totalEvents}`,
            },
          ]);
          recommendation = result.recommendation;
        } catch {
          recommendation = findings[0]; // Fall back to first finding as recommendation
        }
      } else {
        recommendation = findings[0];
      }
    }

    log.info(`Finance result: ${status} — ${findings[0]}`);
    return {
      company, journeyType, windowMinutes, metrics, status, findings, recommendation,
      analysedAt: new Date().toISOString(),
    };
  });
}

/** Summarise all active journeys for a company — used in CEO briefing. */
export async function getCompanyFinanceSummary(company: string): Promise<{
  company: string;
  journeys: Array<{ journeyType: string; status: string; avgRevenue: number; conversionPct: number }>;
}> {
  return withAgentSpan('finance', 'getCompanyFinanceSummary', { 'journey.company': company }, async () => {
    const result = await queryCompanySummary(company);
    const journeys = result.records.map(r => ({
      journeyType: String(r.journeyType ?? 'unknown'),
      status: Number(r.errorCount ?? 0) / Math.max(Number(r.totalEvents ?? 1), 1) > 0.1 ? 'warning' : 'healthy',
      avgRevenue: Number(r.avgRevenue ?? 0),
      conversionPct: Number(r.avgConversion ?? 0) * 100,
    }));
    return { company, journeys };
  });
}

export default { analyseJourneyFinance, getCompanyFinanceSummary };
