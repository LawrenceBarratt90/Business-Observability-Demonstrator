export interface ObjectiveTemplate {
  objectiveKey: string;
  kpi: string;
  targetDirection: 'up' | 'down' | 'maintain';
  priority: number;
}

export interface RiskPolicyTemplate {
  tier: 'tier0' | 'tier1' | 'tier2';
  requiresApproval: boolean;
  maxBlastRadius: 'single_service' | 'single_journey' | 'single_company';
  maxTrafficPercent: number;
}

export interface ObjectivePack {
  key: string;
  label: string;
  businessObjectives: ObjectiveTemplate[];
  failureModes: string[];
  allowedScenarios: string[];
  requiredSignals: string[];
  riskPolicy: RiskPolicyTemplate;
}

export const VERTICAL_OBJECTIVE_PACKS: Record<string, ObjectivePack> = {
  retail: {
    key: 'retail',
    label: 'Retail Commerce',
    businessObjectives: [
      { objectiveKey: 'conversion_protection', kpi: 'conversion_rate', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'revenue_protection', kpi: 'revenue_per_minute', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'abandonment_control', kpi: 'abandonment_rate', targetDirection: 'down', priority: 2 },
    ],
    failureModes: ['dependency_timeout', 'payment_failure', 'stale_inventory', 'duplicate_order_event'],
    allowedScenarios: ['dependency_timeout_storm', 'latency_brownout', 'increase_error_rate'],
    requiredSignals: ['bizevent.revenue', 'bizevent.abandonment', 'apm.service.error_rate', 'apm.service.response_time.p95', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 20 },
  },
  manufacturing: {
    key: 'manufacturing',
    label: 'Manufacturing Operations',
    businessObjectives: [
      { objectiveKey: 'throughput_protection', kpi: 'throughput_units_per_hour', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'quality_protection', kpi: 'defect_rate', targetDirection: 'down', priority: 1 },
      { objectiveKey: 'downtime_control', kpi: 'production_downtime_minutes', targetDirection: 'down', priority: 2 },
    ],
    failureModes: ['data_staleness', 'approval_delay', 'integration_timeout', 'duplicate_batch_event'],
    allowedScenarios: ['latency_brownout', 'dependency_timeout_storm', 'disable_cache'],
    requiredSignals: ['bizevent.throughput', 'bizevent.defects', 'apm.service.response_time.p95', 'logs.error_rate', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 15 },
  },
  pharmaceuticals: {
    key: 'pharmaceuticals',
    label: 'Pharmaceuticals',
    businessObjectives: [
      { objectiveKey: 'batch_release_continuity', kpi: 'batches_released_per_day', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'quality_gate_integrity', kpi: 'quality_gate_pass_accuracy', targetDirection: 'maintain', priority: 1 },
      { objectiveKey: 'compliance_protection', kpi: 'audit_exception_rate', targetDirection: 'down', priority: 1 },
    ],
    failureModes: ['approval_delay', 'stale_quality_data', 'duplicate_batch_event', 'dependency_timeout'],
    allowedScenarios: ['latency_brownout', 'dependency_timeout_storm'],
    requiredSignals: ['bizevent.batch_release', 'bizevent.audit_status', 'apm.service.error_rate', 'logs.audit', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier2', requiresApproval: true, maxBlastRadius: 'single_service', maxTrafficPercent: 10 },
  },
  financial_services: {
    key: 'financial_services',
    label: 'Financial Services',
    businessObjectives: [
      { objectiveKey: 'approval_sla_protection', kpi: 'decision_time_minutes', targetDirection: 'down', priority: 1 },
      { objectiveKey: 'completion_protection', kpi: 'application_completion_rate', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'risk_accuracy', kpi: 'fraud_false_positive_rate', targetDirection: 'down', priority: 2 },
    ],
    failureModes: ['identity_timeout', 'fraud_check_delay', 'stale_application_state', 'auth_expiry'],
    allowedScenarios: ['dependency_timeout_storm', 'latency_brownout', 'disable_circuit_breaker'],
    requiredSignals: ['bizevent.application_completion', 'bizevent.approval_rate', 'apm.service.response_time.p95', 'apm.service.error_rate', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier2', requiresApproval: true, maxBlastRadius: 'single_service', maxTrafficPercent: 10 },
  },
  generic: {
    key: 'generic',
    label: 'Generic Digital Journey',
    businessObjectives: [
      { objectiveKey: 'journey_completion', kpi: 'journey_success_rate', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'latency_control', kpi: 'p95_latency_ms', targetDirection: 'down', priority: 2 },
    ],
    failureModes: ['dependency_timeout', 'latency_spike', 'duplicate_event'],
    allowedScenarios: ['dependency_timeout_storm', 'latency_brownout', 'increase_error_rate'],
    requiredSignals: ['apm.service.error_rate', 'apm.service.response_time.p95', 'bizevent.volume', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 15 },
  },
};

export const HORIZONTAL_OBJECTIVE_PACKS: Record<string, ObjectivePack> = {
  checkout: {
    key: 'checkout',
    label: 'Checkout Journey',
    businessObjectives: [
      { objectiveKey: 'payment_success', kpi: 'payment_success_rate', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'cart_conversion', kpi: 'cart_to_order_conversion', targetDirection: 'up', priority: 1 },
    ],
    failureModes: ['payment_authorization_failure', 'dependency_timeout', 'inventory_stale_read'],
    allowedScenarios: ['dependency_timeout_storm', 'increase_error_rate'],
    requiredSignals: ['bizevent.payment', 'bizevent.conversion', 'apm.service.error_rate'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 20 },
  },
  onboarding: {
    key: 'onboarding',
    label: 'Onboarding Journey',
    businessObjectives: [
      { objectiveKey: 'completion_rate', kpi: 'onboarding_completion_rate', targetDirection: 'up', priority: 1 },
      { objectiveKey: 'time_to_complete', kpi: 'time_to_complete_minutes', targetDirection: 'down', priority: 2 },
    ],
    failureModes: ['identity_timeout', 'document_upload_failure', 'auth_expiry'],
    allowedScenarios: ['dependency_timeout_storm', 'latency_brownout'],
    requiredSignals: ['bizevent.completion', 'bizevent.dropoff', 'apm.service.response_time.p95'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 15 },
  },
  fulfillment: {
    key: 'fulfillment',
    label: 'Fulfillment Journey',
    businessObjectives: [
      { objectiveKey: 'delivery_sla', kpi: 'delivery_sla_breach_rate', targetDirection: 'down', priority: 1 },
      { objectiveKey: 'tracking_accuracy', kpi: 'tracking_accuracy_rate', targetDirection: 'maintain', priority: 2 },
    ],
    failureModes: ['tracking_delay', 'duplicate_event', 'stale_status_data'],
    allowedScenarios: ['latency_brownout', 'disable_cache'],
    requiredSignals: ['bizevent.delivery', 'bizevent.fulfillment_status', 'logs.error_rate'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 15 },
  },
  approval: {
    key: 'approval',
    label: 'Approval Workflow',
    businessObjectives: [
      { objectiveKey: 'approval_cycle_time', kpi: 'approval_cycle_time_minutes', targetDirection: 'down', priority: 1 },
      { objectiveKey: 'decision_integrity', kpi: 'approval_accuracy_rate', targetDirection: 'maintain', priority: 1 },
    ],
    failureModes: ['approval_delay', 'stale_state', 'audit_gap'],
    allowedScenarios: ['latency_brownout', 'dependency_timeout_storm'],
    requiredSignals: ['bizevent.approval', 'logs.audit', 'apm.service.response_time.p95'],
    riskPolicy: { tier: 'tier2', requiresApproval: true, maxBlastRadius: 'single_service', maxTrafficPercent: 10 },
  },
  generic: {
    key: 'generic',
    label: 'Generic Horizontal Journey',
    businessObjectives: [
      { objectiveKey: 'journey_health', kpi: 'journey_success_rate', targetDirection: 'up', priority: 1 },
    ],
    failureModes: ['dependency_timeout', 'latency_spike'],
    allowedScenarios: ['dependency_timeout_storm', 'latency_brownout'],
    requiredSignals: ['bizevent.volume', 'apm.service.error_rate', 'chaos.lifecycle.events'],
    riskPolicy: { tier: 'tier1', requiresApproval: false, maxBlastRadius: 'single_service', maxTrafficPercent: 15 },
  },
};