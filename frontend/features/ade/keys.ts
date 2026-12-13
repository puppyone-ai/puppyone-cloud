import type React from 'react';

/**
 * True for a key that belongs to an input method (Chinese, Japanese, Korean…)
 * rather than to the field: while composing, Enter picks a candidate and
 * Escape cancels it, so neither may commit, submit or close anything.
 *
 * Safari reports the key that ends a composition with `isComposing` already
 * false but `keyCode` 229, so both are checked (Desktop only needs the first:
 * Electron is Chromium).
 */
export function isComposingKey(event: KeyboardEvent | React.KeyboardEvent): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}
