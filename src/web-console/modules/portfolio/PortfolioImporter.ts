import { safeStorePath } from '../../../services/validation/definitionDisplay.js';
import { validationReference, validationUnavailable } from '../../../services/validation/ElementRequestValidationError.js';
import { isEntitlementDeniedError } from '../../../billing/EntitlementDeniedError.js';
import { withReviewedImportRules } from '../../../security/reviewedImportRules.js';
import { contentRejectionIssue } from '../../../security/contentRejection.js';
import { sanitizeInput } from '../../../security/InputValidator.js';
import { SECURITY_LIMITS } from '../../../security/constants.js';
import { diagnostic, inspectImportCredentials, isRecord, type ImportDiagnostic } from './PortfolioImportDiagnostics.js';
import { IMPORT_POLICY_VERSION, importItemDigest, type ImportAcknowledgment, type PortfolioImportAcknowledgments } from './PortfolioImportAcknowledgment.js';
import type { PortfolioImportQuarantine, QuarantinedImport } from './PortfolioImportQuarantine.js';
import { preflightImport } from './PortfolioImportPreflight.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import type { ElementRequestFailureReason } from '../../../services/validation/ElementRequestValidationError.js';
import type { ElementStorageUsage } from '../../../storage/ElementStorageUsageReporter.js';
import { portfolioFilenameStem } from '../../../utils/portfolioName.js';
import { visitSequentially } from '../../../utils/visitSequentially.js';
import type { ConsoleHandlerResult } from '../../platform/ConsolePlatformTypes.js';
import {
  canonicalizePortfolioElementName,
  PortfolioElementAlreadyExistsError,
  PortfolioElementRenameUnsupportedError,
  PortfolioElementRequestValidationError,
  PortfolioElementUnreadableError,
  PortfolioElementVersionConflictError,
  type ConsolePortfolioElementCreateInput,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementType,
  type IPortfolioElementStore,
  type PreparedPortfolioImport,
} from '../../stores/IPortfolioElementStore.js';
import { type PortfolioImportQuota, type ReadPortfolioImportQuota } from './PortfolioImportQuota.js';
import {
  importOptions, inspectImportStructure, normalizeImportMemory, parseImportElement, PORTFOLIO_IMPORT_MAX_ITEMS, validImportName,
  type ImportElement, type PortfolioImportRequest,
} from './PortfolioImportRequest.js';

const RENAME_PROBE_BUDGET = PORTFOLIO_IMPORT_MAX_ITEMS * 2;

export type PortfolioImportFailureReason = ElementRequestFailureReason
  | 'invalid_item_shape'
  | 'invalid_name'
  | 'missing_content'
  | 'invalid_metadata'
  | 'invalid_tags'
  | 'too_many_tags'
  | 'invalid_frontmatter'
  | 'invalid_memory_structure'
  | 'max_elements_reached'
  | 'max_storage_reached'
  | 'invalid_definition'
  | 'missing_description'
  | 'unicode_confusable'
  | 'plausible_credential';

const REQUEST_FAILURE_REASONS: ReadonlySet<ElementRequestFailureReason> = new Set([
  'name_changes_on_load', 'content_too_large', 'metadata_too_large', 'system_owned_entry_field', 'security_content_rejected',
]);

type Outcome = 'created' | 'updated' | 'skipped' | 'renamed' | 'quarantined' | 'invalid';
type ItemIdentity = Pick<ItemOutcome, 'index' | 'type'>;

export interface ImportConsentServices {
  readonly workspace: string;
  readonly acknowledgments: PortfolioImportAcknowledgments;
  readonly quarantine: PortfolioImportQuarantine;
}

type ItemOptions = ReturnType<typeof importOptions> & { readonly sourceDigest: string };

interface RenamePreview {
  readonly requested: string;
  readonly loaded: string;
  readonly canonical: string;
  readonly collision: boolean;
  readonly maxLength?: number;
  readonly change: 'truncated' | 'normalized';
}
type Limit = 'maxElements' | 'maxStorageBytes';

interface ItemOutcome {
  readonly index: number;
  readonly type?: ConsolePortfolioElementType;
  readonly outcome: Outcome;
  readonly code?: string;
  readonly reason?: PortfolioImportFailureReason;
  readonly limit?: Limit;
  readonly stage?: 'preflight' | 'storage';
  readonly renamed_to?: string;
  readonly diagnostics?: readonly ImportDiagnostic[];
  readonly acknowledgment?: string;
  readonly trust_acknowledgment?: string;
  readonly rename_preview?: RenamePreview;
}

interface PlannedWrite {
  readonly item: ItemOutcome;
  readonly prepared: PreparedPortfolioImport;
  readonly existing: ConsolePortfolioElementDetailRecord | null;
}

export async function importPortfolio(
  store: IPortfolioElementStore,
  userId: string,
  request: PortfolioImportRequest,
  now: Date,
  readQuota: ReadPortfolioImportQuota,
  consent?: ImportConsentServices,
): Promise<ConsoleHandlerResult> {
  const quota = await readQuota(userId);
  const importer = new PortfolioImporter(store, userId, request, now, quota, consent);
  try {
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: await importer.run() };
  } catch {
    importer.audit('failed');
    // Storage and validation exceptions may contain submitted data.
    throw new Error('Portfolio import could not be completed.');
  }
}

class PortfolioImporter {
  private readonly outcomes: ItemOutcome[] = [];
  private readonly writes: PlannedWrite[] = [];
  private readonly pendingQuarantine: { item: ItemOutcome; record: QuarantinedImport }[] = [];
  private readonly trusted = new Map<number, ImportAcknowledgment>();
  private readonly previewTargets = new Set<string>();
  private readonly reserved = new Set<string>();
  private readonly found = new Map<string, ConsolePortfolioElementDetailRecord | null>();
  private readonly renameSuffixes = new Map<string, number>();
  private renameProbes = 0;
  private readonly delta = { elementCount: 0, storageBytes: 0 };

  constructor(
    private readonly store: IPortfolioElementStore,
    private readonly userId: string,
    private readonly request: PortfolioImportRequest,
    private readonly now: Date,
    private readonly quota: PortfolioImportQuota | null,
    private readonly consent?: ImportConsentServices,
  ) {}

  async run() {
    await visitSequentially(this.request.items.entries(), ([index, value]) => this.plan(index, value));
    if (this.request.mode === 'commit') {
      this.delta.elementCount = 0;
      this.delta.storageBytes = 0;
      await visitSequentially(this.writes.values(), write => this.commit(write));
      await visitSequentially(this.pendingQuarantine.values(), write => this.commitQuarantine(write));
    }
    const totals = countOutcomes(this.outcomes);
    this.audit(totals.invalid > 0 ? 'partial' : 'completed');
    return {
      mode: this.request.mode,
      onConflict: this.request.onConflict,
      totals,
      quota: {
        basis: this.request.mode === 'dry_run' ? 'estimated' : 'actual',
        before: this.quota?.usage ?? null,
        delta: this.delta,
        after: this.quota ? this.projectUsage(0, 0) : null,
        limits: { maxElements: this.quota?.maxElements ?? null, maxStorageBytes: this.quota?.maxStorageBytes ?? null },
      },
      items: this.outcomes.map(withOutcomeDiagnostic),
    };
  }

  audit(outcome: 'completed' | 'partial' | 'failed'): void {
    const types: Partial<Record<ConsolePortfolioElementType, number>> = {};
    for (const item of this.outcomes) {
      if (item.type) types[item.type] = (types[item.type] ?? 0) + 1;
    }
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_IMPORT_PROCESSED',
      severity: 'LOW',
      source: 'web-console.portfolio-import',
      details: 'Portfolio import processed',
      additionalData: {
        mode: this.request.mode, outcome, total: this.request.items.length, totals: countOutcomes(this.outcomes), types,
      },
    });
  }

  private async plan(index: number, value: unknown): Promise<void> {
    const item = { index };
    const credential = inspectImportCredentials(withoutAcknowledgment(value));
    if (credential) return this.reject(item, 'plausible_credential', [credential]);
    const element = parseImportElement(value, this.request.portable, this.now);
    if (typeof element === 'string') {
      return this.reject(item, element, [diagnostic(element, 'Request shape',
        'Check the element type, name, metadata, content, and tags in the import definition.', 'item')], 'invalid_item');
    }
    const identified = { ...item, type: element.type };
    try {
      await this.planElement(identified, element, { ...importOptions(value), sourceDigest: digestSubmittedItem(value) });
    } catch (error) {
      this.outcomes.push(itemFailure(identified, error));
    }
  }

  private async planElement(item: ItemIdentity, element: ImportElement, options: ItemOptions): Promise<void> {
    const findings = preflightImport(element, this.request.portable, options.rawNote === true);
    const hard = findings.find(finding => finding.severity === 'error');
    if (hard) return this.reject(item, legacyReason(hard.ruleId), findings);

    if (!options.rawNote) element = normalizeImportMemory(element, this.request.portable);
    if (options.proposedName) return this.planProposedName(item, element, findings, options, options.proposedName);

    const projected = options.rawNote ? undefined : memoryLoadedName(element);
    if (projected && (this.request.mode === 'dry_run' || projected !== options.acceptedName)) {
      return this.previewName(item, element, projected, findings, options);
    }
    const accepted = projected ? renamedElement(element, projected, this.request.portable)
      : await this.acceptOtherName(item, element, options.acceptedName);
    if (!accepted) return;
    if (findings.length) return this.planReview(item, accepted, findings, options);
    if (options.acknowledgment || options.trust) return this.rejectConsent(item);
    await this.planValidatedWrite(item, accepted, options);
  }

  private async planProposedName(item: ItemIdentity, element: ImportElement, findings: ImportDiagnostic[],
    options: ItemOptions, name: string): Promise<void> {
    const renamed = renamedElement(element, name, this.request.portable);
    const revised = preflightImport(renamed, this.request.portable, false);
    const hard = revised.find(finding => finding.severity === 'error');
    if (hard) return this.reject(item, legacyReason(hard.ruleId), revised);
    const target = nameKey(element.type, name);
    if (sanitizeInput(name, SECURITY_LIMITS.MAX_NAME_LENGTH) !== name) {
      return this.rejectProposedName(item, 'Choose a name the portfolio can save as entered.');
    }
    if (this.reserved.has(target) || this.previewTargets.has(target) || await this.lookup(element.type, name)) {
      return this.rejectProposedName(item, 'This name is already in use. Choose a different name.');
    }
    const warnings = [...new Map([...findings, ...revised].map(finding => [finding.ruleId, finding])).values()];
    if (warnings.length) {
      this.previewTargets.add(target);
      return this.planReview(item, renamed, warnings, options);
    }
    if (options.acknowledgment || options.trust) return this.rejectConsent(item);
    // An edited destination is create-only, even when the batch allows overwrites.
    await this.prepare({ ...item, outcome: 'created' }, { ...renamed, userId: this.userId, now: this.now }, null);
  }

  private rejectProposedName(item: ItemIdentity, detail: string): void {
    this.reject(item, 'invalid_name', [diagnostic('proposed_name_unavailable', 'Name', detail, 'name')]);
  }

  private async planValidatedWrite(item: ItemIdentity, element: ImportElement, options: ItemOptions): Promise<void> {
    const [issue] = preflightImport(element, this.request.portable, false);
    if (issue) return this.reject(item, legacyReason(issue.ruleId), [issue]);
    try {
      await this.planWrite(item, { ...element, userId: this.userId, now: this.now });
    } catch (error) {
      const loaded = loadedNameFrom(error);
      if (!loaded || options.acceptedName) throw error;
      await this.previewName(item, element, loaded, [], options);
    }
  }

  private acceptOtherName(item: ItemIdentity, element: ImportElement, accepted: string | undefined): Promise<ImportElement | undefined> {
    return accepted ? this.verifyOtherName(item, element, accepted) : Promise.resolve(element);
  }

  private async verifyOtherName(item: ItemIdentity, element: ImportElement, accepted: string): Promise<ImportElement | undefined> {
    if (this.request.mode !== 'commit' || !this.store.prepareImport) return element;
    const input = { ...element, userId: this.userId, now: this.now };
    try {
      // Ask the real detached loader to reproduce the offered name.
      await this.store.prepareImport(input, null, this.request.portable);
    } catch (error) {
      if (loadedNameFrom(error) === accepted) return renamedElement(element, accepted, this.request.portable);
      throw error;
    }
    this.reject(item, 'name_changes_on_load', [renameDiagnostic()]);
    return undefined;
  }

  private async previewName(item: ItemIdentity, element: ImportElement, loaded: string,
    findings: ImportDiagnostic[], options: ItemOptions): Promise<void> {
    if (!validImportName(loaded) || inspectImportCredentials(loaded)) {
      return this.reject(item, 'invalid_name', [diagnostic('invalid_name', 'Name', 'Choose a safe element name.', 'name')]);
    }
    if (this.request.mode === 'commit') return this.reject(item, 'name_changes_on_load', [renameDiagnostic()]);
    const requested = element.displayName ?? element.name;
    const target = nameKey(element.type, loaded);
    const collision = this.previewTargets.has(target) || this.reserved.has(target) || !!await this.lookup(element.type, loaded);
    this.previewTargets.add(target);
    const maxLength = element.type === 'memories' ? SECURITY_LIMITS.MAX_NAME_LENGTH : undefined;
    const supported = this.consent && !this.request.cleanOnly;
    const tokens = supported && findings.length
      ? await this.reviewTokens(renamedElement(element, loaded, this.request.portable), findings, options)
      : {};
    this.outcomes.push({
      ...item, outcome: 'invalid', code: 'invalid_definition', reason: 'name_changes_on_load',
      diagnostics: [renameDiagnostic(), ...(supported ? findings : findings.map(blockOverride))],
      ...tokens,
      rename_preview: {
        requested, loaded, canonical: canonicalizePortfolioElementName(loaded), collision, maxLength,
        change: maxLength !== undefined && requested.length > maxLength ? 'truncated' : 'normalized',
      },
    });
  }

  private consentBinding(element: ImportElement, findings: ImportDiagnostic[], options: ItemOptions) {
    const definition = importDefinition(element, options.rawNote === true);
    return { workspace: this.consent?.workspace ?? '', userId: this.userId,
      itemDigest: importItemDigest([this.request.portable, this.request.onConflict, options.sourceDigest, definition]), ruleIds: findings.map(finding => finding.ruleId) };
  }

  private async reviewTokens(element: ImportElement, findings: ImportDiagnostic[], options: ItemOptions) {
    const binding = this.consentBinding(element, findings, options);
    const signer = this.consent?.acknowledgments;
    const acknowledgment = signer?.issue(binding, this.now);
    if (!trustEligible(findings) || !await this.canPublish(element, binding.ruleIds)) return { acknowledgment };
    return { acknowledgment, trust_acknowledgment: signer?.issue({ ...binding, action: 'trust' }, this.now) };
  }

  // Quarantine remains available if the active store refuses the definition.
  private async canPublish(element: ImportElement, ruleIds: readonly string[]): Promise<boolean> {
    const input = { ...element, userId: this.userId, now: this.now };
    try {
      const existing = await this.lookup(element.type, element.displayName ?? element.name);
      const replace = this.request.onConflict === 'overwrite' ? existing : null;
      const prepared = this.store.prepareImport
        ? await withReviewedImportRules(ruleIds, () => this.store.prepareImport!(input, replace, this.request.portable))
        : prepareStoreWrite(this.store, input, replace);
      return !this.quotaLimit(replace ? 0 : 1, prepared.storageBytes - (replace ? storedBytes(replace) : 0));
    } catch {
      return false;
    } finally {
      this.store.assertOperationBinding?.();
    }
  }

  private async planReview(item: ItemIdentity, accepted: ImportElement,
    findings: ImportDiagnostic[], options: ItemOptions): Promise<void> {
    if (!this.consent || this.request.cleanOnly) {
      return this.reject(item, 'security_content_rejected', findings.map(blockOverride));
    }
    if (this.request.mode === 'dry_run') {
      const tokens = await this.reviewTokens(accepted, findings, options);
      this.outcomes.push({ ...item, outcome: 'invalid', reason: 'security_content_rejected', diagnostics: findings, ...tokens });
      return;
    }
    const binding = this.consentBinding(accepted, findings, options);
    if (options.trust) {
      const active = { ...binding, action: 'trust' as const };
      if (!trustEligible(findings) || !this.consent.acknowledgments.verify(options.trust, active, this.now)) {
        return this.rejectConsent(item, findings);
      }
      this.trusted.set(item.index, active);
      const input = { ...accepted, userId: this.userId, now: this.now };
      if (options.proposedName) return this.prepare({ ...item, outcome: 'created' }, input, null);
      return this.planWrite(item, input);
    }
    if (!this.consent.acknowledgments.verify(options.acknowledgment, binding, this.now)) return this.rejectConsent(item, findings);
    const definition = importDefinition(accepted, options.rawNote === true);
    const outcome: ItemOutcome = { ...item, outcome: 'quarantined', diagnostics: findings };
    this.pendingQuarantine.push({
      item: outcome, record: { digest: binding.itemDigest, definition, ruleIds: binding.ruleIds, createdAt: this.now },
    });
    this.outcomes.push(outcome);
  }

  private async commitQuarantine({ item, record }: { item: ItemOutcome; record: QuarantinedImport }): Promise<void> {
    const saved = await this.consent?.quarantine.save(this.userId, record, () => this.store.assertOperationBinding?.());
    if (saved) {
      SecurityMonitor.logSecurityEvent({
        type: 'PORTFOLIO_IMPORT_PROCESSED', severity: 'LOW', source: 'web-console.portfolio-import.quarantine',
        details: 'User acknowledged a quarantine-only import',
        additionalData: { disposition: 'quarantined', itemDigest: record.digest,
          policyVersion: IMPORT_POLICY_VERSION, ruleIds: record.ruleIds },
      });
    } else {
      this.outcomes[item.index] = { ...item, outcome: 'invalid', code: 'quarantine_full', diagnostics: [
        diagnostic('quarantine_full', 'Quarantine limit', 'Discard older quarantined records and preview the import again.',
          'item', 'storage'),
      ] };
    }
  }

  private rejectConsent(item: ItemIdentity, findings: ImportDiagnostic[] = []): void {
    this.reject(item, 'security_content_rejected', [...findings, diagnostic('acknowledgment_required', 'Import consent',
      'Preview again and confirm the action for this exact item. The previous confirmation is missing, expired, or no longer matches.',
      'item', 'policy')]);
  }

  private reject(item: ItemIdentity, reason: PortfolioImportFailureReason, diagnostics: readonly ImportDiagnostic[],
    code = 'invalid_definition'): void {
    this.outcomes.push({ ...item, outcome: 'invalid', code, reason, diagnostics });
  }

  private async planWrite(item: Pick<ItemOutcome, 'index' | 'type'>, input: ConsolePortfolioElementCreateInput): Promise<void> {
    const name = input.displayName ?? input.name;
    const existing = await this.lookup(input.type, name);
    const reserved = this.reserved.has(nameKey(input.type, name));
    if (!existing && !reserved) {
      await this.prepare({ ...item, outcome: 'created' }, input, null);
    } else if (this.request.onConflict === 'rename') {
      const renamed = await this.rename(input.type, name);
      await this.prepare({ ...item, outcome: 'renamed', renamed_to: renamed },
        { ...input, name: renamed, displayName: renamed }, null);
    } else if (existing && !reserved && this.request.onConflict === 'overwrite') {
      await this.prepare({ ...item, outcome: 'updated' }, input, existing);
    } else {
      this.outcomes.push({ ...item, outcome: 'skipped', code: reserved ? 'duplicate_item' : 'already_exists' });
    }
  }

  private async lookup(type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null> {
    const key = nameKey(type, name);
    if (!this.found.has(key)) this.found.set(key, await this.readExisting(type, name));
    return this.found.get(key) ?? null;
  }

  private async readExisting(type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null> {
    const canonicalName = canonicalizePortfolioElementName(name);
    const record = this.store.findImportTarget
      ? await this.store.findImportTarget(this.userId, type, name)
      : await this.store.findByName(this.userId, type, canonicalName);
    this.store.assertOperationBinding?.();
    return record;
  }

  private async rename(type: ConsolePortfolioElementType, name: string): Promise<string> {
    const max = type === 'memories' ? SECURITY_LIMITS.MAX_NAME_LENGTH - 15 : 185;
    const base = name.slice(0, max).trimEnd();
    const key = nameKey(type, base);
    let suffix = this.renameSuffixes.get(key) ?? 2;
    while (this.renameProbes < RENAME_PROBE_BUDGET) {
      this.renameProbes += 1;
      const candidate = `${base}-import-${suffix++}`;
      if (this.reserved.has(nameKey(type, candidate)) || await this.readExisting(type, candidate)) continue;
      this.renameSuffixes.set(key, suffix);
      return candidate;
    }
    throw new PortfolioElementAlreadyExistsError();
  }

  private async prepare(item: ItemOutcome, input: ConsolePortfolioElementCreateInput,
    existing: ConsolePortfolioElementDetailRecord | null): Promise<void> {
    const prepare = () => this.store.prepareImport
      ? this.store.prepareImport(input, existing, this.request.portable)
      : Promise.resolve(prepareStoreWrite(this.store, input, existing));
    const approval = this.trusted.get(item.index);
    const prepared = await (approval ? withReviewedImportRules(approval.ruleIds, prepare) : prepare());
    this.store.assertOperationBinding?.();
    const elements = existing ? 0 : 1;
    const bytes = prepared.storageBytes - (existing ? storedBytes(existing) : 0);
    const limit = this.quotaLimit(elements, bytes);
    if (limit) {
      this.outcomes.push(quotaFailure(item, limit, 'preflight'));
      return;
    }
    this.reserved.add(nameKey(input.type, input.displayName ?? input.name));
    this.writes.push({ item, prepared, existing });
    this.outcomes.push(item);
    this.addUsage(elements, bytes);
  }

  private async commit(write: PlannedWrite): Promise<void> {
    try {
      this.store.assertOperationBinding?.();
      const trust = this.trusted.get(write.item.index);
      const publish = () => write.prepared.publish();
      const record = await (trust ? withReviewedImportRules(trust.ruleIds, publish) : publish());
      this.store.assertOperationBinding?.();
      if (!record) throw new PortfolioElementVersionConflictError();
      if (trust) SecurityMonitor.logSecurityEvent({
        type: 'PORTFOLIO_IMPORT_PROCESSED', severity: 'LOW', source: 'web-console.portfolio-import.trust',
        details: 'Owner acknowledged warnings and imported into the active portfolio',
        additionalData: { disposition: 'trusted_as_is', itemDigest: trust.itemDigest,
          policyVersion: IMPORT_POLICY_VERSION, ruleIds: trust.ruleIds },
      });
      this.addUsage(write.existing ? 0 : 1, storedBytes(record) - (write.existing ? storedBytes(write.existing) : 0));
    } catch (error) {
      this.outcomes[write.item.index] = itemFailure(write.item, error);
    }
  }

  private quotaLimit(elements: number, bytes: number): Limit | null {
    if (!this.quota) return null;
    const projected = this.projectUsage(elements, bytes);
    if (elements > 0 && this.quota.maxElements !== null && projected.elementCount > this.quota.maxElements) return 'maxElements';
    if (bytes > 0 && projected.storageBytes > this.quota.maxStorageBytes) return 'maxStorageBytes';
    return null;
  }

  private projectUsage(elements: number, bytes: number): ElementStorageUsage {
    return {
      elementCount: Math.max(0, (this.quota?.usage.elementCount ?? 0) + this.delta.elementCount + elements),
      storageBytes: Math.max(0, (this.quota?.usage.storageBytes ?? 0) + this.delta.storageBytes + bytes),
    };
  }

  private addUsage(elements: number, bytes: number): void {
    this.delta.elementCount += elements;
    this.delta.storageBytes += bytes;
  }
}

function trustEligible(findings: readonly ImportDiagnostic[]): boolean {
  return findings.length > 0 && findings.every(finding => finding.stage === 'policy' &&
    finding.disposition === 'eligible_quarantine_override' && finding.severity === 'warning');
}

function prepareStoreWrite(store: IPortfolioElementStore, input: ConsolePortfolioElementCreateInput,
  existing: ConsolePortfolioElementDetailRecord | null): PreparedPortfolioImport {
  const writeIntent = input.writeIntent === 'import' ? undefined : input.writeIntent;
  return {
    storageBytes: storedBytes(input),
    publish: () => existing ? store.update({
      ...input, writeIntent,
      canonicalName: existing.canonicalName, expectedVersion: existing.version,
      expectedContentHash: existing.contentHash,
    }) : store.create({ ...input, writeIntent }),
  };
}

function storedBytes(record: Pick<ConsolePortfolioElementDetailRecord, 'metadata' | 'content' | 'storageBytes'>): number {
  return record.storageBytes ?? Buffer.byteLength(record.content, 'utf8') +
    Buffer.byteLength(JSON.stringify(record.metadata), 'utf8');
}

function nameKey(type: ConsolePortfolioElementType, name: string): string {
  // The filename stem gives selector-equivalent aliases one reservation.
  return `${type}/${portfolioFilenameStem(name)}`;
}

function countOutcomes(items: readonly ItemOutcome[]): Record<Outcome, number> {
  const totals = { created: 0, updated: 0, skipped: 0, renamed: 0, quarantined: 0, invalid: 0 };
  for (const item of items) totals[item.outcome] += 1;
  return totals;
}

function withOutcomeDiagnostic(item: ItemOutcome): ItemOutcome {
  if (item.diagnostics?.length) return item;
  if (item.outcome === 'invalid') {
    return { ...item, diagnostics: [diagnostic(item.code ?? 'write_refused', 'Storage',
      'Review the import result and resolve the portfolio conflict or plan limit before trying again.', 'item', 'storage')] };
  }
  const detail = item.outcome === 'skipped' ? 'The item was skipped under the selected conflict policy.'
    : 'The definition passed import validation.';
  return { ...item, diagnostics: [diagnostic(item.code ?? 'accepted', 'Import decision', detail, 'item', 'storage', 'allow')] };
}

function legacyReason(rule: string): PortfolioImportFailureReason {
  if (rule === 'yaml_syntax' || rule === 'unsafe_yaml') return 'invalid_memory_structure';
  if (rule === 'active_markup') return 'security_content_rejected';
  return STRUCTURE_REASONS.get(rule) ?? 'security_content_rejected';
}

const STRUCTURE_REASONS = new Map<string, PortfolioImportFailureReason>([
  ['invalid_name', 'invalid_name'], ['missing_content', 'missing_content'], ['content_too_large', 'content_too_large'],
  ['metadata_too_large', 'metadata_too_large'], ['invalid_metadata', 'invalid_metadata'], ['invalid_tags', 'invalid_tags'],
  ['too_many_tags', 'too_many_tags'], ['invalid_frontmatter', 'invalid_frontmatter'],
  ['invalid_memory_structure', 'invalid_memory_structure'], ['missing_description', 'missing_description'],
  ['unicode_confusable', 'unicode_confusable'], ['plausible_credential', 'plausible_credential'],
]);

function renameDiagnostic(): ImportDiagnostic {
  return diagnostic('name_changes_on_load', 'Loaded name',
    'Review the name produced by the element loader before accepting the destination.', 'name', 'identity', 'needs_rename_confirm');
}

function loadedNameFrom(error: unknown): string | undefined {
  if (!(error instanceof PortfolioElementRequestValidationError)) return undefined;
  return error.issues.find(issue => issue.reason === 'name_changes_on_load')?.loadedName;
}

function memoryLoadedName(element: ImportElement): string | undefined {
  if (element.type !== 'memories') return undefined;
  const requested = element.displayName ?? element.name;
  const loaded = sanitizeInput(requested, SECURITY_LIMITS.MAX_NAME_LENGTH);
  return loaded !== requested ? loaded : undefined;
}

function renamedElement(element: ImportElement, name: string, portable: boolean): ImportElement {
  const { data } = element.type === 'memories' ? inspectImportStructure(element, portable) : {};
  const content = isRecord(data?.metadata)
    ? JSON.stringify({ ...data, metadata: { ...data.metadata, name } })
    : element.content;
  return { ...element, content, name, displayName: name, metadata: { ...element.metadata, name } };
}

function withoutAcknowledgment(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const copy = { ...value };
  delete copy.acknowledgment;
  delete copy.trust_acknowledgment;
  return copy;
}

function digestSubmittedItem(value: unknown): string {
  const definition = withoutAcknowledgment(value) as Record<string, unknown>;
  delete definition.accepted_name;
  return importItemDigest(definition);
}

function importDefinition(element: ImportElement, rawNote: boolean) {
  const { type, name, displayName, metadata, content, tags } = element;
  return { type, name, display_name: displayName, metadata, content, tags, ...(rawNote ? { raw_note: true } : {}) };
}

function blockOverride(finding: ImportDiagnostic): ImportDiagnostic {
  return { ...finding, severity: 'error', disposition: 'blocked_structure' };
}

function requestFailureReason(error: PortfolioElementRequestValidationError): PortfolioImportFailureReason {
  const { reason } = error.issues.find(issue => issue.reason && REQUEST_FAILURE_REASONS.has(issue.reason)) ?? {};
  return reason ?? 'invalid_definition';
}

function quotaFailure(item: Pick<ItemOutcome, 'index' | 'type'>, limit: Limit, stage: ItemOutcome['stage']): ItemOutcome {
  const reason = limit === 'maxElements' ? 'max_elements_reached' : 'max_storage_reached';
  return { index: item.index, type: item.type, outcome: 'invalid', code: 'quota_exceeded', reason, limit, stage };
}

function itemFailure(item: Pick<ItemOutcome, 'index' | 'type'>, error: unknown): ItemOutcome {
  const base = { index: item.index, type: item.type, outcome: 'invalid' as const, reason: 'invalid_definition' as const };
  if (isEntitlementDeniedError(error)) {
    const detail = error.decision.payload.error;
    if (detail.limit !== null && detail.resource === 'elements') return quotaFailure(item, 'maxElements', 'storage');
    if (detail.limit !== null && detail.resource === 'storage_bytes') return quotaFailure(item, 'maxStorageBytes', 'storage');
    return { ...base, code: 'write_not_entitled' };
  }
  if (error instanceof PortfolioElementRequestValidationError) {
    const reason = requestFailureReason(error);
    return { ...base, code: 'invalid_definition', reason, diagnostics: storeDiagnostics(error, reason) };
  }
  const rejection = contentRejectionIssue(error);
  if (rejection) {
    const reason = rejection.reason ?? 'security_content_rejected';
    return { ...base, code: 'invalid_definition', reason, diagnostics: [diagnostic(reason, 'Definition validation',
      'Review the highlighted field and remove content that does not meet the element policy.', safeStorePath(rejection.path))] };
  }
  if (error instanceof PortfolioElementUnreadableError) return { ...base, code: 'existing_definition_unreadable' };
  if (isImportConflict(error)) return { ...base, code: 'conflict' };
  throw error;
}

function isImportConflict(error: unknown): boolean {
  return error instanceof PortfolioElementAlreadyExistsError ||
    error instanceof PortfolioElementVersionConflictError ||
    error instanceof PortfolioElementRenameUnsupportedError ||
    (error instanceof Error && ['EEXIST', 'ECONTENTCONFLICT', 'EHEADCONFLICT', 'ESTALE', 'ENOENT']
      .includes((error as NodeJS.ErrnoException).code ?? ''));
}

function storeDiagnostics(error: PortfolioElementRequestValidationError, reason: PortfolioImportFailureReason): ImportDiagnostic[] {
  const reference = validationReference(error);
  if (reference) {
    const field = safeStorePath(error.issues[0]?.path ?? '');
    return [{...diagnostic('invalid_definition', 'Validation unavailable', validationUnavailable, field), reference}];
  }
  return error.issues.slice(0, 10).map(issue => {
    const path = safeStorePath(issue.path);
    if (path === 'metadata.description' && /required|empty|missing/iu.test(issue.message)) {
      return diagnostic('missing_description', 'Required metadata', 'Add a short description for this item.', path);
    }
    if (path.endsWith('.validation') && issue.reason === 'definition_invalid') {
      return diagnostic(reason, 'Definition validation', 'Correct the variable validation pattern and preview again.', path);
    }
    const detail = reason === 'content_too_large' ? 'Reduce the size of the definition and preview again.'
      : 'Review this field against the element schema and content policy.';
    return diagnostic(reason, 'Definition validation', detail, path);
  });
}
