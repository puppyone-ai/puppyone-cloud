'use client';

import React from 'react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import type { AdeCard, PaneNode } from '../types';

export interface CardMarkProps {
  card: AdeCard;
  styleMode: AdeSidebarCardMark;
  dark: boolean;
  selected: boolean;
}

function renderBuiltInAgentIcon(dark: boolean, size: number) {
  const src = dark
    ? '/icons/agents/built-in-agent-dark.svg'
    : '/icons/agents/built-in-agent.svg';
  return (
    <img
      src={src}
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
  if (card.sessions.length <= 1) {
    return (
      <span className="ade-card-mark-slot">
        {renderBuiltInAgentIcon(dark, 16)}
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
          {renderBuiltInAgentIcon(dark, 15)}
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
