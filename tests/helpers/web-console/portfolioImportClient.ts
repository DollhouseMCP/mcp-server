const TYPES = ['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'];
const EXPORTED_AT = '2030-01-01T00:00:00.000Z';

export function exportBundle(size: number, content = 'A private definition.') {
  const elements = Array.from({ length: size }, (_, index) => ({
    type: TYPES[index % TYPES.length], name: `element-${index}`, display_name: null,
    metadata: { description: 'Imported definition', custom: { preserved: 'e\u0301' } }, content,
    tags: ['restored'], version: 2, updated_at: EXPORTED_AT, validation_status: 'valid',
  }));
  const counts_by_type = Object.fromEntries(TYPES.map((type, index) => [type, Math.ceil((size - index) / TYPES.length) || 0]));
  return { format: 'dollhouse.portfolio.export.v1', exported_at: EXPORTED_AT, total_elements: size, counts_by_type, elements };
}

export function importReport(count: number, outcome = 'created') {
  return {
    items: Array.from({ length: count }, (_, index) => ({ index, outcome })),
    quota: {
      before: { elementCount: 5, storageBytes: 20 },
      delta: { elementCount: ['created', 'renamed'].includes(outcome) ? count : 0, storageBytes: count * 10 },
      limits: { maxElements: 500, maxStorageBytes: 10_000 },
    },
  };
}
