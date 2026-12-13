// OpenCode enables OpenTUI's comma expander and default parser. With a
// modifier, a space makes the whole string one key. Only the display
// spelling separates strokes. Legacy terminals collapse Ctrl+Shift+G to
// the host's Ctrl+G, so lead with an unambiguous control byte.
export function goalBinding(action: string): string {
  return `ctrl+y${action},ctrl+shift+g${action}`;
}

export function goalShortcut(action: string): string {
  return `ctrl+y ${action}`;
}
