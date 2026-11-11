export function expectedBusinessFault(journey) {
  const fields = journey.additionalFields || {};
  if (fields.semanticFaultEmitException === true && typeof fields.semanticFaultType === 'string' && fields.semanticFaultType &&
      journey.steps?.some(step => step.stepName === fields.semanticFaultStepName)) {
    return { stepName: fields.semanticFaultStepName, faultType: fields.semanticFaultType };
  }
  const step = journey.steps?.find(step => step.chaosDirective?.enabled === true && step.chaosDirective.faultType);
  return step ? { stepName: step.stepName, faultType: step.chaosDirective.faultType } : null;
}

export function matchesConfiguredBusinessFault(journey, outcome) {
  const expected = expectedBusinessFault(journey);
  return Boolean(expected && outcome?.failureKind === 'business' && outcome.failedStep === expected.stepName &&
    outcome.faultType === expected.faultType && outcome.explicitFault === true);
}

export function isValidatedModelRejection(outcome) {
  return Boolean(outcome?.failureKind === 'business' && outcome.modelOutcome === true && outcome.httpStatus === 422);
}

export function isValidatedChaosOutcome(outcome) {
  return outcome?.failureKind === 'chaos' && outcome.chaosOutcome === true && outcome.explicitFault === true &&
    typeof outcome.failedStep === 'string' && outcome.failedStep.length > 0;
}