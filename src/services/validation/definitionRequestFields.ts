import { contentRejectionIssue } from '../../security/contentRejection.js';
import { matchFrontmatterFrame, SecureYamlParser, type SecureParseOptions } from '../../security/secureYamlParser.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { refusedElementContent } from './ElementRequestValidationError.js';
import { requestRepresentations } from './requestTypeFields.js';

/** Parse structure without sanitizing away authored text before request checks see it. */
export function authoredDefinitionFields(content: string, memory: boolean, contentContext?: SecureParseOptions['contentContext']): Record<string, unknown>[] {
  try {
    // Preserve the loader's YAML attack checks and audit events, but keep the received scalars below.
    if (!memory) SecureYamlParser.parse(content, {validateFields: false, validateContent: true, contentContext});
    const frame = memory ? null : matchFrontmatterFrame(content);
    const parsed = SecureYamlParser.parseRawYaml(memory ? content : frame?.frontmatter ?? '{}', {
      maxSize: memory ? 1024 * 1024 : SECURITY_LIMITS.MAX_YAML_LENGTH,
      schema: 'json', contentPolicy: 'structure-only',
    });
    const root = asRecord(parsed);
    // Persona frontmatter uses null for explicitly blank instructions. Validate
    // the corresponding empty string without changing the source used for loading.
    if (contentContext === 'persona' && root.instructions === null) root.instructions = '';
    const nested = asRecord(root.metadata);
    const body = memory ? content : frame?.body ?? content;
    return requestRepresentations(root, nested, body.trim() ? {content: body} : {});
  } catch (cause) {
    const issue = contentRejectionIssue(cause);
    if (!issue) throw cause;
    throw refusedElementContent(issue);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
