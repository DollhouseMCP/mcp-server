import { z } from 'zod';
import { COMMAND_OPTION, INLINE_ASSIGNMENT, containsSecretValue, isReviewSecretKey } from './secretDetection.js';
import { containsUnsafeDisplayUnicode } from './validators/displayText.js';

// Free text may contain partial credentials shorter than the audit digest's
// full-token detectors. Drop the whole field so no adjacent fragments survive.
const credentialHints = [
  /\bbearer\s+\S/iu,
  /\bbasic\s+[\w+/]{8,}/iu,
  /\bapi[ _-]?key\b[\s:=]/iu,
  /-----BEGIN /iu,
  /:\/\/[^/\s?#]+@/u,
  /(?:AKIA|ASIA)[A-Z\d]{16}/u,
  /(?:gh[oprsu]_|github_pat_|dhc_ing_)[\w-]+/iu,
  /\bsk-[\w-]{6,}/u,
  /(?:xox[abcdeprs]-|xapp-)[\w-]+/iu,
  /hooks\.slack\.com\/services\//iu,
];

function containsCredential(value: string): boolean {
  if (containsSecretValue(value) || credentialHints.some(pattern => pattern.test(value))) return true;
  for (const pattern of [INLINE_ASSIGNMENT, COMMAND_OPTION]) {
    for (const match of value.matchAll(pattern)) {
      if (isReviewSecretKey(match[1])) return true;
    }
  }
  return false;
}

export function redactContextText(value: string): string {
  if (containsCredential(value)) return '[REDACTED]';
  if (!/%[\da-f]{2}/iu.test(value)) return value;
  try {
    return containsCredential(decodeURIComponent(value)) ? '[REDACTED]' : value;
  } catch {
    return '[REDACTED]';
  }
}

function field(max: number) {
  return z.string().max(max)
    .refine(value => !containsUnsafeDisplayUnicode(value) && !/\p{Cs}/u.test(value))
    .transform(value => value.normalize('NFC').trim())
    .pipe(z.string().min(1).max(max)).transform(redactContextText).optional();
}

const fields = z.strictObject({
  session_label: field(96),
  host_client: field(64),
  workspace: field(128),
  current_task: field(320),
  reason: field(256),
  impact: field(256),
  recent_step: field(256),
});

// Inspect own keys before any parser can ignore __proto__ or read an inherited
// property. Direct callers must supply the same plain data as a JSON client.
function isContextObject(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every(key =>
    Object.hasOwn(fields.shape, key) && typeof Object.getOwnPropertyDescriptor(value, key)?.value === 'string');
}

export const contextEnvelope = z.custom<z.input<typeof fields>>(isContextObject).pipe(fields).readonly();
export type ApprovalContextEnvelope = z.output<typeof contextEnvelope>;
export type AlertContextEnvelope = ApprovalContextEnvelope;

/** Project untrusted stored data without reflecting validation diagnostics. */
export function projectContext(value: unknown): { context?: ApprovalContextEnvelope } {
  if (value === undefined) return {};
  const parsed = contextEnvelope.safeParse(value);
  return parsed.success ? { context: parsed.data } : {};
}
