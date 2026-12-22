import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeComposer } from '@/features/ade/bench/AdeComposer';

const submit = vi.fn();
const attach = vi.fn();
const notice = vi.fn();
const change = vi.fn();
function Input({ initial = '原文', ...props }: { initial?: string } & Partial<React.ComponentProps<typeof AdeComposer>>) {
  const [draft, setDraft] = useState(initial);
  return <AdeComposer draft={draft} attachments={[]} isEmptyTeamDraft={false} visibility="private"
    isRunning={false} isStopping={false} isBusy={false} onVisibilityChange={vi.fn()} onStop={vi.fn()}
    onDraftChange={value => { change(value); setDraft(value); }} onAddAttachments={attach} onRemoveAttachment={vi.fn()}
    onSubmit={submit} onNoticeChange={notice} {...props} />;
}
const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const frame = () => input().closest('.ade-composer-frame')!;
function drop(path: string) {
  fireEvent.drop(frame(), { dataTransfer: { getData: (key: string) => key === 'application/x-puppyone-ade-file' ? path : '', files: [] } });
}
beforeEach(() => { submit.mockReset(); attach.mockReset(); notice.mockReset(); change.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['IME Enter', { isComposing: true }], ['Safari IME', { keyCode: 229 }], ['Shift', { shiftKey: true }],
  ['Meta while composing', { metaKey: true, isComposing: true }], ['key repeat', { repeat: true }],
] as const)('does not send on %s', (_, modifiers) => {
  render(<Input />);
  fireEvent.keyDown(input(), { key: 'Enter', ...modifiers });
  expect(submit).not.toHaveBeenCalled();
  expect(input().value).toBe('原文');
});

it.each(['Escape', 'Tab', 'ArrowUp', 'Home', 'End', 'Backspace'])('does not intercept native editing key %s', key => {
  render(<Input />);
  expect(fireEvent.keyDown(input(), { key })).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it.each([{ isBusy: true }, { disabled: true }, { isRunning: true }, { isRunning: true, isStopping: true }])('keeps the next draft without dispatching while %j', flags => {
  render(<Input {...flags} />);
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  expect(input().value).toBe('原文');
});

it.each(['docs/指南.md', 'notes/🧩.txt', 'docs/notes-v1.2.md', 'src/a+b.ts', 'assets/图#1.png'])('drops %s once, returns focus and removes just the mention', path => {
  const text = 'line 1\n\n    line 2';
  render(<Input initial={text} />);
  drop(path); drop(path);
  expect(input().value).toBe(`${text} @${path} `);
  expect(document.activeElement).toBe(input());
  expect(document.querySelectorAll('.ade-mention-chip')).toHaveLength(1);
  fireEvent.click(document.querySelector('.ade-mention-chip-remove')!);
  expect(input().value.trimEnd()).toBe(text);
});

it('quotes a dropped path containing spaces without merging it with prose', () => {
  render(<Input />);
  drop('A folder/我的 文件.txt');
  drop('A folder/我的 文件.txt');
  expect(input().value).toBe('原文 @"A folder/我的 文件.txt" ');
  fireEvent.click(document.querySelector('.ade-mention-chip-remove')!);
  expect(input().value.trimEnd()).toBe('原文');
});

it('disabled composers ignore file drops, mention removal and image paste, not just text input', async () => {
  render(<Input initial="look @src/abc.ts" disabled />);
  drop('src/test.ts');
  fireEvent.click(document.querySelector('.ade-mention-chip-remove')!);
  fireEvent.paste(input(), { clipboardData: { files: [new File(['a'], 'a.svg', { type: 'image/svg+xml' })] } });
  await act(async () => {});
  expect(change).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

it('keeps native plain-text paste and separates file-drag hover from leave', () => {
  render(<Input />);
  expect(fireEvent.paste(input(), { clipboardData: { files: [] } })).toBe(true);
  fireEvent.dragOver(frame());
  expect(frame().getAttribute('data-drag-over')).toBe('true');
  fireEvent.dragLeave(frame());
  expect(frame().getAttribute('data-drag-over')).toBe('false');
  expect(change).not.toHaveBeenCalled();
});

it.each(['unsupported', 'oversize', 'limit', 'read error'])('reports %s image rejection and leaves text intact', async problem => {
  const file = new File(['a'], 'draft.png', { type: problem === 'unsupported' ? 'text/plain' : 'image/png' });
  if (problem === 'oversize') Object.defineProperty(file, 'size', { value: 10 * 1024 * 1024 + 1 });
  if (problem === 'read error') {
    vi.stubGlobal('FileReader', class {
      onerror!: () => void;
      readAsDataURL() { this.onerror(); }
    });
  }
  const attachments = problem === 'limit' ? Array.from({ length: 4 }, (_, i) => ({ id: String(i), name: `${i}.png`,
    previewUrl: `blob:${i}`, mimeType: 'image/png' as const, sizeBytes: 1, dataBase64: 'YQ==' })) : [];
  render(<Input attachments={attachments} />);
  await act(async () => { fireEvent.paste(input(), { clipboardData: { files: [file] } }); });
  expect(notice).toHaveBeenCalledWith(expect.stringMatching(/.+/));
  expect(attach).not.toHaveBeenCalled();
  expect(input().value).toBe('原文');
});

it('never moves the caret to an inactive composer on a background rerender', () => {
  const view = render(<><Input focusKey="a" /><Input focusKey={null} /></>);
  const [a, b] = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
  expect(document.activeElement).toBe(a);
  a!.setSelectionRange(0, 1);
  view.rerender(<><Input focusKey="a" /><Input focusKey={null} isBusy /></>);
  expect(document.activeElement).toBe(a);
  expect(a!.selectionEnd).toBe(1);
  view.rerender(<><Input focusKey={null} /><Input focusKey="b" /></>);
  expect(document.activeElement).toBe(b);
});

it('replaces the selected text, protects IME and deletes a quoted token as a unit', () => {
  render(<Input initial="看看旧内容然后回复" />);
  input().focus();
  input().setSelectionRange(2, 5);
  drop('我的 文件/README');
  expect(input().value).toBe('看看 @"我的 文件/README" 然后回复');
  const caret = input().value.indexOf('然后');
  input().setSelectionRange(caret, caret);
  fireEvent.keyDown(input(), { key: 'Backspace', isComposing: true });
  expect(input().value).toContain('README');
  fireEvent.keyDown(input(), { key: 'Backspace' });
  expect(input().value).toBe('看看 然后回复');
  expect(submit).not.toHaveBeenCalled();
});

it('rejects a workspace file from another computer before insertion', () => {
  render(<Input projectId="a" />);
  fireEvent.drop(frame(), { dataTransfer: {
    getData: (type: string) => type.endsWith('-project') ? 'b' : 'private.txt', files: [],
  } });
  expect(input().value).toBe('原文');
  expect(notice).toHaveBeenCalledOnce();
});
