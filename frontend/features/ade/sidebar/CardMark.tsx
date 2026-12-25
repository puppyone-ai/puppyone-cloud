'use client';

import React from 'react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import type { AdeCard, PaneNode } from '../types';
import { providerOf } from './sidebarHelpers';
import { AgentTileGlyph } from '../agentMarks';

export interface CardMarkProps {
  card: AdeCard;
  styleMode: AdeSidebarCardMark;
  dark: boolean;
  selected: boolean;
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
  const provider = providerOf(focused?.agentId ?? null, focused?.providerId);
  if (card.sessions.length <= 1) {
    // Every row names its provider: the chat's own Agent logo leads.
    return (
      <span className="ade-card-mark-slot">
        <AgentTileGlyph brand={provider} dark={dark} size={16} />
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
          <AgentTileGlyph brand={provider} dark={dark} size={15} />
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
