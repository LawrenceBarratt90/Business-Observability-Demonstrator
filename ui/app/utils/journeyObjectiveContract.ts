import {
  HORIZONTAL_OBJECTIVE_PACKS,
  VERTICAL_OBJECTIVE_PACKS,
  type ObjectivePack,
  type ObjectiveTemplate,
  type RiskPolicyTemplate,
} from '../constants/journeyObjectivePacks';

export interface JourneyObjectiveContract {
  contractVersion: number;
  customer: {
    name: string;
    domain: string;
    vertical: string;
    horizontal: string;
  };
  journey: {
    name: string;
    type: string;
    businessGoal: string;
    criticality: 'medium' | 'high';
  };
  businessObjectives: Array<{
    objectiveId: string;
    kpi: string;
    targetDirection: 'up' | 'down' | 'maintain';
    priority: number;
  }>;
  criticalSteps: string[];
  failureModes: string[];
  businessFaults: Array<{
    faultType: string;
    impactedField: string;
    businessImpact: string;
    stepName?: string;
  }>;
  riskPolicy: RiskPolicyTemplate;
  observabilityRequirements: {
    requiredSignals: string[];
    mustCorrelateBusinessToTechnical: boolean;
  };
  chaosObjectiveInputs: {
    allowedScenarios: string[];
    preferredMode: 'objective-driven';
    verificationWindowsSec: {
      postInject: number;
      postRollback: number;
    };
  };
  coverage: {
    hasBusinessObjectives: boolean;
    hasCriticalSteps: boolean;
    hasFailureModes: boolean;
    hasBusinessFaults: boolean;
    hasObservabilitySignals: boolean;
  };
}

const slugify = (value: string): string =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'journey';

const unique = (values: string[]): string[] => [...new Set(values.filter(Boolean))];

const detectVertical = (journey: Record<string, any>): string => {
  const haystack = [journey.industryType, journey.domain, journey.journeyType, journey.journeyDetail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (/(pharma|pharmaceutical|batch release|quality gate|gxp)/.test(haystack)) return 'pharmaceuticals';
  if (/(manufactur|factory|supply chain|production|warehouse)/.test(haystack)) return 'manufacturing';
  if (/(retail|e-commerce|checkout|order|cart|commerce)/.test(haystack)) return 'retail';
  if (/(bank|financial|loan|mortgage|payment|credit)/.test(haystack)) return 'financial_services';
  return 'generic';
};

const detectHorizontal = (journey: Record<string, any>, stepNames: string[]): string => {
  const haystack = [journey.journeyType, journey.journeyDetail, ...stepNames].join(' ').toLowerCase();

  if (/(checkout|payment|cart|order confirmation)/.test(haystack)) return 'checkout';
  if (/(onboard|signup|registration|account opening|application start)/.test(haystack)) return 'onboarding';
  if (/(fulfil|fulfill|delivery|shipment|pickup|routing)/.test(haystack)) return 'fulfillment';
  if (/(approval|review|signoff|release)/.test(haystack)) return 'approval';
  return 'generic';
};

const mergeObjectives = (
  journeyType: string,
  objectives: ObjectiveTemplate[],
): JourneyObjectiveContract['businessObjectives'] =>
  objectives.map((objective, index) => ({
    objectiveId: `${slugify(journeyType)}-${objective.objectiveKey}-${index + 1}`,
    kpi: objective.kpi,
    targetDirection: objective.targetDirection,
    priority: objective.priority,
  }));

const mergeRiskPolicy = (vertical: RiskPolicyTemplate, horizontal: RiskPolicyTemplate): RiskPolicyTemplate => ({
  tier: vertical.tier === 'tier2' || horizontal.tier === 'tier2' ? 'tier2' : vertical.tier === 'tier1' || horizontal.tier === 'tier1' ? 'tier1' : 'tier0',
  requiresApproval: vertical.requiresApproval || horizontal.requiresApproval,
  maxBlastRadius: vertical.maxBlastRadius,
  maxTrafficPercent: Math.min(vertical.maxTrafficPercent, horizontal.maxTrafficPercent),
});

export const buildJourneyObjectiveContract = (journeyLike: Record<string, any>): JourneyObjectiveContract => {
  const journey = journeyLike?.journey || journeyLike || {};
  const steps = Array.isArray(journey.steps) ? journey.steps : Array.isArray(journeyLike?.steps) ? journeyLike.steps : [];
  const stepNames = steps.map((step: Record<string, any>) => String(step.stepName || step.name || '').trim()).filter(Boolean);
  const verticalKey = detectVertical(journey);
  const horizontalKey = detectHorizontal(journey, stepNames);
  const verticalPack: ObjectivePack = VERTICAL_OBJECTIVE_PACKS[verticalKey] || VERTICAL_OBJECTIVE_PACKS.generic;
  const horizontalPack: ObjectivePack = HORIZONTAL_OBJECTIVE_PACKS[horizontalKey] || HORIZONTAL_OBJECTIVE_PACKS.generic;
  const journeyType = String(journey.journeyType || journey.journeyDetail || 'Customer Journey').trim();
  const companyName = String(journey.companyName || journeyLike?.companyName || 'Unknown Customer').trim();
  const domain = String(journey.domain || journeyLike?.domain || '').trim();
  const criticalSteps = stepNames.slice(0, Math.min(4, stepNames.length));

  const businessObjectives = mergeObjectives(journeyType, [
    ...verticalPack.businessObjectives,
    ...horizontalPack.businessObjectives,
  ]);

  const failureModes = unique([
    ...verticalPack.failureModes,
    ...horizontalPack.failureModes,
  ]);
  const businessFaultSources = [
    ...(Array.isArray(journey.businessFaults) ? journey.businessFaults : []),
    ...(Array.isArray(journeyLike?.businessFaults) ? journeyLike.businessFaults : []),
    ...(Array.isArray(journey.objectiveContract?.businessFaults) ? journey.objectiveContract.businessFaults : []),
    ...(Array.isArray(journeyLike?.objectiveContract?.businessFaults) ? journeyLike.objectiveContract.businessFaults : []),
  ];
  const businessFaults = businessFaultSources
    .map((fault: Record<string, any>) => ({
      faultType: String(fault.faultType || fault.type || '').trim(),
      impactedField: String(fault.impactedField || fault.field || '').trim(),
      businessImpact: String(fault.businessImpact || fault.impact || '').trim(),
      stepName: String(fault.stepName || fault.step || '').trim(),
    }))
    .filter((fault: Record<string, any>) => fault.faultType || fault.impactedField || fault.businessImpact || fault.stepName);
  const allowedScenarios = unique([
    ...verticalPack.allowedScenarios,
    ...horizontalPack.allowedScenarios,
  ]);
  const requiredSignals = unique([
    ...verticalPack.requiredSignals,
    ...horizontalPack.requiredSignals,
  ]);

  return {
    contractVersion: 1,
    customer: {
      name: companyName,
      domain,
      vertical: verticalKey,
      horizontal: horizontalKey,
    },
    journey: {
      name: journeyType,
      type: horizontalKey,
      businessGoal: `Protect ${journeyType} business outcomes for ${companyName} under controlled degradation while preserving observability correlation.`,
      criticality: verticalKey === 'pharmaceuticals' || horizontalKey === 'approval' ? 'high' : 'medium',
    },
    businessObjectives,
    criticalSteps,
    failureModes,
    businessFaults,
    riskPolicy: mergeRiskPolicy(verticalPack.riskPolicy, horizontalPack.riskPolicy),
    observabilityRequirements: {
      requiredSignals,
      mustCorrelateBusinessToTechnical: true,
    },
    chaosObjectiveInputs: {
      allowedScenarios,
      preferredMode: 'objective-driven',
      verificationWindowsSec: {
        postInject: 20,
        postRollback: 15,
      },
    },
    coverage: {
      hasBusinessObjectives: businessObjectives.length > 0,
      hasCriticalSteps: criticalSteps.length > 0,
      hasFailureModes: failureModes.length > 0,
      hasBusinessFaults: businessFaults.length > 0,
      hasObservabilitySignals: requiredSignals.length > 0,
    },
  };
};

export const enrichJourneyPayloadWithObjectiveContract = (parsedResponse: any): any => {
  if (!parsedResponse) return parsedResponse;

  const journey = parsedResponse?.journey || parsedResponse;
  const objectiveContract = journey?.objectiveContract || parsedResponse?.objectiveContract || buildJourneyObjectiveContract(parsedResponse);

  if (parsedResponse?.journey) {
    return {
      ...parsedResponse,
      objectiveContract,
      journey: {
        ...parsedResponse.journey,
        objectiveContract,
      },
    };
  }

  return {
    ...parsedResponse,
    objectiveContract,
  };
};