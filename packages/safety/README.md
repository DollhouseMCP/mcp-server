# @dollhousemcp/safety

Tiered safety infrastructure for MCP servers with zero external dependencies.

## Overview

`@dollhousemcp/safety` provides a comprehensive safety system for Model Context Protocol (MCP) servers, including:

- **Tiered Safety System**: Four safety tiers (advisory, confirm, verify, danger_zone) based on risk assessment
- **Verification Challenges**: Server-side challenge storage and LLM-proof verification codes
- **Cross-Platform Dialogs**: Native OS dialog support (macOS, Linux, Windows)
- **Audit Logging**: Pluggable audit logging for safety events
- **Agent Chain Tracking**: Context tracking for multi-agent execution chains

## Features

- **Zero Dependencies**: Uses only Node.js built-in modules
- **TypeScript**: Full type definitions included
- **ESM-Only**: Requires Node.js 20 or later
- **Cross-Platform**: Works on macOS, Linux, and Windows

## Installation

```bash
npm install @dollhousemcp/safety
```

## Usage

### Basic Safety Tier Determination

```typescript
import { determineSafetyTier, DEFAULT_SAFETY_CONFIG } from '@dollhousemcp/safety';

const result = determineSafetyTier(
  75, // risk score
  ['Potential credential exposure'], // security warnings
  'read credentials from file', // goal/operation description
  DEFAULT_SAFETY_CONFIG
);

console.log(result.tier); // 'verify'
console.log(result.factors); // ['Risk score 75 >= 61 (verify threshold)', ...]
```

### Verification Challenges

```typescript
import {
  createVerificationChallenge,
  VerificationStore,
  showVerificationDialog
} from '@dollhousemcp/safety';

// Create a verification challenge
const challenge = createVerificationChallenge(
  'High-risk operation detected',
  'display_code',
  5 // expires in 5 minutes
);

// Store the challenge
const store = new VerificationStore();
store.set(challenge.challengeId, {
  code: challenge.displayCode!,
  expiresAt: new Date(challenge.expiresAt).getTime(),
  reason: challenge.reason,
});

// Show dialog to user (LLM cannot see the code)
showVerificationDialog(
  challenge.displayCode!,
  challenge.reason,
  { title: 'Verification Required', icon: 'warning' }
);

// Later, verify user input
const isValid = store.verify(challenge.challengeId, userInput);
```

### Agent Chain Tracking

```typescript
import { createExecutionContext, DEFAULT_SAFETY_CONFIG } from '@dollhousemcp/safety';

// Direct invocation (depth 0)
const context1 = createExecutionContext('agent1');

// Nested invocation (depth 1)
const context2 = createExecutionContext('agent2', context1);

// Check for depth escalation
if (context2.depthEscalation) {
  console.log('Agent chain depth exceeded, escalating safety tier');
}
```

### Custom Audit Logging

```typescript
import {
  determineSafetyTier,
  createAuditLogger,
  SafetyAuditEvent
} from '@dollhousemcp/safety';

// Create custom audit logger
const logger = createAuditLogger((event: SafetyAuditEvent) => {
  // Send to your monitoring system
  myMonitoring.track('safety_event', {
    type: event.type,
    tier: event.tier,
    timestamp: event.timestamp,
    details: event.details,
  });
});

// Use with safety tier determination
const result = determineSafetyTier(
  50,
  [],
  'operation',
  DEFAULT_SAFETY_CONFIG,
  undefined,
  logger // Pass your custom logger
);
```

## API Reference

### Safety Tier Determination

- `determineSafetyTier(riskScore, securityWarnings, goal, config?, executionContext?, logger?)`: Determine safety tier
- `matchesDangerZonePattern(goal, patterns)`: Check for dangerous patterns
- `hasCriticalSecurityViolations(warnings)`: Check for critical security issues

### Verification

- `createVerificationChallenge(reason, type?, expirationMinutes?, logger?)`: Create verification challenge
- `generateDisplayCode(length?)`: Generate LLM-proof verification code
- `VerificationStore`: Server-side challenge storage
  - `set(challengeId, challenge)`: Store challenge
  - `get(challengeId)`: Retrieve challenge
  - `verify(challengeId, code)`: Verify code
  - `cleanup()`: Remove expired challenges

### Display Service

- `showVerificationDialog(code, reason, options?)` blocks until the verification dialog closes and returns a `DialogResult`.
- `showVerificationDialogAsync(code, reason, options?)` returns a promise for the same result shape. The dialog keeps Node running while it is open and the event loop can continue processing other work. For fire-and-forget calls, set `options.unref` to `true` to allow Node to exit while the dialog is open.
- `showNativeApprovalDialog(prompt, requireCode, timeoutMs)` requests explicit approval with Cancel as the default. Provide a `title`, `summary`, `approveLabel`, and optional `reviewDetails`. When `requireCode` is true, the dialog collects masked authenticator or backup proof. The promise resolves to `{ confirmed: true, code? }` or `{ confirmed: false, reason }`, where `reason` is `cancelled`, `timeout`, or `unavailable`.
- `showBlockResetDialog(requireCode, timeoutMs)` uses the same approval flow with a preset prompt to reset blocked-agent state.
- `isDialogAvailable()` checks platform support and, on Linux, whether a verification dialog tool is installed.
- Set `DOLLHOUSE_SUPPRESS_VERIFICATION_DIALOG=true` to suppress verification and approval dialogs and make `isDialogAvailable()` return false.

Successful verification results include `buttonClicked`. The synchronous API returns `Dialog cancelled or error occurred` when the dialog process fails or is cancelled. The async API returns `Dialog cancelled` on a nonzero exit and a generic failure if the dialog cannot start or its input pipe fails.

On Linux, macOS, and Windows, verification messages and codes are sent to the dialog over stdin. The codes stay out of argv and the process list. Verification dialog output is discarded. When native approval collects masked proof, it reads the proof from the child's private output pipe.

### Confirmation & Danger Zone

- `createConfirmationRequest(reason, riskFactors)`: Create confirmation request
- `createDangerZoneOperation(operationType, reason, enabled, config?, logger?)`: Create danger zone operation
- `createExecutionContext(agentName, parentContext?, config?)`: Create execution context for agent chains

### Configuration

- `DEFAULT_SAFETY_CONFIG`: Default safety configuration
  - Thresholds: advisory (30), confirm (31), verify (61), danger_zone (86)
  - Danger zone patterns: rm -rf, DROP TABLE, eval(), etc.
  - Agent chain max depth: 2

### Audit Logging

- `defaultAuditLogger`: No-op logger (silent)
- `consoleAuditLogger`: Console-based logger for development
- `createAuditLogger(callback)`: Create custom logger

## Safety Tiers

1. **Advisory** (risk score 0-30): Low risk, informational only
2. **Confirm** (risk score 31-60): Moderate risk, simple confirmation recommended
3. **Verify** (risk score 61-85): High risk, human verification required (LLM-proof)
4. **Danger Zone** (risk score 86+): Critical risk, blocked by default unless explicitly enabled

## Platform Support

| Platform | Verification | Native approval and block reset |
| --- | --- | --- |
| macOS | `osascript` reads the message from stdin and supports the icon and button labels. | `osascript` supports review details and masked proof. |
| Linux | Tries Zenity (`--text-info`), KDialog (`--textbox -`), then `xmessage` (`-file -`). These stdin-backed text views use their own styling and report `OK` on success. | Uses Zenity or KDialog and requires a graphical session. |
| Windows | PowerShell reads the message as JSON from stdin and shows a Windows Forms message box. | PowerShell opens a Windows Forms dialog with optional review and masked proof. |

Native approval is unavailable in SSH sessions. Displaying any dialog requires a usable desktop and its platform tools.

## License

[AGPL-3.0-or-later](LICENSE) with [additional terms](LICENSE-ADDITIONAL-TERMS.md) under Section 7. Both files ship with the package.

## Contributing

See the main [DollhouseMCP repository](https://github.com/DollhouseMCP/mcp-server) for contribution guidelines.
