import { formatOperationCall } from '../utils/operationCall.js';
import { ElementType } from '../portfolio/types.js';
import { validateFilename, validatePath } from '../security/InputValidator.js';
import { CollectionPathInvalidError } from './CollectionErrors.js';

/** Path second-segment → element type, covering all six collection types. */
const COLLECTION_ELEMENT_TYPE_BY_SEGMENT: Readonly<Partial<Record<string, ElementType>>> = {
  personas: ElementType.PERSONA,
  skills: ElementType.SKILL,
  templates: ElementType.TEMPLATE,
  agents: ElementType.AGENT,
  memories: ElementType.MEMORY,
  ensembles: ElementType.ENSEMBLE,
};

export function resolveCollectionElementType(sanitizedPath: string): ElementType {
  const pathParts = sanitizedPath.split('/');
  if (pathParts.length < 3 || pathParts[0] !== 'library') {
    throw new CollectionPathInvalidError('Invalid collection path format. Expected: library/[element-type]/[element].[ext]');
  }
  const segment = pathParts[1];
  const elementType = Object.hasOwn(COLLECTION_ELEMENT_TYPE_BY_SEGMENT, segment)
    ? COLLECTION_ELEMENT_TYPE_BY_SEGMENT[segment]
    : undefined;
  if (!elementType) {
    throw new CollectionPathInvalidError(`Unknown element type: ${pathParts[1]}. Valid types: ${Object.keys(COLLECTION_ELEMENT_TYPE_BY_SEGMENT).join(', ')}`);
  }
  const isMemory = elementType === ElementType.MEMORY;
  const hasMemoryExtension = sanitizedPath.endsWith('.yaml') || sanitizedPath.endsWith('.yml');
  const hasMarkdownExtension = sanitizedPath.endsWith('.md');
  if (isMemory ? !hasMemoryExtension : !hasMarkdownExtension) {
    throw new CollectionPathInvalidError(`Invalid file type for ${pathParts[1]}. Expected ${isMemory ? '.yaml/.yml' : '.md'}.`);
  }
  return elementType;
}

export function isInstallableCollectionPath(path: string): boolean {
  try {
    const sanitizedPath = validatePath(path);
    resolveCollectionElementType(sanitizedPath);
    validateFilename(sanitizedPath.split('/').pop() ?? '');
    return true;
  } catch {
    // A failed hint check should leave the rest of the listing available.
    return false;
  }
}

export function collectionInstallHint(path: string): string {
  return isInstallableCollectionPath(path) ? formatOperationCall('install_collection_content', { path }) : '';
}
