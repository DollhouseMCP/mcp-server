import { getGatekeeperDiagnostics, type ActiveElement } from './policies/ElementPolicies.js';
import { storedPolicyGuidance } from './policies/RetiredTools.js';

export function buildElementPolicyReport(policyElements: ActiveElement[]) {
  return policyElements.map(el => {
    const diagnostics = getGatekeeperDiagnostics(el.metadata);
    return {
      type: el.type,
      name: el.name,
      guidance: storedPolicyGuidance(el.metadata),
      allowPatterns: el.metadata.gatekeeper?.externalRestrictions?.allowPatterns ?? [],
      confirmPatterns: el.metadata.gatekeeper?.externalRestrictions?.confirmPatterns ?? [],
      denyPatterns: el.metadata.gatekeeper?.externalRestrictions?.denyPatterns ?? [],
      allowOperations: el.metadata.gatekeeper?.allow ?? [],
      confirmOperations: el.metadata.gatekeeper?.confirm ?? [],
      denyOperations: el.metadata.gatekeeper?.deny ?? [],
      description: el.metadata.gatekeeper?.externalRestrictions?.description ?? null,
      invalidGatekeeperPolicy: !!diagnostics,
      invalidGatekeeperMessage: diagnostics?.message,
      sessionIds: (el.metadata as Record<string, unknown>).sessionIds ?? undefined,
    };
  });
}
