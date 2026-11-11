/**
 * Support Agent — watches for problems on active journeys, combining
 * Dynatrace problem detection with BizEvent error signals.
 *
 * When issues are found it packages a structured escalation that the
 * CEO Agent can hand off to the Development Agent (Fix-It).
 *
 * Answers: Is something broken on this journey right now?
 * What is the customer impact? What needs fixing?
 */

import { chatJSON, isOllamaAvailable } from '../../utils/llmClient.js';
import { queryJourneyHealth } from '../../utils/grailQueryHelper.js';
import { getProblems, DTProblem } from '../../tools/dynatrace/dtTools.js';
import { withAgentSpan } from '../../utils/otelTracing.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('support');

// ─── Types ───────────────────────────────────────────────────

export interface SupportEscalation {
  id: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  company: string;
  journeyType: string;
  /** Plain-English problem description for the Development agent. */
  problemStatement: string;
  /** Steps that are failing and need attention. */
  affectedSteps: string[];
  /** Dynatrace problem IDs that correlate, if any. */
  dtProblemIds: string[];
  errorRatePct: number;
  customerImpactSummary: string;
  createdAt: string;
}

export interface SupportReport {
  company: string;
  journeyType: string;
  status: 'clear' | 'monitoring' | 'incident' | 'no_data';
  escalations: SupportEscalation[];
  dtProblems: DTProblem[];
  errorRatePct: number;
  avgSatisfaction: number;
  churnRiskCount: number;
  analysedAt: string;
}

// ─── Helpers ─────────────────────────────────────────────────

function buildEscalationId(company: string, journeyType: string): string {
  return `esc-${company.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}`;
}

function getSeverity(errorRatePct: number, dtProblems: DTProblem[]): SupportEscalation['severity'] {
  const hasCritical = dtProblems.some(p => p.severityLevel === 'AVAILABILITY' || p.severityLevel === 'ERROR');
  if (hasCritical || errorRatePct > 30) return 'critical';
  if (errorRatePct > 15) return 'high';
  if (errorRatePct > 5)  return 'medium';
  return 'low';
}

// ─── Core analysis ───────────────────────────────────────────

export async function monitorJourneyHealth(
  company: string,
  journeyType: string,
  windowMinutes = 30,
): Promise<SupportReport> {
  return withAgentSpan('support', 'monitorJourneyHealth', {
    'journey.company': company,
    'journey.type': journeyType,
  }, async () => {
    log.info(`🔍 Support monitoring: ${company} / ${journeyType}`);

    const [healthResult, allProblems] = await Promise.all([
      queryJourneyHealth(company, journeyType, windowMinutes),
      getProblems('1h').catch(() => [] as DTProblem[]),
    ]);

    const records = healthResult.records;

    if (records.length === 0) {
      return {
        company, journeyType,
        status: 'no_data',
        escalations: [], dtProblems: [],
        errorRatePct: 0, avgSatisfaction: 0, churnRiskCount: 0,
        analysedAt: new Date().toISOString(),
      };
    }

    // Compute BizEvent-level error signals
    const errorCount = records.filter(r => r.hasError === true || r.hasError === 'true').length;
    const errorRatePct = (errorCount / records.length) * 100;

    const satisfactionVals = records
      .map(r => Number(r.satisfactionRating ?? 0))
      .filter(v => v > 0);
    const avgSatisfaction = satisfactionVals.length > 0
      ? satisfactionVals.reduce((a, b) => a + b, 0) / satisfactionVals.length
      : 0;

    const churnRiskCount = records.filter(r =>
      String(r.churnRisk ?? '').toLowerCase() === 'high' ||
      String(r.abandonmentRisk ?? '').toLowerCase() === 'high'
    ).length;

    // Identify failing steps
    const stepErrors: Record<string, number> = {};
    const stepCounts: Record<string, number> = {};
    records.forEach(r => {
      const step = String(r.stepName ?? 'unknown');
      stepCounts[step] = (stepCounts[step] ?? 0) + 1;
      if (r.hasError === true || r.hasError === 'true') {
        stepErrors[step] = (stepErrors[step] ?? 0) + 1;
      }
    });

    const affectedSteps = Object.entries(stepErrors)
      .filter(([step, errs]) => (errs / (stepCounts[step] ?? 1)) > 0.1)
      .map(([step]) => step);

    // Filter DT problems by company name (fuzzy match on title)
    const companyLower = company.toLowerCase();
    const dtProblems = allProblems.filter(p =>
      String(p.title || '').toLowerCase().includes(companyLower)
    );

    // Determine overall status
    let status: SupportReport['status'] = 'clear';
    if (errorRatePct > 5 || dtProblems.length > 0) status = 'monitoring';
    if (errorRatePct > 15 || dtProblems.some(p => p.severityLevel === 'AVAILABILITY')) status = 'incident';

    const escalations: SupportEscalation[] = [];

    if (status !== 'clear') {
      const severity = getSeverity(errorRatePct, dtProblems);
      let problemStatement = `${company}/${journeyType} has a ${severity} issue: ${errorRatePct.toFixed(1)}% error rate`;
      if (affectedSteps.length > 0) problemStatement += ` on steps: ${affectedSteps.join(', ')}`;
      if (dtProblems.length > 0) problemStatement += `. Dynatrace detected: ${dtProblems[0].title}`;

      // LLM enriches the problem statement only when meaningful data exists
      const ollamaUp = await isOllamaAvailable();
      if (ollamaUp && (errorRatePct > 10 || dtProblems.length > 0)) {
        try {
          const llmResult = await chatJSON<{ problemStatement: string; customerImpact: string }>([
            {
              role: 'system',
              content: `You are a Support Agent for ${company}. Summarise this incident in plain English for the Development team (2 sentences each). Focus on business impact.`,
            },
            {
              role: 'user',
              content: `Error rate: ${errorRatePct.toFixed(1)}%, affected steps: [${affectedSteps.join(', ')}], avg satisfaction: ${avgSatisfaction.toFixed(1)}/5, churn risk events: ${churnRiskCount}, DT problems: ${dtProblems.map(p => p.title).join('; ')}`,
            },
          ]);
          problemStatement = llmResult.problemStatement;
          escalations.push({
            id: buildEscalationId(company, journeyType),
            severity, company, journeyType, problemStatement,
            affectedSteps,
            dtProblemIds: dtProblems.map(p => p.problemId),
            errorRatePct,
            customerImpactSummary: llmResult.customerImpact,
            createdAt: new Date().toISOString(),
          });
        } catch {
          escalations.push({
            id: buildEscalationId(company, journeyType),
            severity, company, journeyType, problemStatement,
            affectedSteps,
            dtProblemIds: dtProblems.map(p => p.problemId),
            errorRatePct,
            customerImpactSummary: `${churnRiskCount} customers at high churn risk; satisfaction ${avgSatisfaction.toFixed(1)}/5`,
            createdAt: new Date().toISOString(),
          });
        }
      } else {
        escalations.push({
          id: buildEscalationId(company, journeyType),
          severity, company, journeyType, problemStatement,
          affectedSteps,
          dtProblemIds: dtProblems.map(p => p.problemId),
          errorRatePct,
          customerImpactSummary: `${churnRiskCount} customers at high churn risk; satisfaction ${avgSatisfaction.toFixed(1)}/5`,
          createdAt: new Date().toISOString(),
        });
      }
    }

    log.info(`Support result: ${status}, errorRate=${errorRatePct.toFixed(1)}%, escalations=${escalations.length}`);
    return {
      company, journeyType, status, escalations, dtProblems,
      errorRatePct, avgSatisfaction, churnRiskCount,
      analysedAt: new Date().toISOString(),
    };
  });
}

export default { monitorJourneyHealth };
