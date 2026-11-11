/**
 * CEO Agent — orchestrates Finance, Operations, Support, and Development (Fix-It)
 * agents in context of active journeys.
 *
 * For each registered journey the CEO:
 *  1. Requests briefings from all sub-agents in parallel
 *  2. Synthesises findings into a single executive summary (LLM or rules)
 *  3. Decides and dispatches: escalate to Fix-It, trigger chaos revert, or hold
 *  4. Records decision in Librarian memory for future pattern learning
 *
 * The CEO runs on a configurable polling interval (default 5 minutes).
 * Every cycle is fully traced in Dynatrace AI Observability.
 */

import { chatJSON, isOllamaAvailable } from '../../utils/llmClient.js';
import { analyseJourneyFinance }     from '../finance/financeAgent.js';
import { analyseJourneyOperations }  from '../operations/operationsAgent.js';
import { monitorJourneyHealth }      from '../support/supportAgent.js';
import { autoFix }                   from '../fixit/fixitAgent.js';
import { revertAll }                 from '../gremlin/gremlinAgent.js';
import { recordChaosEvent, recordFix } from '../librarian/librarianAgent.js';
import { withAgentSpan, getTracer }  from '../../utils/otelTracing.js';
import { createLogger }              from '../../utils/logger.js';

const log = createLogger('ceo');

// ─── Types ───────────────────────────────────────────────────

export interface JourneyRegistration {
  company: string;
  journeyType: string;
  domain: string;
  registeredAt: string;
  lastCycleAt?: string;
}

export type CeoDecision =
  | 'hold'            // all healthy — no action
  | 'monitor'         // watch closely but no action yet
  | 'escalate_fixit'  // hand off to Fix-It (Development) agent
  | 'revert_chaos'    // revert active chaos faults immediately
  | 'alert';          // log critical alert in Librarian

export interface CeoBriefing {
  journey: JourneyRegistration;
  finance:    Awaited<ReturnType<typeof analyseJourneyFinance>>;
  operations: Awaited<ReturnType<typeof analyseJourneyOperations>>;
  support:    Awaited<ReturnType<typeof monitorJourneyHealth>>;
  decision:   CeoDecision;
  rationale:  string;
  cycleAt:    string;
}

// ─── Journey Registry ─────────────────────────────────────────
// In-memory store of journeys the CEO watches.

const journeyRegistry = new Map<string, JourneyRegistration>();

export function registerJourney(company: string, journeyType: string, domain = ''): void {
  const key = `${company}::${journeyType}`;
  if (!journeyRegistry.has(key)) {
    journeyRegistry.set(key, { company, journeyType, domain, registeredAt: new Date().toISOString() });
    log.info(`CEO: registered journey ${company} / ${journeyType}`);
  }
}

export function unregisterJourney(company: string, journeyType: string): void {
  journeyRegistry.delete(`${company}::${journeyType}`);
  log.info(`CEO: unregistered journey ${company} / ${journeyType}`);
}

export function getRegisteredJourneys(): JourneyRegistration[] {
  return [...journeyRegistry.values()];
}

// ─── Decision logic ───────────────────────────────────────────

function rulesBasedDecision(
  finance:    CeoBriefing['finance'],
  operations: CeoBriefing['operations'],
  support:    CeoBriefing['support'],
): { decision: CeoDecision; rationale: string } {
  // Critical: active incident → always escalate to Fix-It
  if (support.status === 'incident') {
    return {
      decision: 'escalate_fixit',
      rationale: `Active incident on ${support.company}/${support.journeyType}: ${support.escalations[0]?.problemStatement ?? 'errors detected'}`,
    };
  }

  // Critical finance: negative ROI or near-zero conversion → alert CEO
  if (finance.status === 'critical') {
    return {
      decision: 'alert',
      rationale: `Revenue critical: ${finance.findings[0]}`,
    };
  }

  // Chaos faults are active AND ops degraded → revert chaos first
  if (operations.metrics?.activeChaosCount && operations.metrics.activeChaosCount > 0 && operations.status === 'critical') {
    return {
      decision: 'revert_chaos',
      rationale: `Critical performance + active chaos faults — reverting to restore baseline`,
    };
  }

  // Multiple warnings → monitor more closely
  const warningCount = [finance.status, operations.status, support.status]
    .filter(s => s === 'warning' || s === 'degraded' || s === 'monitoring').length;
  if (warningCount >= 2) {
    return {
      decision: 'monitor',
      rationale: `${warningCount} sub-agents reporting issues — entering close monitoring mode`,
    };
  }

  return { decision: 'hold', rationale: 'All sub-agents healthy — no action required' };
}

// ─── Single journey cycle ─────────────────────────────────────

export async function runJourneyCycle(registration: JourneyRegistration): Promise<CeoBriefing> {
  const { company, journeyType } = registration;
  const tracer = getTracer();

  return withAgentSpan('ceo', 'runJourneyCycle', {
    'journey.company':  company,
    'journey.type':     journeyType,
    'agent.role':       'ceo',
  }, async () => {
    log.info(`👔 CEO cycle: ${company} / ${journeyType}`);

    // All sub-agents run in parallel — CEO reads their outputs
    const [financeSettled, operationsSettled, supportSettled] = await Promise.allSettled([
      analyseJourneyFinance(company, journeyType),
      analyseJourneyOperations(company, journeyType),
      monitorJourneyHealth(company, journeyType),
    ]);

    const finance    = financeSettled.status    === 'fulfilled' ? financeSettled.value    : null;
    const operations = operationsSettled.status === 'fulfilled' ? operationsSettled.value : null;
    const support    = supportSettled.status    === 'fulfilled' ? supportSettled.value    : null;

    if (financeSettled.status    === 'rejected') log.warn(`Finance agent failed: ${(financeSettled.reason as Error).message}`);
    if (operationsSettled.status === 'rejected') log.warn(`Operations agent failed: ${(operationsSettled.reason as Error).message}`);
    if (supportSettled.status    === 'rejected') log.warn(`Support agent failed: ${(supportSettled.reason as Error).message}`);

    // Fall back to empty reports if a sub-agent crashed
    const financeReport    = finance    ?? { status: 'no_data', findings: [], recommendation: '', metrics: null, company, journeyType, windowMinutes: 60, analysedAt: new Date().toISOString() } as CeoBriefing['finance'];
    const operationsReport = operations ?? { status: 'no_data', findings: [], recommendation: '', metrics: null, activeFaults: [], company, journeyType, windowMinutes: 60, analysedAt: new Date().toISOString() } as CeoBriefing['operations'];
    const supportReport    = support    ?? { status: 'no_data', escalations: [], dtProblems: [], errorRatePct: 0, avgSatisfaction: 0, churnRiskCount: 0, company, journeyType, analysedAt: new Date().toISOString() } as CeoBriefing['support'];

    // Rules first — fast and deterministic
    let { decision, rationale } = rulesBasedDecision(financeReport, operationsReport, supportReport);

    // LLM enriches the rationale when status is non-trivial and Ollama is available
    const nonTrivial = decision !== 'hold';
    const ollamaUp   = await isOllamaAvailable();
    if (nonTrivial && ollamaUp) {
      try {
        const llmResult = await chatJSON<{ decision: CeoDecision; rationale: string }>([
          {
            role: 'system',
            content: `You are the CEO Agent for a Business Observability platform. Review the sub-agent briefings and confirm or override the rules-based decision.
Valid decisions: hold | monitor | escalate_fixit | revert_chaos | alert
Respond JSON: {"decision":"<one of the above>","rationale":"<one sentence justification>"}`,
          },
          {
            role: 'user',
            content: `Company: ${company}, Journey: ${journeyType}
Finance: ${financeReport.status} — ${financeReport.findings[0] ?? 'no findings'}
Operations: ${operationsReport.status} — ${operationsReport.findings[0] ?? 'no findings'} (chaos faults: ${operationsReport.metrics?.activeChaosCount ?? 0})
Support: ${supportReport.status} — error rate ${supportReport.errorRatePct.toFixed(1)}%, escalations: ${supportReport.escalations.length}
Rules-based decision: ${decision} — ${rationale}`,
          },
        ]);
        // Only accept the LLM decision if it's a valid option
        const validDecisions: CeoDecision[] = ['hold', 'monitor', 'escalate_fixit', 'revert_chaos', 'alert'];
        if (validDecisions.includes(llmResult.decision)) {
          decision  = llmResult.decision;
          rationale = llmResult.rationale;
        }
      } catch {
        // Keep rules-based decision on LLM failure
      }
    }

    // Act on the decision
    await executeDecision(decision, company, journeyType, supportReport, rationale);

    // Always emit a summary LLM call so AI Observability shows the CEO agent every cycle.
    // This fires even for healthy state — Ollama is skipped gracefully when unavailable.
    const ollamaUpSummary = await isOllamaAvailable();
    if (ollamaUpSummary) {
      try {
        await chatJSON<{ summary: string }>([
          {
            role: 'system',
            content: `You are the CEO Agent for ${company}. Summarise the sub-agent briefing in one sentence for the Dynatrace AI Observability dashboard.`,
          },
          {
            role: 'user',
            content: `Finance: ${financeReport.status} — ${financeReport.findings[0] ?? 'ok'}. Ops: ${operationsReport.status} — ${operationsReport.findings[0] ?? 'ok'}. Support: ${supportReport.status} errors=${supportReport.errorRatePct.toFixed(1)}%. Decision: ${decision}.`,
          },
        ]);
      } catch { /* non-fatal */ }
    }

    // Update registry
    const key = `${company}::${journeyType}`;
    const reg = journeyRegistry.get(key);
    if (reg) reg.lastCycleAt = new Date().toISOString();

    const briefing: CeoBriefing = {
      journey: registration,
      finance: financeReport,
      operations: operationsReport,
      support: supportReport,
      decision,
      rationale,
      cycleAt: new Date().toISOString(),
    };

    log.info(`CEO decision: ${decision} — ${rationale}`);
    return briefing;
  });
}

async function executeDecision(
  decision: CeoDecision,
  company: string,
  journeyType: string,
  support: CeoBriefing['support'],
  rationale: string,
): Promise<void> {
  switch (decision) {
    case 'escalate_fixit': {
      const esc = support.escalations[0];
      if (esc?.dtProblemIds[0]) {
        log.info(`CEO → Fix-It: escalating problem ${esc.dtProblemIds[0]}`);
        autoFix(esc.dtProblemIds[0]).catch(err =>
          log.error(`Fix-It escalation failed: ${err.message}`)
        );
      }
      break;
    }
    case 'revert_chaos': {
      log.info(`CEO → Nemesis: reverting all chaos faults for ${company}`);
      revertAll().catch(err => log.error(`Chaos revert failed: ${err.message}`));
      break;
    }
    case 'alert': {
      await recordChaosEvent({
        chaosId: `ceo-alert-${Date.now()}`,
        type: 'target_company',
        target: `${company}::${journeyType}`,
        injectedAt: new Date().toISOString(),
        details: { rationale, source: 'ceo-agent' },
      }).catch(() => {});
      break;
    }
    default:
      break;
  }
}

// ─── Scheduler ───────────────────────────────────────────────

let schedulerInterval: ReturnType<typeof setInterval> | null = null;
const latestBriefings = new Map<string, CeoBriefing>();

export function startCeoScheduler(intervalMs = 5 * 60 * 1000): void {
  if (schedulerInterval) return;
  log.info(`👔 CEO scheduler started — cycle every ${Math.round(intervalMs / 60000)}m`);
  schedulerInterval = setInterval(async () => {
    const journeys = getRegisteredJourneys();
    if (journeys.length === 0) return;
    for (const j of journeys) {
      try {
        const briefing = await runJourneyCycle(j);
        latestBriefings.set(`${j.company}::${j.journeyType}`, briefing);
      } catch (err: any) {
        log.error(`CEO cycle failed for ${j.company}/${j.journeyType}: ${err.message}`);
      }
    }
  }, intervalMs);
}

export function stopCeoScheduler(): void {
  if (schedulerInterval) { clearInterval(schedulerInterval); schedulerInterval = null; }
  log.info('CEO scheduler stopped');
}

export function getCeoStatus(): { running: boolean; journeyCount: number; latestBriefings: CeoBriefing[] } {
  return {
    running: !!schedulerInterval,
    journeyCount: journeyRegistry.size,
    latestBriefings: [...latestBriefings.values()],
  };
}

export default { registerJourney, unregisterJourney, getRegisteredJourneys, startCeoScheduler, stopCeoScheduler, getCeoStatus, runJourneyCycle };
