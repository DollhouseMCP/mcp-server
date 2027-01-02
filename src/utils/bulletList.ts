/** Format a plain-text list, preserving the indentation of nested steps. */
export function bulletList(items: readonly string[], indent = ''): string {
  return items.map(item => `${indent}• ${item}`).join('\n');
}
