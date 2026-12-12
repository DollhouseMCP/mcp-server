import { ELEMENT_FILE_EXTENSIONS } from '../../storage/elementFileExtensions.js';
import type { ConsolePortfolioElementType } from '../stores/IPortfolioElementStore.js';

export interface StarterElementSpec {
  readonly elementType: ConsolePortfolioElementType;
  readonly name: string;
  readonly relativePath: string;
}

function bundled(elementType: ConsolePortfolioElementType, ...names: string[]): StarterElementSpec[] {
  return names.map(name => ({
    elementType,
    name,
    relativePath: `data/${elementType}/${name}${ELEMENT_FILE_EXTENSIONS[elementType]}`,
  }));
}

// Hosted signup selects a subset of the local bundle. Keep dependencies first.
export const DEFAULT_STARTER_ELEMENT_SPECS: readonly StarterElementSpec[] = Object.freeze([
  ...bundled('personas', 'dollhouse-expert', 'debug-detective', 'eli5-explainer', 'technical-analyst'),
  ...bundled('skills', 'code-review', 'research', 'data-analysis', 'research-to-elements', 'element-builder', 'ensemble-builder'),
  ...bundled('templates', 'meeting-notes', 'project-brief', 'research-summary'),
  ...bundled('memories', 'welcome-to-dollhouse-guide', 'workspace-preferences', 'project-notes'),
  ...bundled('agents', 'task-manager', 'research-assistant'),
  ...bundled('ensembles', 'welcome-to-the-dollhouse', 'everyday-workspace', 'engineering-workbench'),
]);

export const STARTER_ELEMENT_COUNT = DEFAULT_STARTER_ELEMENT_SPECS.length;
