import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { providerMark } from '@/lib/providerMarks';
import { resolveSessionAgentKey } from '@/features/ade/store/machineActivity';
import { providerOf } from '@/features/ade/sidebar/sidebarHelpers';
import { AgentLauncherIcon, AgentMonoMark, AgentTileGlyph } from '@/features/ade/agentMarks';
import { EmptyFolderOnboardingCard } from '@/features/ade/drawer/DrawerFilesExtras';

const maskOf = (el: Element | null) => (el as HTMLElement | null)?.style.maskImage ?? '';

describe('Agent marks follow the desktop brand specs', () => {
  it('uses explicit provider ids and exact aliases for activity badges', () => {
    expect(providerOf('agent-123', 'cursor-cli')).toBe('cursor-cli');
    expect(resolveSessionAgentKey({ providerId: 'cloud-byo-codex', agentId: 'agent-123' })).toBe('codex');
    expect(resolveSessionAgentKey({ providerId: 'custom-codex-agent', agentId: null })).toBe('custom-codex-agent');
    expect(resolveSessionAgentKey({ providerId: 'puppyone_agent', agentId: null }))
      .toBe(resolveSessionAgentKey({ agentId: null }));
  });

  it('Codex is the one-colour OpenAI knot everywhere, never the colour picture', () => {
    const mark = providerMark('codex');
    expect(mark?.name).toBe('Codex');
    expect(mark?.brand).toEqual({
      light: '/icons/agents/chatgpt-light.png',
      dark: '/icons/agents/chatgpt-dark.png',
    });
    expect(providerMark('openai')).toBe(mark);
    expect(providerMark('cloud-byo-codex')).toBe(mark);

    const { container: tile } = render(<AgentTileGlyph brand="codex" dark size={16} />);
    expect(tile.querySelector('img')).toBeNull();
    expect(maskOf(tile.querySelector('.ade-agent-mask'))).toContain('/icons/agents/chatgpt-mark.svg');

    const { container: header } = render(<AgentMonoMark brand="codex" />);
    expect(maskOf(header.querySelector('.ade-agent-mask'))).toContain('chatgpt-mark.svg');

    const { container: launcher } = render(<AgentLauncherIcon brand="codex" dark={false} compact />);
    expect(maskOf(launcher.querySelector('.ade-agent-mask'))).toContain('chatgpt-mark.svg');
  });

  it('uses one ink for navigation and the color artwork in the launcher', () => {
    const { container: tile } = render(<AgentTileGlyph brand="hosted" dark size={16} />);
    expect(maskOf(tile.querySelector('.ade-agent-mask'))).toContain('/icons/agents/built-in-agent.svg');
    expect(tile.querySelector('img')).toBeNull();
    const { container: launcher } = render(<AgentLauncherIcon brand="hosted" dark={false} compact />);
    expect(launcher.querySelector('img')?.getAttribute('src')).toBe('/icons/agents/built-in-agent.svg');
    expect((launcher.firstElementChild as HTMLElement).style.opacity).toBe('1');

    const { container: header } = render(<AgentMonoMark brand="hosted" />);
    expect(header.querySelector('img')).toBeNull();
    expect(maskOf(header.querySelector('.ade-agent-mask'))).toContain('built-in-agent.svg');
  });
  it('resolves aliases and ACP marks independently of supported chat runtimes', () => {
    expect(providerMark('cloud_pi')).toBe(providerMark('hosted'));
    expect(providerMark('claude-code')).toBe(providerMark('claude'));
    expect(providerMark('google-antigravity')?.launcher.light).toContain('/acp/antigravity/icon.svg');
    expect(providerMark('workbuddy-international')?.name).toBe('WorkBuddy');
    expect(providerMark(' Gemini-CLI ')?.name).toBe('Gemini');
    expect(providerMark('constructor')).toBeUndefined();
    expect(providerOf('agent-123')).toBe('hosted');
    const { container } = render(<AgentTileGlyph brand={providerOf('cursor-cli')} dark size={16} />);
    expect(maskOf(container.querySelector('.ade-agent-mask'))).toContain('cursor-monochrome.svg');
  });
});

describe('empty folder (desktop files_browser/empty_state.rs)', () => {
  it('offers the desktop default kinds, Folder, then Upload files and the drop hint', () => {
    const onCreateFile = vi.fn();
    const onCreateFolder = vi.fn();
    const onUploadClick = vi.fn();
    const { container } = render(
      <EmptyFolderOnboardingCard
        onCreateFile={onCreateFile}
        onCreateFolder={onCreateFolder}
        onUploadClick={onUploadClick}
      />,
    );
    const rows = Array.from(container.querySelectorAll('.ade-empty-folder-row')).map(row => row.textContent);
    expect(rows).toEqual(['Markdown', 'CSV', 'HTML', 'Whiteboard', 'Folder', 'Upload files']);
    expect(screen.getByText('This folder is empty')).toBeTruthy();
    expect(screen.getByText('Or drop files here')).toBeTruthy();
    expect(container.querySelector('.ade-empty-folder-rule')).toBeTruthy();

    fireEvent.click(screen.getByText('Whiteboard'));
    expect(onCreateFile).toHaveBeenCalledWith('untitled.excalidraw', expect.stringContaining('"type": "excalidraw"'));
    fireEvent.click(screen.getByText('Folder'));
    expect(onCreateFolder).toHaveBeenCalled();
    fireEvent.click(screen.getByText('Upload files'));
    expect(onUploadClick).toHaveBeenCalled();
  });

  it('a read-only folder shows the heading alone', () => {
    const { container } = render(
      <EmptyFolderOnboardingCard canEdit={false} onCreateFile={vi.fn()} onCreateFolder={vi.fn()} onUploadClick={vi.fn()} />,
    );
    expect(screen.getByText('This folder is empty')).toBeTruthy();
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('.ade-empty-folder-hint')).toBeNull();
  });
});
