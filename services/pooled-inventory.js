import { buildInternalServiceName, normalizeServiceIdentifier } from '../lib/normalizers.js';

export function projectPooledInventory(journeys, poolHealth = {}) {
  return journeys.flatMap(record => {
    const journey = record.definition;
    const agentic = journey.executionEngine === 'agentic';
    const health = poolHealth[journey.executionEngine];
    const running = record.desired && health?.status === 'ok' && !record.uncertain;
    const status = !record.desired ? 'dormant' : running ? 'running' : 'stopped';
    return journey.steps.map(step => {
      const serviceName = buildInternalServiceName(step.serviceName, journey.companyName, journey.journeyType) + (agentic ? '-agentic' : '');
      return { serviceName, service: serviceName, logicalService: true, executionBackend: `${journey.executionEngine}-pool`,
        loadTestId: record.key, companyName: journey.companyName, journeyType: journey.journeyType, journeyDetail: journey.journeyType,
        domain: journey.domain || 'unknown', industryType: journey.industryType || 'unknown', stepName: step.stepName,
        baseServiceName: serviceName, serviceKeyName: normalizeServiceIdentifier(step.serviceName), runtime: agentic ? 'python-langgraph' : 'node', pid: null, port: null,
        startTime: record.created_at, status, running, dormant: !record.desired, source: record.desired ? 'active' : 'dormant',
        healthStatus: running ? 'healthy' : record.uncertain ? 'uncertain' : record.desired ? 'unhealthy' : 'stopped',
        requests: null, errors: null, avgResponseTime: null, metricsScope: 'worker-pool',
      };
    });
  });
}

export function groupPooledInventory(items) {
  const companies = new Map();
  for (const item of items) {
    if (!companies.has(item.companyName)) companies.set(item.companyName, { companyName: item.companyName,
      domain: item.domain, industryType: item.industryType, services: [], totalServices: 0, runningServices: 0,
      totalRequests: null, totalErrors: null, logicalServices: true });
    const company = companies.get(item.companyName);
    company.services.push({ ...item, displayName: item.stepName });
    company.totalServices++;
    if (item.running) company.runningServices++;
  }
  return { companies: [...companies.values()].sort((first, second) => first.companyName.localeCompare(second.companyName)),
    totalCompanies: companies.size, totalServices: items.length, totalRunningServices: items.filter(item => item.running).length,
    logicalServices: true };
}