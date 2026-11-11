import type { ChaosType } from '../tools/chaos/chaosRecipes.js';

export interface SmartChaosDirectiveInput {
  faultType?: string;
  targetService?: string;
  targetField?: string;
  impact?: string;
  businessImpact?: string;
  stepName?: string;
}

export interface SmartChaosStepInput {
  stepName?: string;
  serviceName?: string;
  name?: string;
  service?: string;
  chaosDirective?: SmartChaosDirectiveInput;
}

export interface SmartChaosObjectiveContractInput {
  contractVersion?: number;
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
  businessScenario?: {
    vertical?: string;
    horizontal?: string;
    businessGoal?: string;
  };
  businessObjectives?: Array<{
    objectiveId?: string;
    kpi?: string;
    targetDirection?: 'up' | 'down' | 'maintain';
    priority?: number;
  }>;
  criticalSteps?: string[];
  failureModes?: string[];
  businessFaults?: Array<{
    faultType?: string;
    impactedField?: string;
    field?: string;
    businessImpact?: string;
    impact?: string;
    stepName?: string;
    step?: string;
  }>;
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

export interface SmartChaosRequestInput {
  goal?: string;
  objectiveContract?: SmartChaosObjectiveContractInput;
  steps?: SmartChaosStepInput[];
  preferredType?: ChaosType;
  preferredTarget?: string;
  preferredDirective?: SmartChaosDirectiveInput;
  businessPattern?: {
    key?: string;
    label?: string;
    scenario?: string;
  };
}

export interface SmartChaosPreflightResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface PreparedSmartChaosRequest {
  request: SmartChaosRequestInput;
  preflight: SmartChaosPreflightResult;
}

const DEFAULT_ALLOWED_SCENARIOS: ChaosType[] = [
  'enable_errors',
  'increase_error_rate',
  'slow_responses',
  'disable_cache',
  'dependency_timeout_storm',
];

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

const CHAOS_TYPE_ALIASES: Record<string, ChaosType> = {
  dependency_timeout: 'dependency_timeout_storm',
  approval_delay: 'slow_responses',
  stale_data: 'disable_cache',
  stale_price: 'disable_cache',
  duplicate_event: 'increase_error_rate',
  auth_expiry: 'increase_error_rate',
  business_data_corruption: 'enable_errors',
  semantic_validation_failure: 'enable_errors',
  zero_order_total: 'enable_errors',
  invalid_discount: 'enable_errors',
  inventory_mismatch: 'enable_errors',
  approval_mismatch: 'enable_errors',
};

function uniqueStrings(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

function normalizeAllowedScenario(value: string | undefined | null): ChaosType | null {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return null;
  if (KNOWN_CHAOS_TYPES.has(normalized as ChaosType)) {
    return normalized as ChaosType;
  }
  return CHAOS_TYPE_ALIASES[normalized] || null;
}

function buildDirectiveFromBusinessFault(fault: NonNullable<SmartChaosObjectiveContractInput['businessFaults']>[number], steps: SmartChaosStepInput[]): SmartChaosDirectiveInput | null {
  const faultType = String(fault.faultType || '').trim();
  const stepName = String(fault.stepName || fault.step || '').trim();
  const targetField = String(fault.impactedField || fault.field || '').trim();
  const businessImpact = String(fault.businessImpact || fault.impact || '').trim();

  if (!faultType && !stepName && !targetField && !businessImpact) {
    return null;
  }

  const matchingStep = stepName
    ? steps.find((step) => String(step.stepName || step.name || '').trim().toLowerCase() === stepName.toLowerCase())
    : steps[0];

  return {
    faultType: faultType || 'semantic_fault',
    targetService: String(matchingStep?.serviceName || matchingStep?.service || matchingStep?.stepName || matchingStep?.name || '').trim() || undefined,
    targetField: targetField || undefined,
    impact: businessImpact || undefined,
    businessImpact: businessImpact || undefined,
    stepName: stepName || String(matchingStep?.stepName || matchingStep?.name || '').trim() || undefined,
  };
}

function mergeBusinessFaultDirectives(
  steps: SmartChaosStepInput[],
  businessFaults: NonNullable<SmartChaosObjectiveContractInput['businessFaults']>,
): { steps: SmartChaosStepInput[]; preferredDirective?: SmartChaosDirectiveInput; warnings: string[] } {
  const warnings: string[] = [];
  const nextSteps = steps.map((step) => ({ ...step, ...(step.chaosDirective ? { chaosDirective: { ...step.chaosDirective } } : {}) }));
  let preferredDirective: SmartChaosDirectiveInput | undefined;

  for (const fault of businessFaults) {
    const directive = buildDirectiveFromBusinessFault(fault, nextSteps);
    if (!directive) continue;

    if (!preferredDirective) {
      preferredDirective = directive;
    }

    const stepName = String(directive.stepName || '').trim().toLowerCase();
    if (!stepName) {
      warnings.push(`Business fault ${directive.faultType || 'semantic_fault'} is missing a matching step reference.`);
      continue;
    }

    const matchingStep = nextSteps.find((step) => String(step.stepName || step.name || '').trim().toLowerCase() === stepName);
    if (!matchingStep) {
      warnings.push(`Business fault ${directive.faultType || 'semantic_fault'} references unknown step ${directive.stepName}.`);
      continue;
    }

    matchingStep.chaosDirective = {
      ...(matchingStep.chaosDirective || {}),
      faultType: matchingStep.chaosDirective?.faultType || directive.faultType,
      targetService: matchingStep.chaosDirective?.targetService || directive.targetService,
      targetField: matchingStep.chaosDirective?.targetField || directive.targetField,
      impact: matchingStep.chaosDirective?.impact || directive.impact,
      businessImpact: matchingStep.chaosDirective?.businessImpact || directive.businessImpact,
      stepName: matchingStep.chaosDirective?.stepName || directive.stepName,
    };
  }

  return { steps: nextSteps, preferredDirective, warnings };
}

function normalizeObjectiveContract(
  contract: SmartChaosObjectiveContractInput | undefined,
  steps: SmartChaosStepInput[],
  goal: string,
): SmartChaosObjectiveContractInput | undefined {
  if (!contract) return undefined;

  const legacyScenario = contract.businessScenario || {};
  const businessFaults = Array.isArray(contract.businessFaults) ? contract.businessFaults : [];
  const normalizedBusinessObjectives = Array.isArray(contract.businessObjectives)
    ? contract.businessObjectives
        .map((objective, index) => ({
          objectiveId: String(objective.objectiveId || objective.kpi || `objective_${index + 1}`).trim(),
          kpi: String(objective.kpi || '').trim(),
          targetDirection: objective.targetDirection || 'maintain',
          priority: Number.isFinite(objective.priority) ? Number(objective.priority) : index + 1,
        }))
        .filter((objective) => objective.kpi)
    : [];
  const normalizedCriticalSteps = uniqueStrings(
    Array.isArray(contract.criticalSteps) && contract.criticalSteps.length > 0
      ? contract.criticalSteps
      : steps.map((step) => String(step.stepName || step.name || '').trim()).filter(Boolean),
  ).slice(0, 6);
  const normalizedAllowedScenarios = uniqueStrings(contract.chaosObjectiveInputs?.allowedScenarios || [])
    .map((scenario) => normalizeAllowedScenario(scenario))
    .filter((scenario): scenario is ChaosType => Boolean(scenario));

  return {
    contractVersion: Number.isFinite(contract.contractVersion) ? Number(contract.contractVersion) : 1,
    customer: {
      name: String(contract.customer?.name || '').trim(),
      domain: String(contract.customer?.domain || '').trim(),
      vertical: String(contract.customer?.vertical || legacyScenario.vertical || '').trim(),
      horizontal: String(contract.customer?.horizontal || legacyScenario.horizontal || '').trim(),
    },
    journey: {
      name: String(contract.journey?.name || '').trim(),
      type: String(contract.journey?.type || contract.customer?.horizontal || legacyScenario.horizontal || '').trim(),
      businessGoal: String(contract.journey?.businessGoal || legacyScenario.businessGoal || goal || '').trim(),
      criticality: contract.journey?.criticality === 'high' ? 'high' : 'medium',
    },
    businessObjectives: normalizedBusinessObjectives,
    criticalSteps: normalizedCriticalSteps,
    failureModes: uniqueStrings(Array.isArray(contract.failureModes) ? contract.failureModes : []),
    businessFaults: businessFaults.map((fault) => ({
      faultType: String(fault.faultType || '').trim(),
      impactedField: String(fault.impactedField || fault.field || '').trim(),
      businessImpact: String(fault.businessImpact || fault.impact || '').trim(),
      stepName: String(fault.stepName || fault.step || '').trim() || undefined,
    })),
    riskPolicy: {
      tier: contract.riskPolicy?.tier || 'tier1',
      requiresApproval: contract.riskPolicy?.requiresApproval === true,
      maxBlastRadius: String(contract.riskPolicy?.maxBlastRadius || 'single_service').trim(),
      maxTrafficPercent: Number.isFinite(contract.riskPolicy?.maxTrafficPercent)
        ? Number(contract.riskPolicy?.maxTrafficPercent)
        : 20,
    },
    observabilityRequirements: {
      requiredSignals: uniqueStrings(contract.observabilityRequirements?.requiredSignals || ['APM', 'BizEvents', 'logs', 'traces']),
      mustCorrelateBusinessToTechnical: contract.observabilityRequirements?.mustCorrelateBusinessToTechnical !== false,
    },
    chaosObjectiveInputs: {
      allowedScenarios: normalizedAllowedScenarios.length > 0 ? normalizedAllowedScenarios : DEFAULT_ALLOWED_SCENARIOS,
      preferredMode: 'objective-driven',
      verificationWindowsSec: {
        postInject: Number.isFinite(contract.chaosObjectiveInputs?.verificationWindowsSec?.postInject)
          ? Number(contract.chaosObjectiveInputs?.verificationWindowsSec?.postInject)
          : 20,
        postRollback: Number.isFinite(contract.chaosObjectiveInputs?.verificationWindowsSec?.postRollback)
          ? Number(contract.chaosObjectiveInputs?.verificationWindowsSec?.postRollback)
          : 15,
      },
    },
  };
}

export function prepareSmartChaosRequest(input: string | SmartChaosRequestInput): PreparedSmartChaosRequest {
  if (typeof input === 'string') {
    return {
      request: { goal: input },
      preflight: {
        ok: true,
        errors: [],
        warnings: ['No objective contract provided. Planner will operate in generic chaos mode.'],
      },
    };
  }

  const request = input || {};
  const goal = String(request.goal || '').trim();
  const steps = Array.isArray(request.steps) ? request.steps.map((step) => ({ ...step })) : [];
  const normalizedContract = normalizeObjectiveContract(request.objectiveContract, steps, goal);
  const mergedFaults = mergeBusinessFaultDirectives(steps, normalizedContract?.businessFaults || []);
  const normalizedRequest: SmartChaosRequestInput = {
    ...request,
    goal,
    objectiveContract: normalizedContract,
    steps: mergedFaults.steps,
    preferredDirective: request.preferredDirective || mergedFaults.preferredDirective,
  };

  const errors: string[] = [];
  const warnings = [...mergedFaults.warnings];

  if (!goal && !normalizedContract && mergedFaults.steps.length === 0 && !normalizedRequest.preferredDirective) {
    errors.push('A goal, objective contract, steps, or preferred directive is required to plan chaos.');
  }

  if (normalizedContract) {
    const stepNames = new Set(mergedFaults.steps.map((step) => String(step.stepName || step.name || '').trim().toLowerCase()).filter(Boolean));
    if (!normalizedContract.journey?.businessGoal) {
      warnings.push('Objective contract is missing journey.businessGoal; planner will rely on goal text.');
    }
    if ((normalizedContract.businessObjectives || []).length === 0) {
      warnings.push('Objective contract has no businessObjectives; verification will be more generic.');
    }
    if ((normalizedContract.criticalSteps || []).length === 0) {
      warnings.push('Objective contract has no criticalSteps; target derivation will rely on step scoring.');
    }
    for (const criticalStep of normalizedContract.criticalSteps || []) {
      if (stepNames.size > 0 && !stepNames.has(String(criticalStep).trim().toLowerCase())) {
        warnings.push(`Critical step ${criticalStep} is not present in the supplied journey steps.`);
      }
    }
    if ((normalizedContract.chaosObjectiveInputs?.allowedScenarios || []).length === 0) {
      warnings.push('Objective contract resolved no executable allowedScenarios; defaults were applied.');
    }
  }

  return {
    request: normalizedRequest,
    preflight: {
      ok: errors.length === 0,
      errors,
      warnings,
    },
  };
}