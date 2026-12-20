'use client';

import { useSettingsLabels, type SettingsKey } from './workspaceLabels';
import React from 'react';
import { Bot, Folder } from 'lucide-react';
import {
  setLeftSidebarCardMark,
  setLeftSidebarLayout,
  setSidebarLayoutOption,
  useSelectWorkspaceView,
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
  const t = useSettingsLabels();
  const selectView = useSelectWorkspaceView();

  const cardMarkOptions: { id: AdeSidebarCardMark; label: SettingsKey }[] = [
    { id: 'minimap', label: 'settings.minimap' },
    { id: 'badge', label: 'settings.badge' },
  ];

  const layoutOptions: { id: AdeSidebarLayoutMode; label: SettingsKey; hint: SettingsKey }[] = [
    { id: 'default', label: 'settings.tree', hint: 'settings.treeHint' },
    { id: 'computer_rail', label: 'settings.rail', hint: 'settings.railHint' },
    { id: 'computer_grid', label: 'settings.grid', hint: 'settings.gridHint' },
    { id: 'machine_sections', label: 'settings.sections', hint: 'settings.sectionsHint' },
    { id: 'two_line', label: 'settings.two', hint: 'settings.twoHint' },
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
            {t('settings.view')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)', lineHeight: 1.55 }}>
            {t('settings.viewHint')}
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
            {t('settings.workspace')}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <ViewChoiceCard
              view="ide"
              label={t('settings.ide')}
              active={prefs.workspaceView === 'ide'}
              onSelect={() => selectView('ide')}
            />
            <ViewChoiceCard
              view="ade"
              label={t('settings.ade')}
              active={prefs.workspaceView === 'ade'}
              onSelect={() => selectView('ade')}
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
            {t('settings.splitMark')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.splitHint')}
          </div>
        </div>

        <div
          role="group"
          aria-label={t('settings.splitMark')}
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
                {t(option.label)}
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
            {t('settings.sidebar')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.sidebarHint')}
          </div>
        </div>

        <div
          role="group"
          aria-label={t('settings.sidebar')}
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
                title={t(option.hint)}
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
                {t(option.label)}
              </button>
            );
          })}
        </div>

        {layoutSubOptions(prefs.leftSidebarLayout).map(row => (
          <SubOptionRow
            key={row.option}
            title={t(row.title)}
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
  title: SettingsKey;
  choices: readonly [{ value: boolean; label: SettingsKey }, { value: boolean; label: SettingsKey }];
}

const ROW_STYLE_CHOICES = [
  { value: false, label: 'settings.one' },
  { value: true, label: 'settings.two' },
] as const;

/** The desktop's per-layout rows (`ade_sidebar` in workspace_view_settings_view.rs). */
function layoutSubOptions(layout: AdeSidebarLayoutMode): SubOption[] {
  switch (layout) {
    case 'machine_sections':
    case 'two_line':
      return [
        {
          option: 'leftSidebarHideComputerLogo',
          title: 'settings.computerLogo',
          choices: [
            { value: false, label: 'settings.show' },
            { value: true, label: 'settings.hide' },
          ],
        },
        {
          option: 'leftSidebarSectionPreviewCap',
          title: 'settings.chats',
          choices: [
            { value: true, label: 'settings.topThree' },
            { value: false, label: 'settings.all' },
          ],
        },
      ];
    case 'computer_rail':
      return [{ option: 'leftSidebarRailTwoLine', title: 'settings.rowStyle', choices: ROW_STYLE_CHOICES }];
    case 'computer_grid':
      return [{ option: 'leftSidebarGridTwoLine', title: 'settings.rowStyle', choices: ROW_STYLE_CHOICES }];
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
  const t = useSettingsLabels();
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
              {t(choice.label)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
