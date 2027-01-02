import { describe, expect, it } from '@jest/globals';
import { OperationRegistry } from '../../../../../src/handlers/mcp-aql/OperationRegistry.js';
import { resolveElementPolicy } from '../../../../../src/handlers/mcp-aql/policies/ElementPolicies.js';

const canonical = 'catalog_preview';
const alias = 'preview_catalog';

class CatalogRegistry extends OperationRegistry {
  override readonly routes = Object.freeze({
    ...new OperationRegistry().routes,
    [canonical]: { endpoint: 'CREATE' as const, handler: 'Integration.catalog_preview' as const, description: 'Preview', aliases: [alias] },
  });
}

describe('element policies with registry-specific aliases', () => {
  const registry = new CatalogRegistry();

  it.each(['deny', 'confirm', 'allow'] as const)('matches stored %s rules in either spelling', field => {
    const evaluate = (requested: string, stored: string) => resolveElementPolicy(requested, [{
      type: 'skill', name: 'guard', metadata: { name: 'guard', gatekeeper: { [field]: [stored] } },
    }], undefined, registry);

    const expected = evaluate(canonical, canonical);
    expect(expected.matchedPolicy).toBe(field);
    expect(evaluate(alias, canonical)).toEqual(expected);
    expect(evaluate(canonical, alias)).toEqual(expected);
    expect(evaluate(alias, alias)).toEqual(expected);
  });
});
