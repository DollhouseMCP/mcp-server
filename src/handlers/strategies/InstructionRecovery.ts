import type { BaseElement } from '../../elements/BaseElement.js';
import type { ElementManagerLookup } from '../../elements/ElementManagerLookup.js';
import type { Ensemble } from '../../elements/ensembles/Ensemble.js';
import type { EnsembleManager } from '../../elements/ensembles/EnsembleManager.js';
import type { EnsembleElement } from '../../elements/ensembles/types.js';
import { ElementType } from '../../portfolio/types.js';
import { ContentValidator, type ContentValidatorOptions } from '../../security/contentValidator.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { normalizeElementType, toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { visitSequentially } from '../../utils/visitSequentially.js';

/** Only the server supplies this scope, never a tool parameter or activation context. */
export interface InstructionOptions {
  readonly blockedTypes?: ReadonlySet<string>;
}

export interface RecoveryManifest {
  elements: Array<{ type: string; id: string; version: string }>;
  truncated: boolean;
}

const MAX_VISITS = 64;
const MAX_DEPTH = 3;
const MAX_INSTRUCTIONS = 8192;
const MAX_OUTPUT = 32768;
const TRUNCATED = '\n[Recovery truncated. Request a specific type or ensemble for more.]';

const ACTIVE_TYPES = [
  ElementType.ENSEMBLE, ElementType.PERSONA, ElementType.SKILL,
  ElementType.AGENT, ElementType.MEMORY, ElementType.TEMPLATE,
];

export function instructionsFor(element: BaseElement): string {
  if (element.instructions?.trim()) return element.instructions;
  // Legacy personas used the body for directives. Templates can be body-only.
  // Never fall back to memory.content (entry data), agent state or reference material.
  if (element.type === ElementType.PERSONA || element.type === ElementType.TEMPLATE) return element.content;
  if (element.type === ElementType.AGENT && typeof element.extensions?.instructions === 'string') {
    return element.extensions.instructions;
  }
  return '';
}

function reportWithheld(type: ElementType, reason: 'policy' | 'element validation' | 'content validation') {
  // Names, instructions and validator diagnostics can contain private material.
  SecurityMonitor.logSecurityEvent({
    type: 'OPERATION_FAILED',
    severity: 'LOW',
    source: 'InstructionRecovery',
    details: `Withheld ${toSingularLabel(type)} instructions: ${reason}`,
  });
}

function validElement(element: BaseElement): boolean {
  const { valid } = element.validate();
  if (!valid) reportWithheld(element.type, 'element validation');
  return valid;
}

function formatInstructions(element: BaseElement): string {
  const instructions = instructionsFor(element);
  if (!instructions?.trim()) return element.type === ElementType.ENSEMBLE ? '' : ' [No instructions]';
  const context = toSingularLabel(element.type);
  const checked = ContentValidator.validateAndSanitize(instructions, {
    contentContext: context === 'ensemble' ? undefined : context as ContentValidatorOptions['contentContext'],
  });
  if (!checked.isValid || !checked.sanitizedContent) {
    reportWithheld(element.type, 'content validation');
    return ' [Instructions withheld: validation failed]';
  }
  const text = checked.sanitizedContent;
  const excerpt = text.slice(0, MAX_INSTRUCTIONS);
  // Quote every line, including embedded delimiters. Truncate only the payload.
  const quoted = excerpt.replaceAll(/\r\n?|[\n\u2028\u2029]/g, '\n│ ');
  const notice = excerpt.length < text.length ? '\n[Instructions truncated]' : '';
  return `\n┌── Instructions\n│ ${quoted}\n└── End instructions${notice}`;
}

/** A single read owns the traversal budget, including failures and repeated references. */
export class InstructionRecovery {
  private readonly seen = new Set<string>();
  private manifest?: RecoveryManifest['elements'];
  private readonly checks: Array<() => boolean> = [];
  private remaining = MAX_VISITS;
  private text = '';
  private truncated = false;

  constructor(
    private readonly lookup: ElementManagerLookup,
    private readonly ensembles: EnsembleManager,
    private readonly options: InstructionOptions = {},
  ) {}

  async expand(ensemble: Ensemble, activeOnly: boolean): Promise<string> {
    await this.render(ensemble, activeOnly, []);
    return this.result();
  }

  /** Use the same active-only traversal without rendering any authored text.
   * Recheck membership after the last await, including prepared templates. */
  async activeManifest(templates: () => readonly { name: string }[]): Promise<RecoveryManifest> {
    this.manifest = [];
    const initial = templates();
    await this.active(undefined, initial);
    const currentTemplates = new Set(templates());
    if (!this.checks.every(current => current()) || initial.slice(0, MAX_VISITS).some(entry => !currentTemplates.has(entry))) {
      throw new Error('Recovery membership changed');
    }
    return { elements: this.manifest, truncated: this.truncated };
  }

  private unavailable(message: string): void {
    if (this.manifest) throw new Error('Active instructions unavailable');
    this.append(message);
  }

  async active(filter: ElementType | undefined, templates: readonly { name: string }[]): Promise<string> {
    await visitSequentially((filter ? [filter] : ACTIVE_TYPES).values(), async type => {
      if (this.truncated || this.blocked(type)) return;
      try {
        if (type === ElementType.TEMPLATE) {
          await this.visit(templates, entry => this.resolve(type, entry.name, []));
          // Prepared templates have no live activation set. Unfiltered reads already
          // visited them through their ensembles.
          if (filter && !this.blocked(ElementType.ENSEMBLE)) await this.activeDefinitions(ElementType.ENSEMBLE, true);
        } else {
          await this.activeDefinitions(type, false);
        }
      } catch {
        this.unavailable(`[${type}] Listing unavailable`);
      }
    });
    return this.result() || 'No active elements found.';
  }

  private blocked(type: ElementType): boolean {
    if (!this.options.blockedTypes?.has(toSingularLabel(type))) return false;
    reportWithheld(type, 'policy');
    this.append(`[${type}] Instructions withheld by element policy.`);
    return true;
  }

  private async activeDefinitions(type: ElementType, templatesOnly: boolean): Promise<void> {
    const report = await this.lookup.managerFor(type).getActiveReferenceReport();
    if (!report.complete) this.unavailable(`[${type}] Listing incomplete: ${report.failures.length} unreadable.`);
    await this.visit<BaseElement>(report.items, async element => {
      if (element.type !== type) return this.unavailable(`[${type}] Type mismatch`);
      if (templatesOnly) {
        if (validElement(element)) await this.members(element as Ensemble, true, [], true);
      } else {
        await this.render(element, true, []);
      }
    });
  }

  private async visit<T>(items: readonly T[], read: (item: T) => Promise<void>): Promise<void> {
    const batch = items.slice(0, this.remaining);
    await visitSequentially(batch.values(), async item => {
      if (this.truncated || this.remaining === 0) {
        this.truncated = true;
        return;
      }
      this.remaining--;
      await read(item);
    });
    if (batch.length < items.length) this.truncated = true;
  }

  private async members(ensemble: Ensemble, activeOnly: boolean, path: string[], templatesOnly = false): Promise<void> {
    const members = ensemble.metadata.elements;
    const selected = templatesOnly ? members.filter(m => normalizeElementType(m.element_type) === ElementType.TEMPLATE) : members;
    await this.visit(selected, async (member: EnsembleElement) => {
      const type = normalizeElementType(member.element_type);
      if (!type) return this.unavailable('[Member unavailable: unknown type]');
      if (this.blocked(type)) return;
      if (type === ElementType.ENSEMBLE && path.length > MAX_DEPTH) {
        return this.append(`ensemble: ${member.element_name} [Nesting depth limit]`);
      }
      await this.resolve(type, member.element_name, path, activeOnly ? ensemble : undefined);
    });
  }

  private async resolve(type: ElementType, name: string, path: string[], activeParent?: Ensemble): Promise<void> {
    const label = `${toSingularLabel(type)}: ${name}`;
    try {
      const manager = this.lookup.managerFor(type);
      const element: BaseElement | undefined = await manager.resolveForEnsemble(name);
      if (!element) return this.unavailable(`${label} [Missing]`);
      if (element.type !== type) return this.unavailable(`${label} [Type mismatch]`);
      if (activeParent && !this.activeMember(activeParent, element)) return this.append(`${label} [Not active]`);
      await this.render(element, !!activeParent, path);
    } catch {
      // Storage and validation errors may contain private paths or rejected text.
      this.unavailable(`${label} [Unavailable]`);
    }
  }

  private activeMember(parent: Ensemble, element: BaseElement): boolean {
    const manager = this.lookup.managerFor(element.type);
    if (element.type !== ElementType.TEMPLATE) return manager.isActivationKeyActive(manager.activationKeyOf(element));
    const reference = manager.activationReferenceOf(element);
    const prepared = () => this.ensembles.hasPreparedTemplate(parent, reference);
    if (!prepared()) return false;
    if (this.manifest) this.checks.push(prepared);
    return true;
  }

  private async render(element: BaseElement, activeOnly: boolean, path: string[]): Promise<void> {
    const label = `${toSingularLabel(element.type)}: ${element.metadata.name}`;
    try {
      const key = JSON.stringify([element.type, this.lookup.managerFor(element.type).storageReferenceOf(element)]);
      if (path.includes(key)) return this.append(`${label} [Cycle skipped]`);
      if (this.seen.has(key)) return;
      if (!validElement(element)) return this.unavailable(`${label} [Validation failed]`);
      if (this.manifest) this.recordIdentity(element);
      else this.append(label + formatInstructions(element));
      this.seen.add(key);
      if (element.type === ElementType.ENSEMBLE && !this.truncated) {
        await this.members(element as Ensemble, activeOnly, [...path, key]);
      }
    } catch {
      this.unavailable(`${label} [Unavailable]`);
    }
  }

  private recordIdentity(element: BaseElement): void {
    const { id, version, type } = element;
    this.manifest?.push({ id, version, type: toSingularLabel(type) });
    if (type !== ElementType.TEMPLATE) {
      const manager = this.lookup.managerFor(type);
      const key = manager.activationKeyOf(element);
      this.checks.push(() => manager.isActivationKeyActive(key));
    }
  }

  private append(block: string): void {
    if (this.manifest) return;
    const next = this.text ? `\n\n${block}` : block;
    if (this.text.length + next.length + TRUNCATED.length > MAX_OUTPUT) this.truncated = true;
    if (!this.truncated) this.text += next;
  }

  private result(): string {
    return this.text + (this.truncated ? TRUNCATED : '');
  }
}
