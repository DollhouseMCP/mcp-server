import type { McpToolResponse } from './element-crud/responseFormatter.js';

/** A plain MCP text response. Callers supply any indicator and formatting. */
export function textResponse(text: string): McpToolResponse {
  return { content: [{ type: 'text' as const, text }] };
}
