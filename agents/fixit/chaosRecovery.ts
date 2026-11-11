import { getActiveFaults, findActiveFaultsForService } from '../gremlin/gremlinAgent.js';
import type { ChaosResult } from '../../tools/chaos/chaosRecipes.js';
import type { DTProblem } from '../../tools/dynatrace/dtTools.js';

export function findChaosFaultForResolvedProblem(
  problem: DTProblem | null,
  faults: ChaosResult[] = getActiveFaults(),
): { fault?: ChaosResult; reason: string } {
  if (!problem || problem.status.toUpperCase() !== 'CLOSED') return { reason: 'problem_not_closed' };

  const serviceNames = [...new Set([
    problem.rootCauseEntity?.name,
    ...problem.affectedEntities.map(entity => entity.name),
  ].map(name => String(name || '').trim()).filter(Boolean))];
  const matches = new Map<string, ChaosResult>();
  for (const serviceName of serviceNames) {
    for (const fault of findActiveFaultsForService(serviceName, faults)) matches.set(fault.chaosId, fault);
  }

  if (matches.size === 0) return { reason: 'no_active_fault_matches_problem_services' };
  if (matches.size > 1) return { reason: 'ambiguous_active_fault_matches' };
  return { fault: matches.values().next().value, reason: 'unique_service_fault_match' };
}