/**
 * Nemesis Agent — controlled chaos via feature flag manipulation.
 * Wraps the EXISTING feature flag system to inject errors, enable slow
 * responses, disable circuit breakers, and target specific companies.
 * Uses LLM reasoning to choose the best chaos recipe for a scenario.
 */

import { v4 as uuidv4 } from 'uuid';
import { chaosRecipes, ChaosResult, ChaosParams, ChaosType, getRecipeList } from '../../tools/chaos/chaosRecipes.js';
import { recordChaosEvent, recordChaosPlanApproved, recordChaosRevert, recordChaosVerification, recordSemanticChaosPattern, searchSimilar } from '../librarian/librarianAgent.js';
import { chatJSON, isOllamaAvailable } from '../../utils/llmClient.js';
import { config } from '../../utils/config.js';
import { createLogger } from '../../utils/logger.js';
import { sendChaosEvent, sendChaosLifecycleEvent, sendChaosRevertEvent } from '../../utils/dtEventHelper.js';
import { withAgentSpan } from '../../utils/otelTracing.js';
import { prepareSmartChaosRequest } from '../../utils/smartChaosContract.js';

const log = createLogger('nemesis');

// ─── Dynamic Backend URL Resolution ────────────────────────────
// The agents may be running on a distributed backend (not localhost).
// Try environment variables first, then fall back to localhost.
function getBackendBaseUrl(): string {
  // Priority 1: Explicit backend URL from environment
  if (process.env.BACKEND_URL) {
    return process.env.BACKEND_URL.replace(/\/+$/, '');
  }
  
  // Priority 2: Hostname from environment
  if (process.env.BACKEND_HOST && process.env.BACKEND_PORT) {
    const protocol = process.env.BACKEND_PROTOCOL || 'http';
    return `${protocol}://${process.env.BACKEND_HOST}:${process.env.BACKEND_PORT}`;
  }
  
  // Priority 3: Service name (common in containers)
  if (process.env.SERVICE_HOST) {
    const port = process.env.SERVICE_PORT || process.env.PORT || 8080;
    return `http://${process.env.SERVICE_HOST}:${port}`;
  }
  
  // Fallback: localhost (works for local dev)
  const port = process.env.PORT || 8080;
  return `http://localhost:${port}`;
}

// ─── State ────────────────────────────────────────────────────

const activeFaults: Map<string, ChaosResult> = new Map();
const revertTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

interface ChaosExperimentContext {
  experimentId: string;
  runId: string;
  scenarioId: string;
  hypothesis: string;
  expectedImpact: string;
  blastRadius: string;
  objectiveContext?: Record<string, unknown>;
  semanticDirective?: {
    faultType?: string;
    targetField?: string;
    impact?: string;
    stepName?: string;
  };
}

interface VerificationResult {
  score: number;
  success: boolean;
  summary: string;
  evidence: Record<string, unknown>;
}

interface ObjectiveContractInput {
  customer?: {
    name?: string;
    domain?: string;
    vertical?: string;
    horizontal?: string;
  };
  journey?: {
    name?: string;
    type?: string;
    businessGoal?: string;
    criticality?: 'medium' | 'high';
  };
  businessObjectives?: Array<{
    objectiveId?: string;
    kpi?: string;
    targetDirection?: 'up' | 'down' | 'maintain';
    priority?: number;
  }>;
  criticalSteps?: string[];
  failureModes?: string[];
  riskPolicy?: {
    tier?: 'tier0' | 'tier1' | 'tier2';
    requiresApproval?: boolean;
    maxBlastRadius?: string;
    maxTrafficPercent?: number;
  };
  observabilityRequirements?: {
    requiredSignals?: string[];
    mustCorrelateBusinessToTechnical?: boolean;
  };
  chaosObjectiveInputs?: {
    allowedScenarios?: string[];
    preferredMode?: string;
    verificationWindowsSec?: {
      postInject?: number;
      postRollback?: number;
    };
  };
}

interface VerificationWindowConfig {
  postInject?: number;
  postRollback?: number;
}

interface JourneyStepInput {
  stepName?: string;
  serviceName?: string;
  name?: string;
  service?: string;
  chaosDirective?: {
    faultType?: string;
    targetService?: string;
    targetField?: string;
    impact?: string;
    businessImpact?: string;
    stepName?: string;
  };
}

interface SmartChaosRequest {
  goal?: string;
  objectiveContract?: ObjectiveContractInput;
  steps?: JourneyStepInput[];
  preferredType?: ChaosType;
  preferredTarget?: string;
  preferredDirective?: JourneyStepInput['chaosDirective'];
  businessPattern?: {
    key?: string;
    label?: string;
    scenario?: string;
  };
}

interface SmartChaosPlan {
  planId: string;
  type: ChaosType;
  target: string;
  intensity: number;
  durationMs: number;
  reasoning: string;
  details: Record<string, unknown>;
}

const KNOWN_CHAOS_TYPES: Set<ChaosType> = new Set([
  'enable_errors',
  'increase_error_rate',
  'slow_responses',
  'disable_circuit_breaker',
  'disable_cache',
  'dependency_timeout_storm',
  'latency_brownout',
  'target_company',
  'custom_flag',
]);

function uniqueStrings(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

function asChaosType(value: string | undefined | null): ChaosType | null {
  const normalized = String(value || '').trim() as ChaosType;
  return KNOWN_CHAOS_TYPES.has(normalized) ? normalized : null;
}

function normalizeSmartChaosRequest(input: string | SmartChaosRequest): SmartChaosRequest {
  return prepareSmartChaosRequest(input).request as SmartChaosRequest;
}

function deriveDirectiveFromSteps(steps?: JourneyStepInput[]): JourneyStepInput['chaosDirective'] | undefined {
  for (const step of Array.isArray(steps) ? steps : []) {
    const directive = step.chaosDirective;
    if (directive && (directive.faultType || directive.targetService || directive.targetField || directive.impact || directive.businessImpact)) {
      return directive;
    }
  }
  return undefined;
}

function mapDirectiveToChaosType(directive?: JourneyStepInput['chaosDirective'], allowedTypes: ChaosType[] = []): ChaosType | null {
  if (!directive) return null;
  const text = `${directive.faultType || ''} ${directive.impact || ''} ${directive.businessImpact || ''}`.toLowerCase();
  const mappings: Array<{ test: RegExp; type: ChaosType }> = [
    { test: /slow|latency|drag/, type: 'slow_responses' },
    { test: /timeout|dependency/, type: 'dependency_timeout_storm' },
    { test: /error|fail|blocker|trust_breaker/, type: 'increase_error_rate' },
    { test: /cache|price|state|stale/, type: 'disable_cache' },
    { test: /semantic|data_corruption|corruption|inventory|approval|zero_order_total|invalid_discount/, type: 'enable_errors' },
  ];

  const match = mappings.find((entry) => entry.test.test(text));
  if (match && (allowedTypes.length === 0 || allowedTypes.includes(match.type))) {
    return match.type;
  }

  return allowedTypes[0] || null;
}

function summarizeJourneyArchitecture(steps?: JourneyStepInput[]): string {
  const normalizedSteps = Array.isArray(steps) ? steps : [];
  if (!normalizedSteps.length) {
    return 'none specified';
  }

  return normalizedSteps
    .map((step, index) => {
      const stepName = String(step.stepName || step.name || `step_${index + 1}`).trim();
      const serviceName = String(step.serviceName || step.service || stepName).trim();
      const directive = step.chaosDirective;
      const directiveSummary = directive
        ? `${directive.faultType || 'chaos'} -> ${directive.targetService || serviceName}${directive.targetField ? ` (${directive.targetField})` : ''}`
        : 'no directive';
      return `${index + 1}. ${stepName} [${serviceName}] (${directiveSummary})`;
    })
    .join('\n');
}

function getAllowedChaosTypes(contract?: ObjectiveContractInput): ChaosType[] {
  return uniqueStrings(contract?.chaosObjectiveInputs?.allowedScenarios || [])
    .map((value) => asChaosType(value))
    .filter((value): value is ChaosType => Boolean(value));
}

function scoreJourneyStepTarget(step: JourneyStepInput, index: number, goal: string, businessPatternKey: string): number {
  const stepName = String(step.stepName || step.name || '').trim().toLowerCase();
  const serviceName = String(step.serviceName || step.service || '').trim().toLowerCase();
  const haystack = `${stepName} ${serviceName}`.trim();
  const goalText = String(goal || '').trim().toLowerCase();

  const patternRules: Record<string, { tokens: RegExp[]; keywords: RegExp[] }> = {
    journey_blocker: {
      tokens: ['enable_errors', 'dependency_timeout_storm', 'increase_error_rate'].map((value) => new RegExp(value.replace(/_/g, '\\s*[_-]?\\s*'), 'i')),
      keywords: [/checkout/i, /payment/i, /order/i, /booking/i, /confirm/i, /auth/i, /login/i, /approval/i],
    },
    conversion_drag: {
      tokens: ['slow_responses', 'latency_brownout', 'dependency_timeout_storm'].map((value) => new RegExp(value.replace(/_/g, '\\s*[_-]?\\s*'), 'i')),
      keywords: [/search/i, /catalog/i, /vehicle/i, /selection/i, /browse/i, /inventory/i, /availability/i, /quote/i, /discovery/i],
    },
    trust_breaker: {
      tokens: ['increase_error_rate', 'enable_errors', 'slow_responses'].map((value) => new RegExp(value.replace(/_/g, '\\s*[_-]?\\s*'), 'i')),
      keywords: [/payment/i, /checkout/i, /order/i, /confirm/i, /auth/i, /login/i, /identity/i, /billing/i, /booking/i],
    },
  };

  const rules = patternRules[businessPatternKey] || patternRules.journey_blocker;
  let score = Math.max(0, 20 - index);

  if (rules.tokens.some((pattern) => pattern.test(haystack) || pattern.test(goalText))) {
    score += 120;
  }

  if (rules.keywords.some((pattern) => pattern.test(haystack) || pattern.test(goalText))) {
    score += 80;
  }

  if (/(payment|checkout|order|confirm|booking|auth|login|approval|inventory|search|catalog|vehicle|selection)/i.test(haystack)) {
    score += 35;
  }

  if (goalText && (goalText.includes(stepName) || goalText.includes(serviceName))) {
    score += 60;
  }

  return score;
}

function deriveTargetFromObjectiveContract(
  contract?: ObjectiveContractInput,
  steps?: JourneyStepInput[],
  goal = '',
  businessPatternKey = '',
): string {
  const criticalSteps = uniqueStrings(contract?.criticalSteps || []);
  const normalizedSteps = Array.isArray(steps) ? steps : [];
  const scoredSteps = normalizedSteps
    .map((step, index) => ({ step, index, score: scoreJourneyStepTarget(step, index, goal, businessPatternKey) }))
    .sort((left, right) => right.score - left.score || left.index - right.index);

  for (const criticalStep of criticalSteps) {
    const matchingStep = normalizedSteps.find((step) => {
      const stepName = String(step.stepName || step.name || '').trim().toLowerCase();
      return stepName === criticalStep.toLowerCase();
    });
    if (matchingStep) {
      return String(
        matchingStep.serviceName || matchingStep.service || matchingStep.stepName || matchingStep.name || ''
      ).trim();
    }
  }

  const bestScoredStep = scoredSteps[0]?.step;
  if (bestScoredStep) {
    return String(bestScoredStep.serviceName || bestScoredStep.service || bestScoredStep.stepName || bestScoredStep.name || '').trim();
  }

  const firstStep = normalizedSteps[0];
  if (firstStep) {
    return String(firstStep.serviceName || firstStep.service || firstStep.stepName || firstStep.name || '').trim();
  }

  const contractScopeTarget = String(
    (contract as any)?.serviceLevelObjective?.scope?.serviceName
    || contract?.journey?.name
    || contract?.journey?.type
    || ''
  ).trim();

  return contractScopeTarget || 'global';
}

function constrainChaosPlan(params: {
  plan: {
    type?: ChaosType;
    target?: string;
    intensity?: number;
    durationMs?: number;
    details?: Record<string, unknown>;
  };
  request: SmartChaosRequest;
}): {
  type: ChaosType;
  target: string;
  intensity: number;
  durationMs: number;
  details: Record<string, unknown>;
} {
  const contract = params.request.objectiveContract;
  const allowedTypes = getAllowedChaosTypes(contract);
  const directive = params.request.preferredDirective || deriveDirectiveFromSteps(params.request.steps);
  const derivedTarget = deriveTargetFromObjectiveContract(
    contract,
    params.request.steps,
    params.request.goal,
    params.request.businessPattern?.key || '',
  );
  const preferredType = asChaosType(params.request.preferredType || null);
  const directiveType = mapDirectiveToChaosType(directive, allowedTypes);
  const requestedType = directiveType || preferredType || params.plan.type || 'enable_errors';
  const type = allowedTypes.length > 0 && !allowedTypes.includes(requestedType)
    ? allowedTypes[0]
    : requestedType;
  const tier = contract?.riskPolicy?.tier || 'tier1';
  const maxTrafficPercent = Number(contract?.riskPolicy?.maxTrafficPercent || 20);
  const maxIntensity = tier === 'tier2' ? 4 : maxTrafficPercent <= 10 ? 4 : maxTrafficPercent <= 15 ? 6 : 8;
  const cappedIntensity = Math.max(1, Math.min(params.plan.intensity ?? 5, maxIntensity));
  const maxDurationMs = tier === 'tier2' ? 2 * 60_000 : tier === 'tier1' ? 5 * 60_000 : 8 * 60_000;
  const durationMs = Math.max(30_000, Math.min(params.plan.durationMs ?? 3 * 60_000, maxDurationMs));
  const preferredTarget = String(params.request.preferredTarget || '').trim();
  const directiveTarget = String(directive?.targetService || '').trim();
  const target = String(preferredTarget || directiveTarget || params.plan.target || '').trim();

  return {
    type,
    target: target && target !== 'auto' && target !== 'global' ? target : derivedTarget,
    intensity: cappedIntensity,
    durationMs,
    details: {
      ...(params.plan.details || {}),
      serviceDirective: directive ? {
        faultType: directive.faultType || null,
        targetService: directiveTarget || null,
        targetField: directive.targetField || null,
        impact: directive.impact || directive.businessImpact || null,
        stepName: directive.stepName || null,
      } : undefined,
      objectiveContext: contract
        ? {
            customerName: contract.customer?.name,
            journeyName: contract.journey?.name,
            journeyType: contract.journey?.type,
            businessGoal: contract.journey?.businessGoal,
            criticality: contract.journey?.criticality,
            businessObjectives: (contract.businessObjectives || []).map((objective) => ({
              objectiveId: objective.objectiveId,
              kpi: objective.kpi,
              targetDirection: objective.targetDirection,
              priority: objective.priority,
            })),
            criticalSteps: contract.criticalSteps || [],
            failureModes: contract.failureModes || [],
            allowedScenarios: allowedTypes,
            requiredSignals: contract.observabilityRequirements?.requiredSignals || [],
          }
        : undefined,
    },
  };
}

function selectKeywordChaosType(description: string, allowedTypes: ChaosType[]): ChaosType {
  const desc = description.toLowerCase();
  const fallbackType = allowedTypes[0] || 'enable_errors';
  const candidates: Array<{ type: ChaosType; matches: boolean }> = [
    { type: 'slow_responses', matches: desc.includes('slow') || desc.includes('latency') || desc.includes('response time') },
    { type: 'dependency_timeout_storm', matches: desc.includes('timeout') || desc.includes('retry storm') || desc.includes('dependency') },
    { type: 'latency_brownout', matches: desc.includes('brownout') || desc.includes('degrade') || desc.includes('p99') },
    { type: 'disable_circuit_breaker', matches: desc.includes('circuit') || desc.includes('cascade') },
    { type: 'disable_cache', matches: desc.includes('cache') },
    { type: 'increase_error_rate', matches: desc.includes('rate') || desc.includes('increase') },
    { type: 'enable_errors', matches: desc.includes('error') || desc.includes('fail') },
  ];

  const matched = candidates.find((candidate) => candidate.matches && (allowedTypes.length === 0 || allowedTypes.includes(candidate.type)));
  return matched?.type || fallbackType;
}

function buildObjectiveAwarePrompt(request: SmartChaosRequest, allowedTypes: ChaosType[]): string {
  const contract = request.objectiveContract;
  const businessObjectives = (contract?.businessObjectives || [])
    .map((objective) => `- ${objective.objectiveId || objective.kpi || 'objective'}: ${objective.kpi || 'unknown_kpi'} (${objective.targetDirection || 'maintain'})`)
    .join('\n');
  const failureModes = uniqueStrings(contract?.failureModes || []).join(', ') || 'none specified';
  const criticalSteps = uniqueStrings(contract?.criticalSteps || []).join(', ') || 'none specified';
  const requiredSignals = uniqueStrings(contract?.observabilityRequirements?.requiredSignals || []).join(', ') || 'none specified';
  const journeyName = contract?.journey?.name || contract?.journey?.type || 'Customer Journey';
  const businessGoal = contract?.journey?.businessGoal || 'Protect the most important business outcome under controlled degradation.';
  const riskTier = contract?.riskPolicy?.tier || 'tier1';
  const riskTraffic = contract?.riskPolicy?.maxTrafficPercent ?? 20;
  const defaultTarget = deriveTargetFromObjectiveContract(
    contract,
    request.steps,
    request.goal,
    request.businessPattern?.key || '',
  );
  const directive = request.preferredDirective || deriveDirectiveFromSteps(request.steps);
  const preferredType = asChaosType(request.preferredType || null);
  const preferredTarget = String(request.preferredTarget || '').trim();
  const allowedScenarioList = allowedTypes.length > 0 ? allowedTypes.join(', ') : 'enable_errors, increase_error_rate, slow_responses, disable_circuit_breaker, disable_cache, dependency_timeout_storm, latency_brownout, target_company, custom_flag';
  const journeyArchitecture = summarizeJourneyArchitecture(request.steps);
  const businessIssue = String(request.goal || contract?.journey?.businessGoal || '').trim() || 'simulate the business issue described by the objective contract';

  return [
    'Nemesis Chaos Agent. Pick an objective-driven chaos plan.',
    `Journey: ${journeyName}`,
    `Business issue to simulate: ${businessIssue}`,
    `Business goal: ${businessGoal}`,
    `Critical steps: ${criticalSteps}`,
    `Journey architecture:\n${journeyArchitecture}`,
    `Failure modes: ${failureModes}`,
    `Required signals: ${requiredSignals}`,
    `Risk policy: ${riskTier}, maxTrafficPercent=${riskTraffic}`,
    `Allowed chaos types: ${allowedScenarioList}`,
    `Default target if none is specified: ${defaultTarget}`,
    directive ? `Step-level chaos directive detected: ${JSON.stringify(directive)}` : '',
    preferredType ? `Operator-selected preferred chaos type: ${preferredType}` : '',
    preferredTarget ? `Operator-selected preferred target: ${preferredTarget}` : '',
    'Prefer the smallest technical fault that recreates the business issue. If a step carries a chaosDirective, use it to choose the specific service and fault shape for that step.',
    preferredType
      ? 'If a preferred chaos type is provided, use it unless it violates the allowed chaos types.'
      : '',
    businessObjectives ? `Business objectives:\n${businessObjectives}` : '',
    'Respond JSON: {"type":"<recipe_type>","target":"<service_or_scope>","intensity":5,"durationMs":180000,"reasoning":"one sentence","details":{}}',
  ].filter(Boolean).join('\n');
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveExternalVerificationSignals(context?: Record<string, unknown>): {
  errorRate: number | null;
  responseTimeMs: number | null;
  deploymentEvents: number;
  source: string;
  provided: boolean;
} {
  const ctx = (context || {}) as Record<string, unknown>;
  const rawSignals = (ctx.appEngineVerificationSignals || ctx.verificationSignals || {}) as Record<string, unknown>;

  const errorRate = toNullableNumber(rawSignals.errorRate);
  const responseTimeMs = toNullableNumber(rawSignals.responseTimeMs ?? rawSignals.responseTime);
  const deploymentEvents = Math.max(0, Number(rawSignals.deploymentEvents || 0) || 0);
  const source = String(rawSignals.source || 'appengine-unavailable').trim() || 'appengine-unavailable';
  const provided = errorRate !== null || responseTimeMs !== null || deploymentEvents > 0;

  return {
    errorRate,
    responseTimeMs,
    deploymentEvents,
    source,
    provided,
  };
}

function buildObjectiveThresholds(contract?: ObjectiveContractInput): {
  injectScoreThreshold: number;
  rollbackScoreThreshold: number;
  expectedErrorRate: number;
  recoveredErrorRate: number;
  expectedLatencyMs: number;
  recoveredLatencyMs: number;
} {
  const criticality = contract?.journey?.criticality || 'medium';
  const tier = contract?.riskPolicy?.tier || 'tier1';

  if (criticality === 'high' || tier === 'tier2') {
    return {
      injectScoreThreshold: 0.65,
      rollbackScoreThreshold: 0.7,
      expectedErrorRate: 0.025,
      recoveredErrorRate: 0.015,
      expectedLatencyMs: 700,
      recoveredLatencyMs: 550,
    };
  }

  return {
    injectScoreThreshold: 0.6,
    rollbackScoreThreshold: 0.65,
    expectedErrorRate: 0.03,
    recoveredErrorRate: 0.02,
    expectedLatencyMs: 800,
    recoveredLatencyMs: 700,
  };
}

function evaluateBusinessObjectiveSignals(params: {
  objectives: NonNullable<ObjectiveContractInput['businessObjectives']>;
  phase: 'post_inject' | 'post_rollback';
  errorRate: number | null;
  responseTime: number | null;
}): { score: number; objectiveEvidence: Array<Record<string, unknown>> } {
  const objectiveEvidence: Array<Record<string, unknown>> = [];
  if (!params.objectives.length) {
    return { score: 0, objectiveEvidence };
  }

  let matchedObjectives = 0;
  for (const objective of params.objectives) {
    const kpi = String(objective.kpi || '').toLowerCase();
    let matched = false;

    if (/latency|response_time|decision_time|time_to_complete|p95|p99/.test(kpi)) {
      matched = params.phase === 'post_inject'
        ? (params.responseTime ?? 0) >= 700
        : (params.responseTime ?? Number.MAX_SAFE_INTEGER) <= 700;
    } else if (/error|abandon|dropoff|defect|exception|breach/.test(kpi)) {
      matched = params.phase === 'post_inject'
        ? (params.errorRate ?? 0) >= 0.02
        : (params.errorRate ?? Number.MAX_SAFE_INTEGER) <= 0.02;
    } else if (/conversion|revenue|completion|success|throughput|approval|payment/.test(kpi)) {
      matched = params.phase === 'post_inject'
        ? ((params.errorRate ?? 0) >= 0.015 || (params.responseTime ?? 0) >= 650)
        : ((params.errorRate ?? Number.MAX_SAFE_INTEGER) <= 0.02 && (params.responseTime ?? Number.MAX_SAFE_INTEGER) <= 700);
    }

    objectiveEvidence.push({
      objectiveId: objective.objectiveId,
      kpi: objective.kpi,
      targetDirection: objective.targetDirection,
      matched,
      phase: params.phase,
    });
    if (matched) {
      matchedObjectives += 1;
    }
  }

  return {
    score: matchedObjectives / params.objectives.length,
    objectiveEvidence,
  };
}

async function verifyChaosSignals(params: {
  chaosId: string;
  phase: 'post_inject' | 'post_rollback';
  target: string;
  type: ChaosType;
  context?: Record<string, unknown>;
}): Promise<VerificationResult> {
  const objectiveContext = (params.context?.objectiveContext || {}) as Record<string, unknown>;
  const externalSignals = resolveExternalVerificationSignals(params.context);
  const errorRate = externalSignals.errorRate;
  const responseTime = externalSignals.responseTimeMs;
  const deploymentEvents = externalSignals.deploymentEvents;
  const isFaultActive = activeFaults.has(params.chaosId);
  const controlPlaneSatisfied = params.phase === 'post_inject' ? isFaultActive : !isFaultActive;
  const objectiveContract: ObjectiveContractInput | undefined = objectiveContext
    ? {
        customer: {
          name: String(objectiveContext.customerName || ''),
        },
        journey: {
          name: String(objectiveContext.journeyName || ''),
          type: String(objectiveContext.journeyType || ''),
          businessGoal: String(objectiveContext.businessGoal || ''),
          criticality: (String(objectiveContext.criticality || '') === 'high' ? 'high' : 'medium'),
        },
        businessObjectives: Array.isArray(objectiveContext.businessObjectives)
          ? objectiveContext.businessObjectives as ObjectiveContractInput['businessObjectives']
          : [],
        criticalSteps: Array.isArray(objectiveContext.criticalSteps) ? objectiveContext.criticalSteps.map(String) : [],
        failureModes: Array.isArray(objectiveContext.failureModes) ? objectiveContext.failureModes.map(String) : [],
        observabilityRequirements: {
          requiredSignals: Array.isArray(objectiveContext.requiredSignals) ? objectiveContext.requiredSignals.map(String) : [],
        },
      }
    : undefined;
  const thresholds = buildObjectiveThresholds(objectiveContract);
  const objectiveSignalResult = evaluateBusinessObjectiveSignals({
    objectives: objectiveContract?.businessObjectives || [],
    phase: params.phase,
    errorRate,
    responseTime,
  });

  let score = 0;
  if (controlPlaneSatisfied) {
    score += 0.55;
  }

  if (params.phase === 'post_inject') {
    if ((errorRate ?? 0) >= thresholds.expectedErrorRate) score += 0.45;
    if ((responseTime ?? 0) >= thresholds.expectedLatencyMs) score += 0.3;
    if (deploymentEvents > 0) score += 0.1;
    score += objectiveSignalResult.score * 0.15;
  } else {
    if (errorRate !== null && errorRate <= thresholds.recoveredErrorRate) score += 0.45;
    if (responseTime !== null && responseTime <= thresholds.recoveredLatencyMs) score += 0.3;
    if (deploymentEvents > 0) score += 0.1;
    score += objectiveSignalResult.score * 0.15;
  }

  const threshold = externalSignals.provided
    ? (params.phase === 'post_inject' ? thresholds.injectScoreThreshold : thresholds.rollbackScoreThreshold)
    : 0.55;
  const success = score >= threshold;
  const summary = params.phase === 'post_inject'
    ? success
      ? (externalSignals.provided
          ? 'Expected degradation signals observed and aligned with the journey objective contract.'
          : 'Fault is active and control-plane verification passed; waiting for AppEngine KPI signals for richer evidence.')
      : 'Degradation signals were weak or incomplete against the expected journey KPI impact; review blast radius and AppEngine signal collection.'
    : success
      ? (externalSignals.provided
          ? 'Recovery signals observed after rollback and aligned with the journey objective contract.'
          : 'Fault rollback is confirmed and control-plane verification passed; waiting for AppEngine KPI signals for richer evidence.')
      : 'Recovery signals are incomplete against the expected journey KPI recovery; continue monitoring and verify AppEngine signal collection.';

  return {
    score,
    success,
    summary,
    evidence: {
      objectiveVerification: {
        businessGoal: objectiveContract?.journey?.businessGoal || null,
        thresholds,
        thresholdApplied: threshold,
        matchedObjectiveScore: objectiveSignalResult.score,
        objectiveEvidence: objectiveSignalResult.objectiveEvidence,
      },
      verificationMode: 'control-plane-with-appengine-signals',
      signalSource: externalSignals.source,
      controlPlaneSatisfied,
      problemSignal: 'disabled',
      errorRate,
      responseTime,
      deploymentEvents,
      chaosType: params.type,
      target: params.target,
      ...(params.context || {}),
    },
  };
}

function scheduleVerification(params: {
  chaosId: string;
  phase: 'post_inject' | 'post_rollback';
  target: string;
  type: ChaosType;
  delayMs: number;
  context?: Record<string, unknown>;
  semanticDirective?: {
    faultType?: string;
    targetField?: string;
    impact?: string;
    stepName?: string;
  };
}): void {
  setTimeout(async () => {
    try {
      const result = await verifyChaosSignals({
        chaosId: params.chaosId,
        phase: params.phase,
        target: params.target,
        type: params.type,
        context: params.context,
      });

      const activeFault = activeFaults.get(params.chaosId);
      if (activeFault) {
        const currentVerification = (activeFault.revertInfo?.verification || {}) as Record<string, unknown>;
        activeFault.revertInfo = {
          ...activeFault.revertInfo,
          verification: {
            ...currentVerification,
            [params.phase]: {
              score: result.score,
              success: result.success,
              summary: result.summary,
              observedAt: new Date().toISOString(),
              evidence: result.evidence,
            },
          },
        };
        activeFaults.set(params.chaosId, activeFault);
      }

      await recordChaosVerification({
        chaosId: params.chaosId,
        phase: params.phase,
        target: params.target,
        scenario: String(params.context?.scenarioId || params.type),
        score: result.score,
        success: result.success,
        summary: result.summary,
        evidence: result.evidence,
      });

      if (params.phase === 'post_inject' && result.success && params.semanticDirective) {
        const objectiveContext = (params.context?.objectiveContext || {}) as Record<string, unknown>;
        await recordSemanticChaosPattern({
          chaosId: params.chaosId,
          businessObjective: String(objectiveContext.businessGoal || objectiveContext.journeyName || objectiveContext.journeyType || '').trim() || undefined,
          journeyName: String(objectiveContext.journeyName || '').trim() || undefined,
          journeyType: String(objectiveContext.journeyType || '').trim() || undefined,
          stepName: params.semanticDirective.stepName,
          target: params.target,
          type: params.type,
          faultType: params.semanticDirective.faultType,
          targetField: params.semanticDirective.targetField,
          impact: params.semanticDirective.impact,
          score: result.score,
          success: result.success,
          summary: result.summary,
          evidence: result.evidence,
        });
      }

      const lifecyclePhase = params.phase === 'post_inject' ? 'inject_completed' : 'rollback_completed';
      await sendChaosLifecycleEvent(`${params.phase}-${params.chaosId}`, result.success ? lifecyclePhase : 'failed', params.target, {
        'chaos.verification.phase': params.phase,
        'chaos.verification.score': result.score,
        'chaos.verification.success': result.success,
        'chaos.verification.summary': result.summary,
        'chaos.type': params.type,
      });
    } catch (err) {
      log.warn('Chaos verification hook failed', {
        chaosId: params.chaosId,
        phase: params.phase,
        error: String(err),
      });
    }
  }, params.delayMs);
}

export async function generateSmartChaosPlan(input: string | SmartChaosRequest): Promise<SmartChaosPlan> {
  const request = normalizeSmartChaosRequest(input);
  const goal = String(request.goal || '').trim();
  const contract = request.objectiveContract;
  const allowedTypes = getAllowedChaosTypes(contract);
  const directive = request.preferredDirective || deriveDirectiveFromSteps(request.steps);
  const preferredType = asChaosType(request.preferredType || null);
  const preferredTarget = String(request.preferredTarget || '').trim();
  const fallbackGoal = [
    preferredType ? `Run ${preferredType}` : 'Run a moderate chaos experiment',
    preferredTarget ? `on ${preferredTarget}` : '',
    contract?.journey?.name || contract?.journey?.type
      ? `for ${contract?.journey?.name || contract?.journey?.type}`
      : '',
    'and verify controlled impact with recovery.',
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const effectiveGoal = goal || fallbackGoal;
  const spanDescription = effectiveGoal || contract?.journey?.businessGoal || contract?.journey?.name || 'objective-driven chaos plan';

  return withAgentSpan('nemesis', 'generateSmartChaosPlan', { 'chaos.description': spanDescription }, async () => {
    const ollamaUp = await isOllamaAvailable();
    if (!ollamaUp) {
      const desc = `${effectiveGoal} ${contract?.journey?.businessGoal || ''} ${uniqueStrings(contract?.failureModes || []).join(' ')}`.trim().toLowerCase();
        const fallbackType = preferredType || selectKeywordChaosType(desc, allowedTypes);
      const constrained = constrainChaosPlan({
        plan: {
          type: fallbackType,
            target: preferredTarget || deriveTargetFromObjectiveContract(contract, request.steps, effectiveGoal, request.businessPattern?.key || ''),
          intensity: 5,
          durationMs: 5 * 60_000,
          details: {},
        },
        request: { ...request, preferredDirective: directive || undefined },
      });

      return {
        planId: `plan-${Date.now()}-${Math.round(Math.random() * 10000)}`,
        ...constrained,
        reasoning: 'Keyword-based fallback selected the safest allowed chaos recipe from the current business objective contract.',
      };
    }

    const result = await chatJSON<{
      type: ChaosType;
      target: string;
      intensity: number;
      durationMs: number;
      reasoning: string;
      details?: Record<string, unknown>;
    }>([
      {
        role: 'system',
        content: buildObjectiveAwarePrompt({ ...request, preferredDirective: directive || undefined }, allowedTypes),
      },
      { role: 'user', content: effectiveGoal || `Design a smart chaos experiment for ${contract?.journey?.name || contract?.customer?.name || 'the current journey'} based on the provided business objective contract.` },
    ]);

    const constrainedPlan = constrainChaosPlan({
      plan: result,
      request: { ...request, preferredDirective: directive || undefined },
    });

    return {
      planId: `plan-${Date.now()}-${Math.round(Math.random() * 10000)}`,
      ...constrainedPlan,
      reasoning: result.reasoning,
    };
  });
}

function buildExperimentContext(params: {
  type: ChaosType;
  target: string;
  durationMs: number;
  intensity: number;
  details?: Record<string, unknown>;
}): ChaosExperimentContext {
  return {
    experimentId: String(params.details?.experimentId || `exp-${uuidv4()}`),
    runId: String(params.details?.runId || `run-${uuidv4()}`),
    scenarioId: String(params.details?.scenarioId || `scenario-${params.type}`),
    hypothesis: String(
      params.details?.hypothesis ||
      `Inject ${params.type} on ${params.target} for ${params.durationMs}ms at intensity ${params.intensity}`
    ),
    expectedImpact: String(params.details?.expectedImpact || 'Elevated errors/latency with detectable Dynatrace signals'),
    blastRadius: String(params.details?.blastRadius || params.target || 'single-target'),
  };
}

function resolveVerificationDelayMs(phase: 'post_inject' | 'post_rollback', objectiveContext?: Record<string, unknown>): number {
  const defaultDelayMs = phase === 'post_inject' ? 20_000 : 15_000;
  const windows = objectiveContext?.verificationWindowsSec as VerificationWindowConfig | undefined;
  const seconds = phase === 'post_inject' ? windows?.postInject : windows?.postRollback;
  const delayMs = Number(seconds);
  return Number.isFinite(delayMs) && delayMs > 0 ? Math.max(1000, Math.round(delayMs * 1000)) : defaultDelayMs;
}

// ─── Core API ─────────────────────────────────────────────────

/**
 * Inject a chaos fault by manipulating feature flags.
 * If no type is specified and useLlm is true, the LLM picks the best recipe.
 */
export async function injectChaos(params: {
  type?: ChaosType;
  target: string;
  durationMs?: number;
  intensity?: number;
  details?: Record<string, unknown>;
  useLlm?: boolean;
}): Promise<ChaosResult> {
  // Safety check
  if (config.chaos.safetyLockEnabled && activeFaults.size >= config.chaos.maxConcurrentFaults) {
    throw new Error(
      `Safety lock: max ${config.chaos.maxConcurrentFaults} concurrent faults. Revert some first.`
    );
  }

  let chosenType: ChaosType = params.type ?? 'enable_errors';

  // If no type specified, ask LLM to pick
  if (!params.type && params.useLlm !== false) {
    try {
      chosenType = await llmPickRecipe(params.target);
    } catch (err) {
      log.warn('LLM recipe selection failed, defaulting to enable_errors', { error: String(err) });
    }
  }

  const recipe = chaosRecipes[chosenType];
  if (!recipe) throw new Error(`Unknown chaos type: ${chosenType}`);

  const chaosParams: ChaosParams = {
    target: params.target,
    durationMs: params.durationMs ?? config.chaos.defaultDurationMs,
    intensity: params.intensity ?? 5,
    details: params.details,
  };

  const context = buildExperimentContext({
    type: chosenType,
    target: params.target,
    durationMs: chaosParams.durationMs ?? config.chaos.defaultDurationMs,
    intensity: chaosParams.intensity ?? 5,
    details: params.details,
  });

  chaosParams.details = {
    ...chaosParams.details,
    ...context,
  };

  await sendChaosLifecycleEvent(`planned-${context.runId}`, 'planned', params.target, {
    'chaos.type': chosenType,
    'chaos.recipe': recipe.name,
    'chaos.duration.ms': chaosParams.durationMs,
    'chaos.intensity': chaosParams.intensity,
    'chaos.experiment.id': context.experimentId,
    'chaos.run.id': context.runId,
    'chaos.scenario.id': context.scenarioId,
    'chaos.hypothesis': context.hypothesis,
    'chaos.expected_impact': context.expectedImpact,
    'chaos.blast_radius': context.blastRadius,
  });

  await sendChaosLifecycleEvent(`inject-${context.runId}`, 'inject_started', params.target, {
    'chaos.type': chosenType,
    'chaos.experiment.id': context.experimentId,
    'chaos.run.id': context.runId,
    'chaos.scenario.id': context.scenarioId,
  });

  log.info(`👹 Injecting chaos: ${recipe.name}`, {
    type: chosenType, target: params.target,
    intensity: chaosParams.intensity, durationMs: chaosParams.durationMs,
  });

  let result: ChaosResult;
  try {
    result = await recipe.inject(chaosParams);
  } catch (err) {
    await sendChaosLifecycleEvent(`inject-failed-${context.runId}`, 'failed', params.target, {
      'chaos.type': chosenType,
      'chaos.experiment.id': context.experimentId,
      'chaos.run.id': context.runId,
      'chaos.scenario.id': context.scenarioId,
      'chaos.error': String(err),
    });
    throw err;
  }

  result.revertInfo = {
    ...result.revertInfo,
    context: {
      ...context,
      objectiveContext: params.details?.objectiveContext ? { ...(params.details.objectiveContext as Record<string, unknown>) } : undefined,
      semanticDirective: (params.details?.semanticDirective || params.details?.serviceDirective)
        ? { ...((params.details.semanticDirective || params.details.serviceDirective) as Record<string, unknown>) }
        : undefined,
    },
  };
  activeFaults.set(result.chaosId, result);

  if (params.details?.planApproved) {
    await recordChaosPlanApproved({
      planId: String(params.details.planId || `plan-${result.chaosId}`),
      type: chosenType,
      target: result.target,
      intensity: Number(chaosParams.intensity ?? 5),
      durationMs: Number(chaosParams.durationMs ?? config.chaos.defaultDurationMs),
      reasoning: String(params.details.reasoning || ''),
      objectiveContext: (params.details.objectiveContext || {}) as Record<string, unknown>,
      approvedAt: String(params.details.approvedAt || new Date().toISOString()),
      relatedChaosId: result.chaosId,
    });
  }

  // Log to Librarian
  await recordChaosEvent({
    chaosId: result.chaosId, type: chosenType, target: result.target,
    injectedAt: result.injectedAt,
    details: {
      intensity: chaosParams.intensity,
      durationMs: chaosParams.durationMs,
      recipe: recipe.name,
      experimentId: context.experimentId,
      runId: context.runId,
      scenarioId: context.scenarioId,
      hypothesis: context.hypothesis,
      expectedImpact: context.expectedImpact,
      blastRadius: context.blastRadius,
    },
  });

  // Send Dynatrace event (stays OPEN for problem correlation)
  await sendChaosEvent(
    result.chaosId,
    chosenType,
    result.target,
    {
      'chaos.intensity': chaosParams.intensity,
      'chaos.duration.ms': chaosParams.durationMs,
      'chaos.recipe': recipe.name,
      'chaos.autonomous': params.details?.autonomous || false,
      'chaos.experiment.id': context.experimentId,
      'chaos.run.id': context.runId,
      'chaos.scenario.id': context.scenarioId,
      'chaos.hypothesis': context.hypothesis,
      'chaos.expected_impact': context.expectedImpact,
      'chaos.blast_radius': context.blastRadius,
      ...(params.details?.reasoning ? { 'chaos.reasoning': params.details.reasoning } : {}),
    }
  );

  await sendChaosLifecycleEvent(result.chaosId, 'inject_completed', result.target, {
    'chaos.type': chosenType,
    'chaos.experiment.id': context.experimentId,
    'chaos.run.id': context.runId,
    'chaos.scenario.id': context.scenarioId,
  });

  scheduleVerification({
    chaosId: result.chaosId,
    phase: 'post_inject',
    target: result.target,
    type: chosenType,
    delayMs: resolveVerificationDelayMs('post_inject', params.details?.objectiveContext as Record<string, unknown> | undefined),
    context: {
      experimentId: context.experimentId,
      runId: context.runId,
      scenarioId: context.scenarioId,
      ...(params.details?.objectiveContext ? { objectiveContext: params.details.objectiveContext } : {}),
    },
    semanticDirective: (params.details?.semanticDirective || params.details?.serviceDirective) as {
      faultType?: string;
      targetField?: string;
      impact?: string;
      stepName?: string;
    } | undefined,
  });

  // Schedule auto-revert
  if (chaosParams.durationMs && chaosParams.durationMs > 0) {
    const timer = setTimeout(async () => {
      log.info(`⏰ Auto-reverting chaos: ${result.chaosId}`);
      await revertChaos(result.chaosId);
    }, chaosParams.durationMs);
    revertTimers.set(result.chaosId, timer);

    await sendChaosLifecycleEvent(result.chaosId, 'auto_revert_scheduled', result.target, {
      'chaos.type': chosenType,
      'chaos.duration.ms': chaosParams.durationMs,
      'chaos.experiment.id': context.experimentId,
      'chaos.run.id': context.runId,
      'chaos.scenario.id': context.scenarioId,
    });
  }

  return result;
}

/** Revert a specific chaos fault (restore feature flags). */
export async function revertChaos(chaosId: string): Promise<boolean> {
  const fault = activeFaults.get(chaosId);
  if (!fault) {
    log.warn(`No active fault found: ${chaosId}`);
    return false;
  }

  const recipe = chaosRecipes[fault.type];
  const context = (fault.revertInfo?.context || {}) as Record<string, unknown>;

  await sendChaosLifecycleEvent(chaosId, 'rollback_started', fault.target, {
    'chaos.type': fault.type,
    ...(context.experimentId ? { 'chaos.experiment.id': String(context.experimentId) } : {}),
    ...(context.runId ? { 'chaos.run.id': String(context.runId) } : {}),
    ...(context.scenarioId ? { 'chaos.scenario.id': String(context.scenarioId) } : {}),
  });

  await recipe.revert(fault);

  fault.status = 'reverted';
  activeFaults.delete(chaosId);

  const timer = revertTimers.get(chaosId);
  if (timer) { clearTimeout(timer); revertTimers.delete(chaosId); }

  await recordChaosRevert(chaosId);

  // Send Dynatrace revert event (closes the chaos)
  await sendChaosRevertEvent(chaosId, fault.type, fault.target);

  await sendChaosLifecycleEvent(chaosId, 'rollback_completed', fault.target, {
    'chaos.type': fault.type,
    ...(context.experimentId ? { 'chaos.experiment.id': String(context.experimentId) } : {}),
    ...(context.runId ? { 'chaos.run.id': String(context.runId) } : {}),
    ...(context.scenarioId ? { 'chaos.scenario.id': String(context.scenarioId) } : {}),
  });

  const objectiveContext = (context.objectiveContext || {}) as Record<string, unknown>;

  scheduleVerification({
    chaosId,
    phase: 'post_rollback',
    target: fault.target,
    type: fault.type,
    delayMs: resolveVerificationDelayMs('post_rollback', objectiveContext),
    context: {
      ...(context.experimentId ? { experimentId: String(context.experimentId) } : {}),
      ...(context.runId ? { runId: String(context.runId) } : {}),
      ...(context.scenarioId ? { scenarioId: String(context.scenarioId) } : {}),
      ...(context.objectiveContext ? { objectiveContext } : {}),
    },
  });

  log.info(`✅ Chaos reverted: ${chaosId}`);
  return true;
}

function normalizeChaosTarget(value: unknown): string {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function findActiveFaultsForService(targetService: string, faults: ChaosResult[] = getActiveFaults()): ChaosResult[] {
  const target = normalizeChaosTarget(targetService);
  if (!target) return [];
  return faults.filter((fault) => {
    const configuredTarget = fault.revertInfo.targetService;
    return normalizeChaosTarget(typeof configuredTarget === 'string' ? configuredTarget : fault.target) === target;
  });
}

/** Revert ALL active chaos faults (panic button). Also clears all persisted service overrides. */
export async function revertAll(): Promise<{ reverted: number; failed: number }> {
  let reverted = 0, failed = 0;
  const ids = [...activeFaults.keys()];
  log.info(`🛑 Reverting ALL ${ids.length} active faults`);

  for (const id of ids) {
    try { await revertChaos(id); reverted++; }
    catch (err) { log.error(`Failed to revert ${id}`, { error: String(err) }); failed++; }
  }

  // Also clear ALL persisted service overrides (catches stale overrides that survive server restarts)
  try {
    const APP_BASE = getBackendBaseUrl();
    const res = await fetch(`${APP_BASE}/api/feature_flag/services`, { method: 'DELETE' });
    const result = await res.json() as { cleared?: number };
    if (!res.ok) {
      failed++;
      log.warn('Failed to clear persisted service overrides', { status: res.status, result });
    } else if (result.cleared) {
      log.info(`🧹 Cleared ${result.cleared} persisted service overrides`);
    }
  } catch (err) {
    failed++;
    log.warn('Failed to clear persisted service overrides', { error: String(err) });
  }

  // Force a safe baseline so any lingering runtime chaos flags are disabled.
  try {
    const APP_BASE = getBackendBaseUrl();
    const resetRes = await fetch(`${APP_BASE}/api/feature_flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flags: { errors_per_transaction: 0 },
        triggeredBy: 'nemesis-agent',
      }),
    });
    if (!resetRes.ok) {
      failed++;
      log.warn('Failed to reset global errors_per_transaction to 0', { status: resetRes.status });
    }

    const remediationRes = await fetch(`${APP_BASE}/api/remediation/feature-flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flag: 'errorInjectionEnabled',
        value: false,
        reason: 'Nemesis revert-all safety reset',
        triggeredBy: 'nemesis-agent',
      }),
    });
    if (!remediationRes.ok) {
      failed++;
      log.warn('Failed to reset remediation errorInjectionEnabled=false', { status: remediationRes.status });
    }
  } catch (err) {
    failed++;
    log.warn('Failed to apply revert-all safety baseline', { error: String(err) });
  }

  return { reverted, failed };
}

/** Get status of all active faults. */
export function getActiveFaults(): ChaosResult[] {
  return [...activeFaults.values()];
}

/** Get available chaos recipes. */
export function getAvailableRecipes() {
  return getRecipeList();
}

// ─── LLM-Driven Recipe Selection ─────────────────────────────

async function llmPickRecipe(target: string): Promise<ChaosType> {
  return withAgentSpan('nemesis', 'llmPickRecipe', { 'chaos.target': target }, async () => {
  const recipes = getRecipeList();
  const recipeList = recipes.map(r => `- ${r.type}: ${r.description}`).join('\n');

  const history = await searchSimilar(`chaos on ${target}`, 3);
  const historyContext = history.results.length > 0
    ? `\nPast chaos on similar targets:\n${history.results.map(r => `- ${r.text}`).join('\n')}`
    : '';

  const result = await chatJSON<{ type: ChaosType; reasoning: string }>([
    {
      role: 'system',
      content: `Nemesis Chaos Agent. Pick a chaos recipe for the target.\nRecipes:\n${recipeList}${historyContext}\nRespond JSON: {"type":"<recipe_type>","reasoning":"<one sentence>"}`,
    },
    { role: 'user', content: `Target: ${target}` },
  ]);

  log.info(`LLM picked: ${result.type}`, { reasoning: result.reasoning });
  return result.type;
  });
}

/**
 * LLM-driven chaos: describe what you want to break and the agent figures it out.
 * E.g., "cause high errors for Acme Corp" → target_company recipe
 */
export async function smartChaos(input: string | SmartChaosRequest): Promise<ChaosResult> {
  const plan = await generateSmartChaosPlan(input);
  log.info('Smart chaos plan', { ...plan });

  return injectChaos({
    type: plan.type,
    target: plan.target,
    intensity: plan.intensity,
    durationMs: plan.durationMs,
    details: {
      ...plan.details,
      reasoning: plan.reasoning,
    },
    useLlm: false,
  });
}

export default {
  injectChaos, revertChaos, revertAll,
  getActiveFaults, getAvailableRecipes, smartChaos,
};
