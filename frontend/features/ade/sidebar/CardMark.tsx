'use client';

import React from 'react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import type { AdeCard, PaneNode } from '../types';
import { providerOf, type CardProvider } from './sidebarHelpers';

export interface CardMarkProps {
  card: AdeCard;
  styleMode: AdeSidebarCardMark;
  dark: boolean;
  selected: boolean;
}

/** Desktop `AgentMark` assets: [light, dark]. */
const PROVIDER_MARKS: Record<CardProvider, readonly [string, string]> = {
  hosted: ['/icons/agents/built-in-agent.svg', '/icons/agents/built-in-agent-dark.svg'],
  codex: ['/icons/agents/codex-light.png', '/icons/agents/codex-dark.png'],
  claude: ['/icons/agents/claude-code.svg', '/icons/agents/claude-code.svg'],
  copilot: ['/icons/agents/github-copilot.svg', '/icons/agents/github-copilot-dark.svg'],
};

/** One chat's provider logo (`card_mark::inline_agent_glyph`). */
export function ProviderGlyph({
  provider,
  dark,
  size,
}: {
  provider: CardProvider;
  dark: boolean;
  size: number;
}) {
  return (
    <img
      src={PROVIDER_MARKS[provider][dark ? 1 : 0]}
      alt=""
      aria-hidden="true"
      draggable={false}
      width={size}
      height={size}
      className="ade-agent-brand-icon"
      style={{ width: size, height: size }}
    />
  );
}

/** Exact port of Rust `agent_sidebar/card_mark.rs` recursive equal-split cells. */
function renderEqualLayoutNode(
  node: PaneNode,
  focusedSessionId: string,
  cellColor: string,
  variant: 'minimap' | 'badge',
  pathKey = 'root',
): React.ReactNode {
  if (node.kind === 'leaf') {
    const isFocused = node.sessionId === focusedSessionId;
    let opacity = 1;
    if (variant === 'badge') {
      opacity = isFocused ? 0.9 : 0.55;
    }
    return (
      <span
        key={node.sessionId}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          borderRadius: variant === 'minimap' ? 1.2 : 1,
          background: cellColor,
          opacity,
        }}
      />
    );
  }
  return (
    <span
      key={pathKey}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: node.axis === 'horizontal' ? 'row' : 'column',
        gap: variant === 'minimap' ? 1.5 : 1,
      }}
    >
      {renderEqualLayoutNode(node.first, focusedSessionId, cellColor, variant, `${pathKey}-0`)}
      {renderEqualLayoutNode(node.second, focusedSessionId, cellColor, variant, `${pathKey}-1`)}
    </span>
  );
}

/** Exact port of Rust `agent_sidebar/card_mark.rs` (16px brand mark, Scheme D Minimap & Scheme A Badge). */
export function CardMark({ card, styleMode, dark, selected }: CardMarkProps) {
  const focused = card.sessions.find(s => s.id === card.focusedSessionId) ?? card.sessions[0];
  const provider = providerOf(focused?.agentId ?? null);
  if (card.sessions.length <= 1) {
    // Every row names its provider: the chat's own Agent logo leads.
    return (
      <span className="ade-card-mark-slot">
        <ProviderGlyph provider={provider} dark={dark} size={16} />
      </span>
    );
  }

  if (styleMode === 'badge') {
    return (
      <span className="ade-card-mark-slot">
        <span
          style={{
            position: 'absolute',
            left: -1,
            top: -1,
            width: 15,
            height: 15,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <ProviderGlyph provider={provider} dark={dark} size={15} />
        </span>
        <span
          className="ade-card-badge-cutout"
          data-selected={selected ? 'true' : 'false'}
        >
          <span style={{ width: 11, height: 9, display: 'flex' }}>
            {renderEqualLayoutNode(
              card.layout,
              card.focusedSessionId,
              'var(--po-text-muted)',
              'badge',
            )}
          </span>
        </span>
      </span>
    );
  }

  // Scheme D Minimap: 16×13 framed split minimap (inner 11×8 equal flex grid, 1.5px pad & gap)
  return (
    <span className="ade-card-mark-slot">
      <span className="ade-card-minimap-frame">
        <span style={{ width: '100%', height: '100%', display: 'flex' }}>
          {renderEqualLayoutNode(
            card.layout,
            card.focusedSessionId,
            'var(--po-ade-running-amber)',
            'minimap',
          )}
        </span>
      </span>
    </span>
  );
}
