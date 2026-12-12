import { isDeepStrictEqual } from 'node:util';

type GoalShapeIssue = {path: string; message: string};

/** Judge every supplied spelling before alias promotion or goal normalization. */
export function agentGoalShapeIssues(fields: Record<string, unknown>): GoalShapeIssue[] {
  return ['goal', 'goals'].flatMap(path => {
    const goal = fields[path];
    if (goal === undefined || typeof goal === 'string') return [];
    if (!goal || typeof goal !== 'object' || Array.isArray(goal)) {
      return [{path, message: `${path} must be a string or an object`}];
    }
    const record = goal as Record<string, unknown>;
    const issues: GoalShapeIssue[] = !Object.hasOwn(record, 'template') || typeof record.template === 'string' ? []
      : [{path: `${path}.template`, message: `${path}.template must be a string`}];
    if (!Object.hasOwn(record, 'parameters')) return issues;
    if (!Array.isArray(record.parameters)) {
      return [...issues, {path: `${path}.parameters`, message: `${path}.parameters must be an array of objects`}];
    }
    return issues.concat(Array.from(record.parameters, (parameter: unknown, index) =>
      goalParameterShapeIssues(parameter, `${path}.parameters[${index}]`)).flat());
  });
}

function goalParameterShapeIssues(parameter: unknown, path: string): GoalShapeIssue[] {
  if (!parameter || typeof parameter !== 'object' || Array.isArray(parameter)) {
    return [{path, message: `${path} must be an object`}];
  }
  const record = parameter as Record<string, unknown>;
  return Object.entries({name: 'string', type: 'string', required: 'boolean'}).flatMap(([field, type]) =>
    !Object.hasOwn(record, field) || typeof record[field] === type ? [] : [{path: `${path}.${field}`, message: `${path}.${field} must be a ${type}`}]);
}

/** Fill absent parameter fields without repairing malformed supplied values. */
export function normalizeAgentGoalDefaults(goal: unknown): unknown {
  if (!goal || typeof goal !== 'object' || Array.isArray(goal)) return goal;
  const record = goal as Record<string, unknown>;
  if (!Array.isArray(record.parameters)) return goal;
  return {...record, parameters: record.parameters.map((parameter: unknown, index) => {
    if (!parameter || typeof parameter !== 'object' || Array.isArray(parameter)) return parameter;
    return {name: `param_${index}`, type: 'string', required: false, ...parameter};
  })};
}

/** Default only authored parameter arrays; an echoed stored goal is not an edit. */
export function normalizeAuthoredAgentGoals(fields: Record<string, unknown>, stored: Record<string, unknown> = {}): Record<string, unknown> {
  const result = {...fields};
  const previous = stored.goal ?? stored.goals;
  for (const field of ['goal', 'goals']) {
    const goal = fields[field];
    if (!goal || typeof goal !== 'object' || Array.isArray(goal)) continue;
    const parameters = (goal as Record<string, unknown>).parameters;
    if (previous && typeof previous === 'object' && isDeepStrictEqual(parameters, (previous as Record<string, unknown>).parameters)) continue;
    result[field] = normalizeAgentGoalDefaults(goal);
  }
  return result;
}
