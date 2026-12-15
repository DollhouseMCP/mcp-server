import type { BaseElementManager, ElementUpdateTarget } from '../../elements/base/BaseElementManager.js';
import type { IElement } from '../../types/elements/IElement.js';
import { DefinitionIdentityChangeError } from '../../elements/base/DefinitionIdentityChangeError.js';

/** User-facing guard failures shared by target observation and publication. */
export function elementUpdateErrorMessage(cause: unknown): string | undefined {
  if (cause instanceof DefinitionIdentityChangeError) return `Renaming through edit is not supported: ${cause.message}`;
  const code = (cause as NodeJS.ErrnoException)?.code;
  if (code === 'ECONTENTCONFLICT') return 'Element changed since read; retry the edit.';
  if (code === 'ENOENT' || code === 'ESTALE') return 'Element not found or moved since read; retry the lookup.';
  return undefined;
}

/** Observe a target without turning an unrelated read failure into absence. */
export async function findElementUpdateTarget<T extends IElement>(
  manager: Pick<BaseElementManager<T>, 'findForUpdate'>,
  name: string,
): Promise<{ target?: ElementUpdateTarget<T>; error?: string }> {
  try {
    return { target: await manager.findForUpdate(name) };
  } catch (cause) {
    const error = elementUpdateErrorMessage(cause);
    if (error) return { error };
    throw cause;
  }
}
