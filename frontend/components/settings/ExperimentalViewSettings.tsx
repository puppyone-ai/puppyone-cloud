'use client';

import React from 'react';
import { Bot, Folder } from 'lucide-react';
import {
  setLeftSidebarCardMark,
  setLeftSidebarLayout,
  setSidebarLayoutOption,
  setWorkspaceViewMode,
  useWorkspacePreferences,
  type AdeSidebarCardMark,
  type AdeSidebarLayoutMode,
  type SidebarLayoutOption,
  type WorkspaceViewMode,
} from '@/lib/workspacePreferences';

function MiniatureBar({
  width,
  background,
}: {
  width: string;
  background: string;
}) {
  return (
    <span
      style={{
        display: 'block',
        width,
        height: 3,
        borderRadius: 999,
        background,
        flexShrink: 0,
      }}
    />
  );
}

/** Exact port of Rust `experimental_settings_view.rs::view_picture` (64px frame). */
function ViewPicture({ view }: { view: WorkspaceViewMode }) {
  const line = 'color-mix(in srgb, var(--po-text-muted) 28%, transparent)';
  const heading = 'color-mix(in srgb, var(--po-text) 55%, transparent)';
  const dot = 'color-mix(in srgb, var(--po-text-muted) 50%, transparent)';

  return (
    <div
      style={{
        width: '100%',
        height: 64,
        borderRadius: 5,
        border: '1px solid color-mix(in srgb, var(--po-border) 72%, transparent)',
        background: 'var(--po-canvas)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}
      aria-hidden="true"
    >
      {view === 'ide' && (
        <div
          style={{
            width: '100%',
            height: 7,
            flexShrink: 0,
            background: 'var(--po-header)',
            borderBottom: '1px solid var(--po-divider)',
          }}
        />
      )}

      <div style={{ flex: 1, display: 'flex', width: '100%', minHeight: 0 }}>
        {/* 32% Sidebar miniature */}
        <div
          style={{
            width: '32%',
            height: '100%',
            padding: '6px 5px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            background: view === 'ade' ? 'var(--po-ade-sidebar)' : 'var(--po-sidebar)',
            borderRight: '1px solid var(--po-divider)',
            boxSizing: 'border-box',
          }}
        >
          {view === 'ide' ? (
            <>
              <MiniatureBar width="80%" background={line} />
              <MiniatureBar width="60%" background={line} />
              <MiniatureBar width="70%" background={line} />
              <MiniatureBar width="50%" background={line} />
            </>
          ) : (
            [70, 55, 65].map((pct, idx) => (
              <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                <span
                  style={{
                    width: 4,
                    height: 4,
                    borderRadius: 1,
                    background: dot,
                    flexShrink: 0,
                  }}
                />
                <MiniatureBar width={`${pct}%`} background={line} />
              </div>
            ))
          )}
        </div>

        {/* Main pane miniature */}
        <div
          style={{
            flex: 1,
            padding: view === 'ide' ? '7px 8px' : '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            boxSizing: 'border-box',
          }}
        >
          {view === 'ide' ? (
            <>
              <MiniatureBar width="45%" background={heading} />
              <MiniatureBar width="90%" background={line} />
              <MiniatureBar width="80%" background={line} />
              <MiniatureBar width="65%" background={line} />
            </>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <MiniatureBar width="40%" background="var(--po-hover)" />
              </div>
              <MiniatureBar width="75%" background={line} />
              <MiniatureBar width="55%" background={line} />
              <div
                style={{
                  marginTop: 'auto',
                  height: 11,
                  borderRadius: 3,
                  border: '1px solid var(--po-border)',
                  background: 'var(--po-panel-raised)',
                }}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Exact port of Rust `choice_card.rs` (148px card, 5px padding, 8px radius, active outer ring). */
function ViewChoiceCard({
  view,
  label,
  active,
  onSelect,
}: {
  view: WorkspaceViewMode;
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={`workspace-view-${view}`}
      aria-pressed={active}
      onClick={onSelect}
      style={{
        position: 'relative',
        width: 148,
        padding: 5,
        borderRadius: 8,
        border: `1px solid ${active ? 'var(--po-ade-choice-border-active)' : 'var(--po-border-subtle)'}`,
        background: active
          ? 'var(--po-ade-choice-bg-active)'
          : 'color-mix(in srgb, var(--po-panel-raised) 82%, transparent)',
        color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
        fontFamily: 'var(--po-font-sans)',
        fontSize: 13,
        fontWeight: active ? 500 : 400,
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        cursor: 'default',
        textAlign: 'left',
        boxShadow: active ? '0 0 0 1px var(--po-ade-choice-ring)' : 'none',
        transition: 'border-color 120ms ease, background-color 120ms ease',
      }}
    >
      <ViewPicture view={view} />
      <span
        style={{
          height: 17,
          lineHeight: '17px',
          padding: '0 2px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
        }}
      >
        {view === 'ide' ? <Folder size={13} strokeWidth={2} /> : <Bot size={13} strokeWidth={2} />}
        <span>{label}</span>
      </span>
    </button>
  );
}

export function ExperimentalViewSettings() {
  const prefs = useWorkspacePreferences();

  const cardMarkOptions: { id: AdeSidebarCardMark; label: string }[] = [
    { id: 'minimap', label: 'Minimap' },
    { id: 'badge', label: 'Badge' },
  ];

  const layoutOptions: { id: AdeSidebarLayoutMode; label: string; hint: string }[] = [
    { id: 'default', label: 'Tree', hint: 'Machines with nested spaces & chats' },
    { id: 'computer_rail', label: 'Computer rail', hint: 'Computer logos in a column, the chosen one’s chats beside it' },
    { id: 'computer_grid', label: 'Computer grid', hint: 'Computer logos on top, the chosen one’s chats below' },
    { id: 'machine_sections', label: 'Sections', hint: 'One section per computer, three chats each' },
    { id: 'two_line', label: 'Two-line', hint: 'Sections with time, Agent and status under each title' },
  ];

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        fontFamily: 'var(--po-font-sans)',
      }}
    >
      {/* View Section: IDE View vs ADE View */}
      <div
        style={{
          border: '1px solid var(--po-border-subtle)',
          borderRadius: 10,
          background: 'var(--po-panel)',
          padding: 20,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--po-text)', lineHeight: 1.3 }}>
            View
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)', lineHeight: 1.55 }}>
            Choose your primary workspace layout. ADE View puts chats first with files and tools in
            the right inspector; IDE View opens the classic file-first workspace.
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)', paddingTop: 4 }}>
            Workspace
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <ViewChoiceCard
              view="ide"
              label="IDE View"
              active={prefs.workspaceView === 'ide'}
              onSelect={() => setWorkspaceViewMode('ide')}
            />
            <ViewChoiceCard
              view="ade"
              label="ADE View"
              active={prefs.workspaceView === 'ade'}
              onSelect={() => setWorkspaceViewMode('ade')}
            />
          </div>
        </div>
      </div>

      {/* Left Sidebar Card Mark (ADE) */}
      <div
        style={{
          border: '1px solid var(--po-border-subtle)',
          borderRadius: 10,
          background: 'var(--po-panel)',
          padding: 20,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>
            Split card indicator
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            How multi-pane cards appear in the ADE left sidebar.
          </div>
        </div>

        <div
          role="group"
          aria-label="Split card indicator"
          style={{
            padding: 2,
            borderRadius: 7,
            background: 'var(--po-control)',
            display: 'inline-flex',
            gap: 2,
          }}
        >
          {cardMarkOptions.map(option => {
            const active = prefs.leftSidebarCardMark === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setLeftSidebarCardMark(option.id)}
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 5,
                  border: 'none',
                  background: active ? 'var(--po-selected)' : 'transparent',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 13,
                  lineHeight: '17px',
                  fontWeight: active ? 500 : 400,
                  cursor: 'default',
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Left Sidebar Layout (5 Rust layouts) */}
      <div
        style={{
          border: '1px solid var(--po-border-subtle)',
          borderRadius: 10,
          background: 'var(--po-panel)',
          padding: 20,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>
            Left sidebar layout
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            Choose how Cloud Computers and chats are organized in the ADE sidebar.
          </div>
        </div>

        <div
          role="group"
          aria-label="Left sidebar layout"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          {layoutOptions.map(option => {
            const active = prefs.leftSidebarLayout === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                title={option.hint}
                onClick={() => setLeftSidebarLayout(option.id)}
                style={{
                  height: 28,
                  padding: '0 10px',
                  borderRadius: 6,
                  border: `1px solid ${active ? 'var(--po-ade-choice-border-active)' : 'var(--po-border-subtle)'}`,
                  background: active ? 'var(--po-selected)' : 'var(--po-control)',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 12,
                  fontWeight: active ? 500 : 400,
                  cursor: 'default',
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {layoutSubOptions(prefs.leftSidebarLayout).map(row => (
          <SubOptionRow
            key={row.option}
            title={row.title}
            choices={row.choices}
            value={prefs[row.option]}
            onChange={value => setSidebarLayoutOption(row.option, value)}
          />
        ))}
      </div>
    </div>
  );
}

interface SubOption {
  option: SidebarLayoutOption;
  title: string;
  choices: readonly [{ value: boolean; label: string }, { value: boolean; label: string }];
}

const ROW_STYLE_CHOICES = [
  { value: false, label: 'Single-line' },
  { value: true, label: 'Two-line' },
] as const;

/** The desktop's per-layout rows (`ade_sidebar` in workspace_view_settings_view.rs). */
function layoutSubOptions(layout: AdeSidebarLayoutMode): SubOption[] {
  switch (layout) {
    case 'machine_sections':
    case 'two_line':
      return [
        {
          option: 'leftSidebarHideComputerLogo',
          title: 'Computer logo',
          choices: [
            { value: false, label: 'Show' },
            { value: true, label: 'Hide' },
          ],
        },
        {
          option: 'leftSidebarSectionPreviewCap',
          title: 'Chats per computer',
          choices: [
            { value: true, label: 'Top 3' },
            { value: false, label: 'All' },
          ],
        },
      ];
    case 'computer_rail':
      return [{ option: 'leftSidebarRailTwoLine', title: 'Single-computer rows', choices: ROW_STYLE_CHOICES }];
    case 'computer_grid':
      return [{ option: 'leftSidebarGridTwoLine', title: 'Single-computer rows', choices: ROW_STYLE_CHOICES }];
    default:
      return [];
  }
}

function SubOptionRow({
  title,
  choices,
  value,
  onChange,
}: {
  title: string;
  choices: SubOption['choices'];
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        paddingTop: 10,
        borderTop: '1px solid var(--po-border-subtle)',
      }}
    >
      <div style={{ fontSize: 13, color: 'var(--po-text)' }}>{title}</div>
      <div
        role="group"
        aria-label={title}
        style={{ padding: 2, borderRadius: 7, background: 'var(--po-control)', display: 'inline-flex', gap: 2 }}
      >
        {choices.map(choice => {
          const active = value === choice.value;
          return (
            <button
              key={choice.label}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(choice.value)}
              style={{
                height: 26,
                padding: '0 8px',
                borderRadius: 5,
                border: 'none',
                background: active ? 'var(--po-selected)' : 'transparent',
                color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                fontFamily: 'var(--po-font-sans)',
                fontSize: 13,
                lineHeight: '17px',
                fontWeight: active ? 500 : 400,
                cursor: 'default',
              }}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
