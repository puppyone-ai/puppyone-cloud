import type React from 'react';
import { isComposingKey } from '../keys';

type Mention = { path: string; start: number; end: number };

function mentions(text: string): Mention[] {
  const tokens = text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s@"]+\.[A-Za-z0-9]{1,12}))(?=\s|$)/g);
  return Array.from(tokens, match => ({
    path: (match[1] ?? match[2])!,
    start: match.index! + match[0].indexOf('@'),
    end: match.index! + match[0].length,
  }));
}

export function extractFileMentions(text: string): string[] {
  return [...new Set(mentions(text).map(token => token.path))];
}

type Change = (next: string) => void;

function edit(input: HTMLTextAreaElement, start: number, end: number, text: string, change: Change) {
  const before = input.value;
  input.focus({ preventScroll: true });
  input.setSelectionRange(start, end);
  // A native text edit participates in the browser's undo stack and fires onChange.
  if (typeof document.execCommand === 'function') {
    document.execCommand(text ? 'insertText' : 'delete', false, text);
    if (input.value !== before) return;
  }
  const value = before.slice(0, start) + text + before.slice(end);
  change(value);
  queueMicrotask(() => {
    if (input.isConnected && input.value === value) input.setSelectionRange(start + text.length, start + text.length);
  });
}

export function insertMention(input: HTMLTextAreaElement, path: string, change: Change) {
  const clean = path.replace(/^\/+/, '');
  if (!clean || /["\r\n]/.test(clean)) return;
  const { value, selectionStart, selectionEnd } = input;
  if (extractFileMentions(value).includes(clean)) {
    input.focus({ preventScroll: true });
    return;
  }
  const selected = selectionStart !== selectionEnd || document.activeElement === input || selectionStart !== 0;
  const start = selected ? selectionStart : value.length;
  const end = selected ? selectionEnd : start;
  const prefix = start && !/\s/.test(value[start - 1]!) ? ' ' : '';
  const suffix = /^\s/.test(value.slice(end)) ? '' : ' ';
  const token = /^[^\s@"]+\.[a-zA-Z0-9]{1,12}$/.test(clean) ? '@' + clean : '@"' + clean + '"';
  edit(input, start, end, prefix + token + suffix, change);
}

export function removeMention(input: HTMLTextAreaElement, path: string, change: Change) {
  const matches = mentions(input.value).filter(token => token.path === path);
  if (!matches.length) return;
  const start = matches[0]!.start;
  const end = matches[matches.length - 1]!.end;
  let remaining = input.value.slice(start, end);
  for (const token of matches.reverse()) {
    remaining = remaining.slice(0, token.start - start) + remaining.slice(token.end - start);
  }
  edit(input, start, end, remaining, change);
}

export function deleteMention(event: React.KeyboardEvent<HTMLTextAreaElement>, change: Change) {
  if (event.key !== 'Delete' && event.key !== 'Backspace') return;
  if (event.metaKey || event.ctrlKey || event.altKey || isComposingKey(event)) return;
  const input = event.currentTarget;
  const { selectionStart: start, selectionEnd: end, value } = input;
  const backwards = event.key === 'Backspace';
  const from = start === end && backwards ? start - 1 : start;
  const to = start === end && !backwards ? end + 1 : end;
  const hit = mentions(value).filter(m =>
    (m.start < to && m.end > from) ||
    (backwards && start === end && m.end === from && value[from] === ' '),
  );
  if (!hit.length) return;
  event.preventDefault();
  edit(input, Math.min(start, hit[0]!.start), Math.max(end, hit[hit.length - 1]!.end), '', change);
}
