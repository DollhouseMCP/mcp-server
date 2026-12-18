/**
 * EnsembleActivationStrategy - Strategy for ensemble element activation
 *
 * Handles activation, deactivation, and status tracking for ensemble elements.
 * Ensembles coordinate multiple elements and require all managers for activation.
 */

import { InstructionRecovery, type InstructionOptions } from './InstructionRecovery.js';
import { ActivationLookupError } from './ActivationLookupError.js';
import type { Ensemble } from '../../elements/ensembles/Ensemble.js';
import { EnsembleManager } from '../../elements/ensembles/EnsembleManager.js';
import { BaseActivationStrategy } from './BaseActivationStrategy.js';
import { ElementActivationStrategy, MCPResponse } from './ElementActivationStrategy.js';
import type { ElementManagerLookup } from '../../elements/ElementManagerLookup.js';

export class EnsembleActivationStrategy extends BaseActivationStrategy implements ElementActivationStrategy {
  constructor(
    private readonly ensembleManager: EnsembleManager,
    private readonly managerLookup: ElementManagerLookup
  ) {
    super();
  }

  /**
   * Activate an ensemble with all its constituent elements
   * Extracted from ElementCRUDHandler.ts lines 281-345
   */
  async activate(name: string, _context?: Record<string, unknown>, instructions?: InstructionOptions): Promise<MCPResponse> {
    // Activate via manager (which handles name tracking)
    const activationResult = await this.ensembleManager.activateEnsemble(name, this.getManagers());
    try {
      if (activationResult.orchestrationError) throw activationResult.orchestrationError;

      if (!activationResult.success) {
        return this.createErrorResponse(activationResult.ensemble
          ? `❌ ${activationResult.message}` : `❌ Ensemble '${name}' not found`);
      }

      const ensemble = activationResult.ensemble!;

      const result = activationResult.activation!;

      const statusEmoji = result.success ? '✅' : '⚠️';
      const details = [
        `${statusEmoji} Ensemble '${ensemble.metadata.name}' activated`,
        ``,
        `**Strategy**: ${ensemble.metadata.activationStrategy}`,
        `**Activated**: ${result.activatedElements.length} elements`,
        `**Failed**: ${result.failedElements.length} elements`,
        `**Duration**: ${result.totalDuration}ms`,
      ];

      if (result.activatedElements.length > 0) {
        details.push(``, `**Active Elements**:`);
        result.activatedElements.forEach((elem: string) => {
          details.push(`  - ${elem}`);
        });
      }

      if (result.failedElements.length > 0) {
        details.push(``, `**Failed Elements**:`);
        result.failedElements.forEach((elem: string) => {
          const elementResult = result.elementResults.find((r: any) => r.elementName === elem && !r.success);
          const errorMsg = elementResult?.error?.message || 'Unknown error';
          details.push(`  - ${elem}: ${errorMsg}`);
        });
      }

      // Issue #642: Fail-safe warning for CLI restrictions
      const restrictionWarning = this.formatRestrictionWarning(ensemble.metadata as unknown as Record<string, unknown>);
      if (restrictionWarning) {
        details.push(restrictionWarning);
      }

      const gatekeeperWarning = this.formatGatekeeperValidityWarning(ensemble.metadata as unknown as Record<string, unknown>);
      if (gatekeeperWarning) {
        details.push(gatekeeperWarning);
      }

      if (activationResult.notices?.length) details.push('', ...activationResult.notices);
      if (instructions) {
        details.push('', await this.recoverInstructions(ensemble, true, instructions));
      }

      return {
        content: [{
          type: "text",
          text: details.join('\n')
        }],
        // The ensemble is active even when individual members fail.
        activationTarget: ensemble,
        activationRecord: { name, filename: undefined, identity: undefined },
      };
    } catch (activationError) {
      return {
        content: [{
          type: "text",
          text: [`❌ Failed to activate ensemble: ${activationError instanceof Error ? activationError.message : 'Unknown error'}`,
            ...activationResult.notices ?? []].join('\n')
        }]
      };
    }
  }

  /**
   * Deactivate an ensemble
   * NOTE: This was missing in the original implementation - adding it now
   *
   * @throws {ElementNotFoundError} When ensemble does not exist
   * @see Issue #275 - Handlers return success=true for missing elements
   */
  async deactivate(name: string): Promise<MCPResponse> {
    // Deactivate via manager (which handles name tracking)
    const deactivationResult = await this.ensembleManager.deactivateEnsemble(name, this.getManagers());

    if (deactivationResult.incomplete) {
      return this.createErrorResponse(`⚠️ ${deactivationResult.message}`);
    }
    if (!deactivationResult.success) {
      if (deactivationResult.lookupFailed) throw new ActivationLookupError(deactivationResult.message);
      this.throwNotFoundError(name, 'Ensemble');
    }

    return this.createSuccessResponse(deactivationResult.ensemble ? `✅ ${deactivationResult.message}` : deactivationResult.message);
  }

  private recoverInstructions(ensemble: Ensemble, activeOnly: boolean, options: InstructionOptions): Promise<string> {
    return new InstructionRecovery(this.managerLookup, this.ensembleManager, options).expand(ensemble, activeOnly);
  }

  private getManagers(): ElementManagerLookup {
    return this.managerLookup;
  }

  /**
   * Get all active ensembles
   * NOTE: This was missing in the original implementation - adding basic version
   */
  async getActiveElements(): Promise<MCPResponse> {
    return this.renderCollectionReport(await this.ensembleManager.getActiveReferenceReport({ freshness: 'advisory' }), activeEnsembles => {

    if (activeEnsembles.length === 0) {
      return {
        content: [{
          type: "text",
          text: "🎭 No active ensembles"
        }]
      };
    }

    const ensembleList = activeEnsembles.map(e => {
      const elementCount = e.metadata.elements?.length || 0;
      return `🎭 ${e.metadata.name} (${elementCount} elements)`;
    }).join('\n');

    return {
      content: [{
        type: "text",
        text: `Active ensembles:\n${ensembleList}`
      }]
    };
    });
  }

  /**
   * Get detailed information about an ensemble
   * Extracted from ElementCRUDHandler.ts lines 807-846
   */
  async getElementDetails(name: string, instructions?: InstructionOptions): Promise<MCPResponse> {
    const ensemble = await this.ensembleManager.findByName(name);
    if (!ensemble) {
      this.throwNotFoundError(name, 'Ensemble');
    }
    await this.ensembleManager.projectForDisplay(ensemble);

    const elementsList = ensemble.metadata.elements?.map((elem: any) =>
      `- ${elem.element_name} (${elem.element_type}) - ${elem.role}, priority: ${elem.priority}, activation: ${elem.activation}`
    ).join('\n') || 'No elements configured';

    const details = [
      `🎭 **${ensemble.metadata.name}**`,
      `${ensemble.metadata.description}`,
      ``,
      `**Status**: ${ensemble.getStatus()}`,
      `**Version**: ${ensemble.metadata.version || '1.0.0'}`,
      `**Activation Strategy**: ${(ensemble.metadata as any).activationStrategy || 'sequential'}`,
      `**Conflict Resolution**: ${(ensemble.metadata as any).conflictResolution || 'last-write'}`,
      `**Context Sharing**: ${(ensemble.metadata as any).contextSharing || 'selective'}`,
      `**Allows Nesting**: ${(ensemble.metadata as any).allowNested ? 'Yes' : 'No'}`,
      `**Max Nesting Depth**: ${(ensemble.metadata as any).maxNestingDepth || 5}`,
      ``,
      `**Elements** (${ensemble.metadata.elements?.length || 0}):`,
      elementsList
    ];
    if (instructions) {
      details.push('', await this.recoverInstructions(ensemble, false, instructions));
    }

    return {
      content: [{
        type: "text",
        text: details.join('\n')
      }]
    };
  }
}
