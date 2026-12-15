import type { ElementPublication, ElementSaveOptions } from '../../storage/IStorageLayer.js';
import { logger } from '../../utils/logger.js';

/** A publication observer cannot undo a durable write or interrupt save bookkeeping. */
export function notifyElementPublished(options: ElementSaveOptions | undefined, publication: ElementPublication): void {
  try {
    options?.onPublished?.(Object.freeze(publication));
  } catch (error) {
    try {
      logger.warn('Post-save publication observer failed', { locator: publication.locator, error });
    } catch {
      // Diagnostics are also observation-only; preserve the committed save outcome.
    }
  }
}
