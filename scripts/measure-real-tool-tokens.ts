#!/usr/bin/env npx tsx
/**
 * Fixed historical MCP-AQL token figures.
 * CRUDE counts come from a previous /context report. The single endpoint is an estimate.
 * Run /context in each mode for current counts.
 *
 * Usage:
 *   npx tsx scripts/measure-real-tool-tokens.ts
 */

// Format number with commas
function formatNumber(n: number): string {
  return n.toLocaleString();
}

function main(): void {
  console.log('='.repeat(80));
  console.log('  HISTORICAL MCP TOOL TOKEN FIGURES');
  console.log('  Fixed CRUDE counts and a single-endpoint estimate');
  console.log('='.repeat(80));
  console.log();

  console.log('CONFIGURATION 1: CRUDE ENDPOINTS (5 tools)');
  console.log('-'.repeat(80));
  console.log('  Environment: MCP_AQL_ENDPOINT_MODE=crude');
  console.log();

  const crudeTokens = {
    'mcp_aql_create': 848,
    'mcp_aql_read': 905,
    'mcp_aql_update': 759,
    'mcp_aql_delete': 774,
    'mcp_aql_execute': 984
  };

  let crudeTotal = 0;
  console.log('  Historical tokens (from /context):');
  for (const [name, tokens] of Object.entries(crudeTokens)) {
    console.log(`    ${name}: ${formatNumber(tokens)} tokens`);
    crudeTotal += tokens;
  }
  console.log(`  TOTAL: ${formatNumber(crudeTotal)} tokens`);
  console.log();

  console.log('CONFIGURATION 2: SINGLE ENDPOINT (1 tool)');
  console.log('-'.repeat(80));
  console.log('  Environment: MCP_AQL_ENDPOINT_MODE=single');
  console.log('  To measure: Run Claude Code with single mode and check /context');
  console.log();
  console.log('  Historical estimate: ~350-500 tokens (unified mcp_aql endpoint)');
  console.log();

  console.log('='.repeat(80));
  console.log('  COMPARISON SUMMARY');
  console.log('='.repeat(80));
  console.log();
  console.log('  Based on fixed historical figures:');
  console.log();
  console.log('  | Configuration       | Tools | Tokens  | Savings vs CRUDE    |');
  console.log('  |---------------------|-------|---------|---------------------|');
  console.log(`  | CRUDE (5 endpoints) | 5     | ${formatNumber(crudeTotal).padStart(7)} | (baseline)          |`);
  console.log(`  | Single endpoint     | 1     | ~400*   | ~${Math.round((1 - 400 / crudeTotal) * 100)}%                |`);
  console.log();
  console.log('  * Estimated value - run /context in single mode for the exact count');
  console.log();

  console.log('HOW TO MEASURE EACH MODE:');
  console.log('-'.repeat(80));
  console.log(`
  1. CRUDE MODE (default):
     Edit config:
       "env": { "MCP_AQL_ENDPOINT_MODE": "crude" }
     Restart Claude Code, run: /context
     Sum: mcp_aql_create + mcp_aql_read + mcp_aql_update + mcp_aql_delete + mcp_aql_execute

  2. SINGLE MODE:
     Edit config:
       "env": { "MCP_AQL_ENDPOINT_MODE": "single" }
     Restart Claude Code, run: /context
     Look for single mcp_aql tool
`);

  console.log('DOCKER TEST COMMANDS:');
  console.log('-'.repeat(80));
  console.log(`
  # Build the Docker image
  docker build -t dollhousemcp-test -f docker/Dockerfile .

  # Run with CRUDE mode
  docker run -e MCP_AQL_ENDPOINT_MODE=crude dollhousemcp-test npm run start

  # Run with single mode
  docker run -e MCP_AQL_ENDPOINT_MODE=single dollhousemcp-test npm run start
`);
}

try {
  main();
} catch (error) {
  console.error(error);
}

export {};
