import { MEMORY_CONSTANTS } from '../../../elements/memories/constants.js';
import { diagnostic, inspectImportCredentials, inspectImportPolicy, inspectImportUnicode, isRecord,
  type ImportDiagnostic } from './PortfolioImportDiagnostics.js';
import { inspectImportStructure, inspectUnsafeImportYaml, type ImportElement } from './PortfolioImportRequest.js';
import { validateElementPayload } from './PortfolioElementValidation.js';

export function preflightImport(element: ImportElement, portable: boolean, rawNote: boolean): ImportDiagnostic[] {
  const payload = validateElementPayload(element.type, element);
  const size = payload.find(issue => issue.code === 'too_large');
  if (size) return [diagnostic(`${size.path}_too_large`, 'Size limit', size.message, size.path)];
  if (element.type === 'memories' && !rawNote && Buffer.byteLength(element.content) > MEMORY_CONSTANTS.MAX_YAML_SIZE) {
    return [diagnostic('content_too_large', 'Size limit', 'Split the memory into definitions of at most 256 KiB.', 'content')];
  }
  const earlyBlock = inspectImportCredentials(element) ?? inspectImportUnicode(element);
  if (earlyBlock) return [earlyBlock];
  if (payload.length) return payload.map(issue => diagnostic(payloadRule(issue), 'Definition schema', issue.message, issue.path));
  if (rawNote) return inspectRawNote(element);

  return structuredFindings(element, portable);
}

function structuredFindings(element: ImportElement, portable: boolean): ImportDiagnostic[] {
  const { data, retainedFields, issue } = inspectImportStructure(element, portable);
  if (issue) return [issue];
  const authored = data ? { ...element, content: undefined } : element;
  const decoded = data ?? retainedFields;
  const decodedBlock = decoded && (inspectImportCredentials(decoded) ?? inspectImportUnicode(decoded, 'decoded-content'));
  if (decodedBlock) return [decodedBlock];
  const description = missingDescription(element.metadata) ?? missingNestedDescription(data);
  if (description) return [description];
  return [...new Map([
    ...inspectImportPolicy(authored), ...inspectImportPolicy(decoded),
  ].map(finding => [finding.ruleId, finding])).values()];
}

function missingDescription(metadata: Record<string, unknown>): ImportDiagnostic | undefined {
  const { description } = metadata;
  if (Object.hasOwn(metadata, 'description') && (typeof description !== 'string' || description.trim() === '')) {
    return diagnostic('missing_description', 'Required metadata', 'Add a short description for this item.',
      'metadata.description');
  }
  return undefined;
}

function missingNestedDescription(data: Record<string, unknown> | undefined): ImportDiagnostic | undefined {
  return isRecord(data?.metadata) ? missingDescription(data.metadata) : undefined;
}

function inspectRawNote(element: ImportElement): ImportDiagnostic[] {
  const unsafe = inspectUnsafeImportYaml(element.content);
  if (unsafe) return [unsafe];
  return [
    diagnostic('raw_note', 'Raw note', 'This source can be saved as inert text for private review.',
      'content', 'structure', 'eligible_quarantine_override'),
    ...inspectImportPolicy(element),
  ];
}

function payloadRule({ path, code }: ReturnType<typeof validateElementPayload>[number]): string {
  switch (path) {
    case 'name':
    case 'display_name': return 'invalid_name';
    case 'content': return 'missing_content';
    case 'metadata': return 'invalid_metadata';
    case 'tags': return code === 'too_many' ? 'too_many_tags' : 'invalid_tags';
    default: return path.startsWith('tags.') ? 'invalid_tags' : 'invalid_definition';
  }
}
