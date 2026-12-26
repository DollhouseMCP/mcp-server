import { definitionNameSpelling } from '../../../storage/ElementNameKeys.js';
import { IMPORT_WARNINGS } from '../../../security/reviewedImportRules.js';
import { ContentValidator } from '../../../security/contentValidator.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { credentialSpan } from '../../ui/portfolio-import-secrets.js';

export type ImportDisposition = 'allow' | 'needs_rename_confirm' | 'eligible_quarantine_override'
  | 'blocked_credential' | 'blocked_structure';

export interface ImportDiagnostic {
  readonly reference?: string;
  readonly stage: 'source' | 'structure' | 'policy' | 'identity' | 'storage';
  readonly ruleId: string;
  readonly category: string;
  readonly detail: string;
  readonly fieldPath: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly disposition: ImportDisposition;
  readonly line?: number;
  readonly endLine?: number;
  readonly replacement?: { readonly codePoint: number; readonly text: string };
}

const ACTIVE_MARKUP = [
  /\b(?:href|src|action|formaction|xlink:href)\s*=\s*(?:["']\s*)?javascript\s*:/iu,
  /\]\(\s*(?:<\s*)?javascript\s*:/iu,
  /<\s*javascript\s*:/iu,
  /<\s*(?:script|iframe|object|embed|svg|math|form)\b/iu,
  /<[^>\n]{0,1000}\son[a-z]+\s*=/iu,
];
const SYNTHETIC_TOKEN = /\bghp_EXAMPLE_TOKEN\b/u;

export function diagnostic(
  ruleId: string, category: string, detail: string, fieldPath: string,
  stage: ImportDiagnostic['stage'] = 'structure',
  disposition: ImportDisposition = 'blocked_structure', line?: number,
): ImportDiagnostic {
  const needsConfirmation = disposition === 'eligible_quarantine_override' || disposition === 'needs_rename_confirm';
  let severity: ImportDiagnostic['severity'] = needsConfirmation ? 'warning' : 'error';
  if (disposition === 'allow') severity = 'info';
  return { stage, ruleId, category, detail, fieldPath, severity, disposition, ...(line === undefined ? {} : { line }) };
}

interface TextField { fieldPath: string; text: string; owner?: Record<string, unknown> }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function* textFields(value: unknown, fieldPath = '', includeAssignments = false): Generator<TextField> {
  if (typeof value === 'string') yield { fieldPath, text: value };
  else if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      yield* textFields(child, `${fieldPath}[${index}]`, includeAssignments);
    }
  } else if (isRecord(value)) yield* objectTextFields(value, fieldPath, includeAssignments);
}

function* objectTextFields(value: Record<string, unknown>, fieldPath: string, includeAssignments: boolean): Generator<TextField> {
  for (const [key, child] of Object.entries(value)) {
    // Key text is scanned too. Only known schema keys are returned in paths.
    const path = KNOWN_KEYS.has(key) ? [fieldPath, key].filter(Boolean).join('.') : fieldPath || 'item';
    yield { fieldPath: path, text: key };
    if (typeof child === 'string') yield {fieldPath: path, text: child, owner: value};
    else yield* textFields(child, path, includeAssignments);
    if (includeAssignments && typeof child === 'string') {
      yield { fieldPath: path, text: `${key}: ${child}` };
    }
  }
}

const KNOWN_KEYS = new Set([
  'name', 'display_name', 'displayName', 'metadata', 'description', 'instructions', 'content',
  'entries', 'tags', 'goal', 'extensions', 'type',
]);

export function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split(/\r\n|\n|\r/u).length;
}

export function inspectImportCredentials(value: unknown): ImportDiagnostic | undefined {
  for (const { fieldPath, text } of textFields(value, '', true)) {
    const match = credentialSpan(text.normalize('NFKC'));
    if (match) return diagnostic('plausible_credential', 'Credentials',
      'A possible credential is masked. Remove or redact it and preview the edited definition again.',
      fieldPath, 'policy', 'blocked_credential', lineAt(text, match.start));
  }
  return undefined;
}

type ImportSource = 'definition' | 'decoded-content';

function isDefinitionField(value: unknown, field: TextField, source: ImportSource): boolean {
  if (source !== 'definition' || !isRecord(value)) return false;
  if (field.fieldPath === 'name' || field.fieldPath === 'displayName') return field.owner === value;
  // Diagnostic paths omit unknown keys. Check the actual parent so a nested
  // field such as metadata.extra.name cannot inherit the name exception.
  return field.fieldPath === 'metadata.name' && field.owner === value.metadata
    && (field.text === value.name || field.text === value.displayName);
}

export function inspectImportUnicode(value: unknown, source: ImportSource = 'definition'): ImportDiagnostic | undefined {
  for (const field of textFields(value)) {
    const {fieldPath, text} = field;
    const checkedName = isDefinitionField(value, field, source) && definitionNameSpelling(text) !== undefined;
    const match = UnicodeValidator.firstConfusable(text, checkedName);
    if (!match) continue;
    const code = match.character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    return { ...diagnostic('unicode_confusable', 'Unicode',
      `Replace the confusable U+${code} with “${match.replacement}” if that is the intended spelling, then preview again.`,
      fieldPath, 'structure', 'blocked_structure', lineAt(text, match.offset)),
    replacement: { codePoint: match.character.codePointAt(0)!, text: match.replacement } };
  }
  return undefined;
}

function policyDiagnostic({ description, offset }: { description: string; offset: number },
  { fieldPath, text }: TextField): ImportDiagnostic {
  const doc = IMPORT_WARNINGS.get(description);
  const ruleId = doc?.[0] ?? description.toLowerCase().replaceAll(/[^a-z]+/gu, '_');
  const detail = doc?.[1] ?? `The content matched the ${description.toLowerCase()} rule. Remove or rewrite the flagged text.`;
  return diagnostic(ruleId, 'Content policy', detail, fieldPath, 'policy',
    doc ? 'eligible_quarantine_override' : 'blocked_structure', lineAt(text, offset));
}

function inspectPolicyField(field: TextField): ImportDiagnostic[] {
  const text = field.text.normalize('NFKC');
  const results = ContentValidator.locateInjectionRules(text).map(match => policyDiagnostic(match, field));
  const markupOffset = Math.min(...ACTIVE_MARKUP.map(pattern => pattern.exec(text)?.index ?? Infinity));
  if (Number.isFinite(markupOffset)) results.push(diagnostic('active_markup', 'Content policy',
    'Remove active HTML or an executable link before importing.', field.fieldPath,
    'policy', 'blocked_structure', lineAt(text, markupOffset)));
  const synthetic = SYNTHETIC_TOKEN.exec(text);
  if (synthetic) results.push(diagnostic('synthetic_token_reference', 'Content policy',
    'The text contains the reserved example-token placeholder.', field.fieldPath,
    'policy', 'eligible_quarantine_override', lineAt(text, synthetic.index)));
  return results;
}

export function inspectImportPolicy(value: unknown): ImportDiagnostic[] {
  const results = new Map<string, ImportDiagnostic>();
  for (const field of textFields(value)) {
    if (!field.text || !field.fieldPath) continue;
    for (const finding of inspectPolicyField(field)) {
      if (!results.has(finding.ruleId)) results.set(finding.ruleId, finding);
    }
  }
  return [...results.values()];
}
