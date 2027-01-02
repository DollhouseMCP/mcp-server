/**
 * Renders an MCP-AQL request as the `{ operation, params }` literal that every endpoint shape accepts.
 *
 * The literal is valid for the five CRUDE endpoints and for the single `mcp_aql` endpoint, so hints
 * built here never name an endpoint. Operation and parameter names are checked against
 * OPERATION_ROUTES and the operation schemas by tests/architecture/operation-hints.test.ts.
 */
export type OperationCallValue =
  | string
  | number
  | boolean
  | readonly OperationCallValue[]
  | { readonly [key: string]: OperationCallValue };

export type OperationCallParams = Readonly<Record<string, OperationCallValue>>;

export function formatOperationCall(operation: string, params?: OperationCallParams): string {
  const paramsPart = params === undefined || Object.keys(params).length === 0 ? '' : `, params: ${renderValue(params)}`;
  return `{ operation: ${JSON.stringify(operation)}${paramsPart} }`;
}

function isValueList(value: OperationCallValue): value is readonly OperationCallValue[] {
  return Array.isArray(value);
}

function renderValue(value: OperationCallValue): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isValueList(value)) return `[${value.map(renderValue).join(', ')}]`;
  const entries = Object.entries(value).map(([key, entry]) => `${key}: ${renderValue(entry)}`);
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
}
