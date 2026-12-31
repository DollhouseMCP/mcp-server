const settings = [
  {names: ['maxEntries', 'max_entries'], valid: 12, invalid: [-1, 0, 1001, 1.5, '12'], other: 13},
  {names: ['storageBackend', 'storage_backend'], valid: 'indexed', invalid: ['wrong'], other: 'file'},
  {names: ['privacyLevel', 'privacy_level'], valid: 'sensitive', invalid: ['wrong'], other: 'public'},
  {names: ['onFull', 'on_full'], valid: 'evict_oldest', invalid: ['wrong'], other: 'error'},
  {names: ['retentionDays', 'retention_days'], valid: '30', invalid: ['30d'], other: 31},
  {names: ['retention_policy.default', 'retentionPolicy.default'], valid: '30 days', invalid: ['30d'], other: '31 days'},
  {names: ['priority'], valid: 42, invalid: [100], other: 43},
];

function field(path: string, value: unknown) {
  const [key, child] = path.split('.');
  return {[key]: child ? {[child]: value} : value};
}

export const memoryRequests = settings.flatMap(({names, valid, invalid, other}) =>
  names.map(path => ({
    path, valid: field(path, valid), invalid: [
      ...invalid.map(value => field(path, value)),
      ...(path === 'storageBackend' ? [{storageBackend: 'ignored-invalid', storage_backend: 'file'}] : []),
    ],
    expected: path.startsWith('retention') ? {retentionDays: 30} : {[names[0]]: valid},
    conflict: path === names[1] ? {...field(names[0], other), ...field(path, valid)} : undefined,
  })));

type Fields = Record<string, unknown>;
interface SettingCase {
  path: string;
  valid: Fields;
  invalid: Fields[];
  expected: Fields;
  conflict?: Fields;
}

export const declarationCases: SettingCase[] = [
  ...['retention_policy', 'retentionPolicy'].map((path, index) => {
    const other = index === 0 ? 'retentionPolicy' : 'retention_policy';
    const first = index === 0 ? '1 day' : '1 days';
    const second = index === 0 ? '1 days' : '1 day';
    return {
      path, invalid: [null, [], '30 days'].map(value => ({[other]: {default: first}, [path]: value})),
      valid: {[path]: {default: first}, [other]: {default: second}},
      expected: {retentionDays: 1, retention_policy: {default: first}},
    };
  }),
  {path: 'storage_backend', valid: {storageBackend: 'FILE', storage_backend: 'file'},
    invalid: [{storageBackend: 'FILE', storage_backend: 'bad'}], expected: {storageBackend: 'FILE'}},
  {path: 'retentionPolicy.default', valid: {retentionDays: 999999, retentionPolicy: {default: 'permanent'}},
    invalid: [{retention_policy: {default: '7 days'}, retentionPolicy: {default: '12 days'}},
      {retention_policy: {default: '7 days'}, retentionPolicy: {default: 'invalid'}}],
    expected: {retentionDays: 999999, retention_policy: {default: 'permanent'}}},
];

export const allMemoryRequests: SettingCase[] = [...memoryRequests, ...declarationCases];
