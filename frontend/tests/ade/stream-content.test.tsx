import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantCodeBlock, LiveThinkingTail, SemanticToolList } from '@/features/ade/bench/AdeTranscriptParts';
import { WorkspaceMarkdownImage, WorkspaceMarkdownLink } from '@/features/ade/bench/AdeTranscriptExtras';
import { projectChatHistoryToRuns } from '@/features/agent/runtime/chatHistory';
import { WebAgentClient } from '@/features/agent/runtime/client';
import type { HostChatRecordEvent } from '@/features/agent/runtime/types';
import { makeRun, session } from '../agent/fixtures';

const files = vi.hoisted(() => ({ fetchRawBlob: vi.fn() }));
vi.mock('@/lib/hooks/useWorkspaceFiles', () => ({ useWorkspaceFiles: () => ({ files }) }));
const file = vi.fn();
const created = vi.fn();
const revoke = vi.fn();
beforeEach(() => {
  file.mockReset(); files.fetchRawBlob.mockReset(); created.mockReset(); revoke.mockReset();
  vi.stubGlobal('URL', class extends URL { static revokeObjectURL = revoke; static createObjectURL = created; });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function code(language: string, value: string, streaming: boolean) {
  return <AssistantCodeBlock className={`language-${language}`} dark={false} streaming={streaming}
    onOpenHtmlArtifact={vi.fn()}>{value}</AssistantCodeBlock>;
}

it.each(['rust', 'ts', 'unknown-language', 'plaintext', 'c++', 'json', 'sql', 'text', ''])('preserves every incremental %s code fragment', language => {
  const view = render(code(language, '', true));
  let value = '';
  for (const part of ['变量', ' = "👨‍👩‍👧‍👦', 'e\u0301";', '\n', '<div> & </div>', '\n// ```']) {
    value += part;
    view.rerender(code(language, value + '\n', true));
    expect(view.container.querySelector('pre')?.textContent).toBe(value);
    expect(view.container.querySelector('pre div, iframe')).toBeNull();
  }
  view.rerender(code(language, value, false));
  expect(view.container.querySelector('pre')?.textContent).toBe(value);
});

it.each([['ts', 'Copy'], ['html', 'Copy source'], ['svg', 'Copy source'], ['mermaid', 'Copy diagram source']])(
  '%s never reports a rejected copy as successful, and a retry clears feedback', async (lang, name) => {
    vi.useFakeTimers();
    const source = 'graph LR\\nA --> B';
    const view = render(code(lang, source, false));
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const button = screen.getByRole('button', { name });
    await act(async () => fireEvent.click(button));
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy failed' })).toBe(button);
    act(() => vi.advanceTimersByTime(900));
    await act(async () => fireEvent.click(button));
    expect(writeText.mock.calls).toEqual([[source], [source]]);
    act(() => vi.advanceTimersByTime(800));
    expect(screen.getByRole('button', { name: 'Copied' })).toBe(button);
    act(() => vi.advanceTimersByTime(800));
    expect(screen.getByRole('button', { name })).toBe(button);
    await act(async () => fireEvent.click(button));
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('a late clipboard write cannot claim the next streamed code was copied', async () => {
  let release!: () => void;
  const writeText = vi.fn(() => new Promise<void>(r => { release = r; }));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const view = render(code('ts', 'part', true));
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  view.rerender(code('ts', 'part two', true));
  await act(async () => release());
  expect(screen.queryByText('Copied')).toBeNull();
  expect(writeText).toHaveBeenCalledWith('part');
});

it.each(['diff', 'patch'])('preserves a large %s with mixed headers and empty additions', lang => {
  const body = ['--- old', '+++ new', '@@ -1 +1 @@', '-', '+', ...Array(500).fill('-中\n+文')].join('\n');
  const { container } = render(code(lang, body, false));
  expect(container.querySelectorAll('[data-diff=add]')).toHaveLength(501);
  expect(container.querySelectorAll('[data-diff=del]')).toHaveLength(501);
  expect(container.querySelectorAll('[data-diff=meta]')).toHaveLength(1);
  expect(container.querySelector('pre')?.textContent).toBe(body + '\n');
});

it.each(['html', 'htm', 'svg'])('never installs a partial %s document in the page', lang => {
  const text = '<script>unsafe()</script><svg><text>例</text></svg>';
  const view = render(code(lang, text.slice(0, 20), true));
  expect(view.container.querySelector('iframe, script')).toBeNull();
  view.rerender(code(lang, text, true));
  expect(view.container.querySelector('pre')?.textContent).toBe(text);
  view.rerender(code(lang, text, false));
  expect(view.container.querySelector('script')).toBeNull();
  const frame = view.container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe(lang === 'svg' ? '' : 'allow-scripts');
  expect(frame.srcdoc).toContain("default-src 'none'");
});

it.each(['not a diagram', 'flowchart LR\n%% only comments', 'graph TD\nA[unfinished', 'gantt\ntitle 计划'])('falls back to source for unsupported Mermaid %s', body => {
  const view = render(code('mermaid', body, true));
  expect(view.container.querySelector('pre')?.textContent).toBe(body);
  view.rerender(code('mermaid', body, false));
  expect(view.container.querySelector('pre')?.textContent).toBe(body);
});

it('handles a cyclic diagram and recovers source without losing text', () => {
  const body = 'flowchart LR\nA[开始] --> B[下一步]\nB --> A';
  const { container } = render(code('mermaid', body, false));
  expect(container.querySelector('svg text')).not.toBeNull();
  fireEvent.click(screen.getByText(/source/i));
  expect(container.querySelector('pre')?.textContent).toBe(body);
});

it.each([
  ['./src/你好.ts#L4', 'src/你好.ts'], ['/workspace/repo/文档/报告.md:9:2', '文档/报告.md'],
  ['dir/notes%20v2.md#top', 'dir/notes v2.md'], ['a%23b%25.md', 'a#b%.md'],
  ['a+b%3Fc.txt', 'a+b?c.txt'], ['bad%zz.txt', 'bad%zz.txt'],
])('opens exactly the referenced workspace path %s', (href, expected) => {
  render(<WorkspaceMarkdownLink href={href} onOpenFile={file}>open</WorkspaceMarkdownLink>);
  fireEvent.click(screen.getByText('open'));
  expect(file.mock.calls).toEqual([[expected]]);
});

it.each(['https://example.org/path?a=b', 'http://example.org/?q=中'])('separates external URLs from file navigation: %s', href => {
  const open = vi.fn();
  render(<WorkspaceMarkdownLink href={href} onOpenFile={file} onOpenUrl={open}>external</WorkspaceMarkdownLink>);
  const link = screen.getByRole('link');
  expect(link.getAttribute('rel')).toContain('noopener');
  fireEvent.click(link, { altKey: true });
  expect(open).toHaveBeenCalledWith(href);
  expect(file).not.toHaveBeenCalled();
});

function picture(projectId: string) {
  return <WorkspaceMarkdownImage projectId={projectId} src="assets/chart.png" alt="chart" onOpenFile={file} />;
}

it('does not reuse the previous machine’s image while resolving the same path', async () => {
  created.mockReturnValueOnce('blob:alpha').mockReturnValueOnce('blob:bravo');
  let release!: (blob: Blob) => void;
  files.fetchRawBlob.mockResolvedValueOnce(new Blob()).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(picture('a'));
  expect((await screen.findByRole('img')).getAttribute('src')).toBe('blob:alpha');
  view.rerender(picture('b'));
  expect(screen.queryByRole('img')).toBeNull();
  expect(revoke).toHaveBeenCalledWith('blob:alpha');
  await act(async () => release(new Blob()));
  expect(screen.getByRole('img').getAttribute('src')).toBe('blob:bravo');
  view.unmount();
  expect(revoke.mock.calls).toEqual([['blob:alpha'], ['blob:bravo']]);
});

it.each(['network', 'decode'])('retains a working file link on image %s failure', async kind => {
  if (kind === 'network') files.fetchRawBlob.mockRejectedValueOnce(new Error('offline'));
  else { files.fetchRawBlob.mockResolvedValueOnce(new Blob()); created.mockReturnValueOnce('blob:invalid'); }
  const view = render(picture('a'));
  if (kind === 'decode') fireEvent.error(await screen.findByRole('img'));
  fireEvent.click(await screen.findByRole('button'));
  expect(screen.queryByRole('img')).toBeNull();
  expect(file).toHaveBeenCalledWith('assets/chart.png');
  view.unmount();
});

it('aborts stale image reads over 100 preview changes including the last unmount', async () => {
  files.fetchRawBlob.mockImplementation(() => Promise.resolve(new Blob()));
  const view = render(picture('0'));
  for (let i = 1; i <= 100; i++) view.rerender(picture(String(i)));
  view.unmount();
  await act(async () => {});
  expect(files.fetchRawBlob).toHaveBeenCalledTimes(101);
  expect(files.fetchRawBlob.mock.calls.every(([, , opts]) => opts.signal.aborted)).toBe(true);
  expect(created).not.toHaveBeenCalled();
});

it('large replies remain readable without a DOM span for each highlighted token', () => {
  const value = 'const a=1;'.repeat(10000);
  const { container } = render(code('ts', value, false));
  expect(container.querySelector('pre')?.textContent).toBe(value);
  expect(container.querySelectorAll('pre *').length).toBeLessThan(1000);
});

it('groups 500 completed tools rather than mounting 500 detail cards', () => {
  const tools = Array.from({ length: 500 }, (_, i) => ({ call_id: `tool-${i}`, name: 'read', input: { path: `file-${i}.md` }, state: 'completed' as const }));
  const { container } = render(<SemanticToolList tools={tools} onOpenFile={file} />);
  expect(container.textContent).toContain('500');
  expect(container.querySelectorAll('button').length).toBeLessThan(5);
});

it('releases thinking timers through 100 mounts and hides elapsed time until 5s', () => {
  vi.useFakeTimers();
  const now = new Date().toISOString();
  const baseline = vi.getTimerCount();
  for (let i = 0; i < 100; i++) {
    const view = render(<LiveThinkingTail startedAtIso={now} hasTools={false} />);
    if (!i) {
      act(() => { vi.advanceTimersByTime(4999); });
      expect(screen.queryByText('5s')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByText('5s')).toBeTruthy();
    }
    view.unmount();
  }
  expect(vi.getTimerCount()).toBe(baseline);
});

function event(sequence: number, kind: string, payload: object = {}, turn_id = 'turn') {
  return { sequence, turn_id, kind, emitted_at: session.created_at, envelope: { type: kind, payload } };
}
function project(events: HostChatRecordEvent[]) {
  return projectChatHistoryToRuns('p', 'bot', { events, last_sequence: events.length,
    session: { id: session.id, title: 'History', created_at: session.created_at, updated_at: session.updated_at,
      workspace_root: '.', provider_id: 'bot', last_sequence: events.length } });
}

it.each(['assistant.delta', 'assistant.text_delta', 'text.delta'])('does not double-render overlapping history pages: %s', kind => {
  const a = event(1, kind, { delta: '你' });
  const b = event(2, kind, { delta: '好' });
  expect(project([b, a, b, a])[0]?.snapshot.text).toBe('你好');
});

it.each(['succeeded', 'failed', 'stopped', 'conflict', 'outcome_unknown'])('late history signals cannot reactivate %s', status => {
  const [run] = project([event(1, 'turn.started'), event(2, 'turn.completed', { status }),
    event(3, 'approval.requested'), event(4, 'turn.started'), event(5, 'tool.approval_requested')]);
  expect(run?.state).toBe(status);
});

it.each([1000, 10000])('replays %i out-of-order messages and retains the first and last text', count => {
  const events = Array.from({ length: count }, (_, i) => event(i + 1, 'assistant.message', { text: `line ${i}` }, `t${i}`));
  const result = project(events.reverse());
  expect(result).toHaveLength(count);
  expect(result[0]?.snapshot.text).toBe('line 0');
  expect(result.at(-1)?.snapshot.text).toBe(`line ${count - 1}`);
});

it('ignores unbound history metadata, fills in missing labels, and accepts a partial turn', () => {
  const result = project([{ sequence: 1, emitted_at: '', kind: 'metadata', envelope: null },
    { ...event(2, 'assistant.message', { text: 'kept' }), emitted_at: '' }]);
  expect(result).toMatchObject([{ prompt: '', created_at: session.created_at, request_id: 'turn', snapshot: { text: 'kept' } }]);
});

it.each([{ snapshot: { text: 42 } }, { snapshot: { reasoning: {} } }, { tools: {} }, { tools: [null] },
  { id: '' }, { session_id: '' }, { created_at: null }, { sequence: 2.2 }])('rejects malformed snapshots before mounting the transcript (%j)', patch => {
  const client = new WebAgentClient('project-1');
  expect(() => client.owned({ ...makeRun(), ...patch } as ReturnType<typeof makeRun>)).toThrow(/invalid run/);
});
