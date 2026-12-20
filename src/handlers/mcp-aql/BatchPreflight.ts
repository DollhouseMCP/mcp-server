import { SECURITY_LIMITS } from '../../security/constants.js';
import { isIntegrationPolicyOperation } from './IntegrationManagementOperations.js';
import type { OperationInput } from './types.js';

/** Dispatch knows which integrations are registered. Hooks conservatively assume all are. */
export function batchRejection(
  operations: readonly (OperationInput | null)[],
  registered: (operation: string) => boolean = () => true,
): 'integration' | 'size' | undefined {
  if (operations.some(item => item && isIntegrationPolicyOperation(item.operation) && registered(item.operation))) {
    return 'integration';
  }
  return operations.length > SECURITY_LIMITS.MAX_BATCH_OPERATIONS ? 'size' : undefined;
}
