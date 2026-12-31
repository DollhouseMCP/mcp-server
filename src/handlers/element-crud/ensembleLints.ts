import { sequentialActivationOrder } from '../../elements/ensembles/ensembleConfiguration.js';
import type { BaseElement } from '../../elements/BaseElement.js';
import type { EnsembleElement, EnsembleMetadata } from '../../elements/ensembles/types.js';
import { PersonaElement } from '../../persona/PersonaElement.js';
import { ElementType } from '../../portfolio/types.js';
import { escapeRegex } from '../../security/dosProtection.js';
import { normalizeElementType, toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { ElementCrudContext } from './types.js';
import { instructionsFor } from '../strategies/InstructionRecovery.js';

function hasPriorityInversion(metadata: EnsembleMetadata, members: EnsembleElement[]): boolean {
  if (metadata.activationStrategy !== 'sequential' || metadata.conflictResolution !== 'last-write') return false;
  const order = sequentialActivationOrder(members);
  const last = order.at(-1);
  return last !== undefined && order[0].priority > last.priority
    && order.every(({ priority }, index) =>
      Number.isFinite(priority) && (index === 0 || priority <= order[index - 1].priority));
}

function entrySkill(skills: EnsembleElement[], description: string): EnsembleElement | undefined {
  const entry = /\b(?:start with|begin with|starting skill|entry point|entry skill)\b/i.exec(description);
  if (!entry) return undefined;
  const clause = description.slice(entry.index + entry[0].length).split(/[,;!?\r\n]|\.(?!\w)/, 1)[0];
  let first: EnsembleElement | undefined;
  let earliest = clause.length;
  for (const skill of skills) {
    const literal = escapeRegex(skill.element_name);
    const index = clause.search(new RegExp(String.raw`(?<![\w-])${literal}(?![\w-])`, 'i'));
    if (index >= 0 && index < earliest) {
      first = skill;
      earliest = index;
    }
  }
  return first;
}

function priorityWarnings(members: EnsembleElement[], description: string): string[] {
  const warnings: string[] = [];
  const core = members.filter(m => m.role === 'core' || m.role === 'primary').sort((a, b) => a.priority - b.priority)[0];
  const support = members.find(m => m.role === 'support' && core && m.priority > core.priority);
  if (support) {
    warnings.push(`Support member '${support.element_name}' outranks core member '${core.element_name}'. Review their priorities.`);
  }

  const skills = members.filter(m => normalizeElementType(m.element_type) === ElementType.SKILL);
  const priorities = skills.map(skill => skill.priority).filter(Number.isFinite);
  const highest = priorities.length ? Math.max(...priorities) : undefined;
  const first = entrySkill(skills, description);
  if (first && Number.isFinite(first.priority) && highest !== undefined && first.priority < highest) {
    warnings.push(`Entry skill '${first.element_name}' has lower priority than another skill. Check the starting order.`);
  }
  return warnings;
}

function wiringWarnings(metadata: EnsembleMetadata, members: EnsembleElement[]): string[] {
  const warnings = priorityWarnings(members, metadata.description ?? '');
  if (hasPriorityInversion(metadata, members)) {
    warnings.push('Sequential activation with descending priorities and last-write risks priority inversion. Later, lower-priority members win conflicts. Use conflictResolution: priority.');
  }
  const personas = members.filter(m => normalizeElementType(m.element_type) === ElementType.PERSONA && m.activation === 'always');
  if (personas.length > 1) {
    warnings.push('Multiple always-active personas can conflict (' + personas.map(m => m.element_name).join(', ') +
      '). Use conditional activation or separate sessions.');
  }
  return warnings;
}

function missingInstructions(type: ElementType, element: BaseElement): boolean {
  if (type === ElementType.MEMORY || type === ElementType.ENSEMBLE) return false;
  // A runtime body fallback must not hide an explicitly empty frontmatter field.
  if (element instanceof PersonaElement && element.usesInstructionFallback) return true;
  const instructions = type === ElementType.PERSONA ? element.instructions : instructionsFor(element);
  return !instructions?.trim();
}

/** Inspect each direct reference once, without activation, recursive expansion or disclosing failure details. */
export async function inspectEnsemble(
  metadata: EnsembleMetadata, context: ElementCrudContext, strict: boolean, blockedTypes?: ReadonlySet<string>
) {
  const members = metadata.elements ?? [];
  const wiring = wiringWarnings(metadata, members);
  const errors: string[] = strict ? wiring : [];
  const warnings: string[] = strict ? [] : wiring;
  await visitSequentially(members.values(), async member => {
    const type = normalizeElementType(member.element_type);
    const label = `${member.element_type} '${member.element_name}'`;
    if (!type) {
      errors.push('Unknown member type for ' + label);
      return;
    }
    if (blockedTypes?.has(toSingularLabel(type))) {
      warnings.push('Scope policy prevents checking ' + label);
      return;
    }
    try {
      const manager = context.getManagerForType(type);
      if (!manager) {
        warnings.push('Portfolio unavailable for ' + label);
        return;
      }
      const element = await manager.findByName(member.element_name);
      if (!element) errors.push('Missing member ' + label);
      else if (missingInstructions(type, element)) {
        warnings.push('Empty instructions for ' + label);
      }
    } catch {
      errors.push('Could not resolve member ' + label + '. Check its definition and permissions.');
    }
  });
  return { errors, warnings };
}
