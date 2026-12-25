import { displayName, displayRefusal } from '../services/validation/definitionDisplay.js';
import type { ElementType } from '../portfolio/types.js';
import { ElementMissingError, ElementReadError, clientReadFailureReason, formatReadFailures } from '../elements/base/ElementReadError.js';

import { DefinitionIdentityChangeError } from '../elements/base/DefinitionIdentityChangeError.js';

export type PullMutation = 'add' | 'update' | 'delete';
export interface PullCommittedElement { readonly type: ElementType; readonly name: string }
export type PullCommittedActions = Record<PullMutation, readonly PullCommittedElement[]>;
export interface PullProgress {
  readonly committed: Readonly<PullCommittedActions>;
  readonly notices: readonly string[];
}
export interface PullFailedAction extends PullCommittedElement {
  readonly operation: PullMutation;
  readonly refused?: boolean;
  readonly reason: string;
}
type PullFailure = {stage: 'action'; action: PullFailedAction}
  | {stage: 'readback'; action: PullFailedAction}
  | {stage: 'finalize'; reason: string};

/** A stopped bound pull, with confirmed earlier writes and the original failure preserved. */
export class PortfolioPullAbortedError extends Error implements PullProgress {
  override readonly name = 'PortfolioPullAbortedError';
  readonly code = 'EPORTFOLIOPULLABORTED';
  readonly committed: Readonly<PullCommittedActions>;
  readonly counts: Readonly<Record<PullMutation, number>>;
  readonly notices: readonly string[];
  readonly stage: PullFailure['stage'];
  declare readonly failedAction?: Readonly<PullFailedAction>;

  constructor(committed: PullCommittedActions, notices: readonly string[], failure: PullFailure, cause: unknown) {
    const snapshot = snapshotPullProgress({committed, notices});
    const counts = Object.freeze({add: snapshot.committed.add.length, update: snapshot.committed.update.length, delete: snapshot.committed.delete.length});
    super(formatAbortedPull(snapshot, counts, failure), {cause});
    this.committed = snapshot.committed;
    this.counts = counts;
    this.notices = snapshot.notices;
    this.stage = failure.stage;
    if (failure.stage !== 'finalize') this.failedAction = Object.freeze({...failure.action});
  }
}

function snapshotPullProgress(progress: PullProgress): PullProgress {
  const copyElements = (elements: readonly PullCommittedElement[]) => Object.freeze(elements.map(element => Object.freeze({...element})));
  return Object.freeze({committed: Object.freeze({add: copyElements(progress.committed.add),
    update: copyElements(progress.committed.update), delete: copyElements(progress.committed.delete)}), notices: Object.freeze([...progress.notices])});
}

/** Keep progress internal to this completed response; no shared handler state or wire metadata. */
const completedPullProgress = Symbol('completedPullProgress');
export function carryCompletedPull<T extends object>(result: T, progress?: PullProgress): T {
  if (progress) Object.defineProperty(result, completedPullProgress, {value: snapshotPullProgress(progress)});
  return result;
}

export function pullResultFinalizationFailure(result: unknown, cause: unknown): unknown {
  const progress = result !== null && typeof result === 'object' && completedPullProgress in result
    ? result[completedPullProgress] as PullProgress : undefined;
  return pullFinalizationFailure(cause, progress);
}

export function pullFinalizationFailure(cause: unknown, progress?: PullProgress): unknown {
  if (cause instanceof PortfolioPullAbortedError || !progress
    || progress.committed.add.length + progress.committed.update.length + progress.committed.delete.length === 0) return cause;
  return new PortfolioPullAbortedError(progress.committed, progress.notices,
    {stage: 'finalize', reason: safePullFailureReason(cause, false)}, cause);
}

function formatAbortedPull(progress: PullProgress, counts: Record<PullMutation, number>, failure: PullFailure): string {
  const changed = counts.add + counts.update + counts.delete > 0;
  const rows = (['add', 'update', 'delete'] as const).map(operation => {
    const elements = progress.committed[operation].map(element => `  - ${element.type}/${displayName(element.name)}`);
    return [`Committed ${operation}: ${counts[operation]}`, ...elements].join('\n');
  });
  const detail = formatFailureDetail(failure, changed);
  return ['❌ **Portfolio Pull Aborted**', ...progress.notices, '**Confirmed committed actions:**', ...rows, ...detail].join('\n');
}

function formatFailureDetail(failure: PullFailure, changed: boolean): string[] {
  if (failure.stage === 'readback') return [
    `Committed ${failure.action.operation} ${failure.action.type}/${displayName(failure.action.name)}, but reading it back failed: ${failure.action.reason}. No later actions were run.`
  ];
  if (failure.stage === 'action' && failure.action.refused) return [
    `Failed ${failure.action.operation}: ${failure.action.type}/${displayName(failure.action.name)}: ${failure.action.reason}`,
    ...(changed ? ['⚠️ Portfolio was partially changed; the pull did not finish. Earlier changes remain committed.'] : []),
    'No later actions were run.',
  ];
  return failure.stage === 'action' ? [
    `Failed ${failure.action.operation}: ${failure.action.type}/${displayName(failure.action.name)}: ${failure.action.reason}`,
    `⚠️ Portfolio ${changed ? 'was' : 'may be'} partially changed; the pull did not finish. No later actions were run.`,
    'The failing action may also have changed storage; its outcome is not confirmed.'
  ] : ['All planned actions ran.', `Finalization failed (index rebuild or operation check): ${failure.reason}`,
    '⚠️ Portfolio changes were committed, but finalization failed and the pull did not finish.'];
}

const missingDefinitionDetail = ': ENOENT (requested file or element was not found)';

/** Preserve the existing optional diagnostic suffix for unbound per-record refusals. */
export function pullFailureDetail(error: unknown, confirmed = true): string {
  const refusal = displayRefusal(error);
  if (refusal) return ': ' + refusal.field + ' — ' + refusal.message + (confirmed ? ' This definition was not saved.' : '');
  if (error instanceof ElementMissingError) return missingDefinitionDetail;
  if (error instanceof ElementReadError) return ': ' + formatReadFailures(error).join('\n');
  if (error instanceof DefinitionIdentityChangeError) return `: EIDENTITYCHANGE (expected ${displayName(error.expectedName)}, received ${displayName(error.incomingName)})`;
  const failure = error as { code?: unknown; occupantName?: unknown } | null;
  const code = failure?.code;
  if (typeof code !== 'string' || !/^[A-Z0-9][A-Z0-9_]{0,63}$/.test(code)) return '';
  if (code === 'ENOENT') return missingDefinitionDetail;
  if (code === 'ECONTENTCONFLICT') return ': ECONTENTCONFLICT (element content or identity changed)';
  const occupant = failure?.occupantName;
  if (code === 'EEXIST' && typeof occupant === 'string') {
    return `: EEXIST (element '${displayName(occupant)}' already exists)`;
  }
  return `: ${code}`;
}


/** One client-safe reason for both action and finalization failures. */
export function safePullFailureReason(cause: unknown, writing = true, confirmed = true): string {
  if (!writing && displayRefusal(cause)) return 'Validation failed after publication';
  return pullFailureDetail(cause, confirmed).replace(/^: /, '') || clientReadFailureReason(cause);
}
