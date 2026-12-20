import { describe, expect, it } from '@jest/globals';
import { formatOperationCall } from '../../../src/utils/operationCall.js';

describe('formatOperationCall', () => {
  it('renders an operation with no params', () => {
    expect(formatOperationCall('init_portfolio')).toBe('{ operation: "init_portfolio" }');
  });

  it('omits empty params', () => {
    expect(formatOperationCall('init_portfolio', {})).toBe('{ operation: "init_portfolio" }');
  });

  it('renders string, number and boolean values', () => {
    expect(formatOperationCall('query_logs', { level: 'error', limit: 5, verbose: false }))
      .toBe('{ operation: "query_logs", params: { level: "error", limit: 5, verbose: false } }');
  });

  it('renders nested objects and arrays', () => {
    expect(formatOperationCall('edit_element', { input: { tags: ['a', 'b'], meta: {} } }))
      .toBe('{ operation: "edit_element", params: { input: { tags: ["a", "b"], meta: {} } } }');
  });

  it('escapes a double quote in a value', () => {
    expect(formatOperationCall('search', { query: 'say "hi"' }))
      .toBe(String.raw`{ operation: "search", params: { query: "say \"hi\"" } }`);
  });

  it('matches the recovery call in the prescriptive digest', () => {
    expect(formatOperationCall('get_active_elements', { include_instructions: true }))
      .toBe('{ operation: "get_active_elements", params: { include_instructions: true } }');
  });
});
