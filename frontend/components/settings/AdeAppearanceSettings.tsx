'use client';

import React, { useEffect } from 'react';
import {
  setAdeLanguage,
  setAdeLoadingStyle,
  setAdeSubTheme,
  resolveAdeLanguage,
  setAdeUiScale,
  useWorkspacePreferences,
  type AdeLanguage,
  type AdeLoadingStyle,
  type AdeSubTheme,
  type AdeUiScale,
} from '@/lib/workspacePreferences';

const SUB_THEMES: readonly { id: AdeSubTheme; label: string; desc: string }[] = [
  { id: 'neutral', label: 'Neutral', desc: 'Crisp default studio surface' },
  { id: 'warm', label: 'Warm', desc: 'Soft editorial paper warmth' },
  { id: 'graphite', label: 'Graphite', desc: 'High-contrast slate chrome' },
  { id: 'github', label: 'GitHub', desc: 'Cool developer-grade contrast' },
  { id: 'newspaper', label: 'Newspaper', desc: 'Ink-first minimal print tone' },
];

const UI_SCALES: readonly { id: AdeUiScale; label: string }[] = [
  { id: 'small', label: 'Small' },
  { id: 'medium', label: 'Medium' },
  { id: 'large', label: 'Large' },
];

const LANGUAGES: readonly { id: AdeLanguage; label: string }[] = [
  { id: 'system', label: 'System · 跟随系统' },
  { id: 'en', label: 'English' },
  { id: 'zh', label: '简体中文' },
];

const LOADING_STYLES: readonly { id: AdeLoadingStyle; label: string }[] = [
  { id: 'rounded', label: 'Rounded' },
  { id: 'dither', label: 'Dither' },
];

export function AdeAppearanceSettings() {
  const prefs = useWorkspacePreferences();

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = resolveAdeLanguage(prefs.adeLanguage) === 'zh' ? 'zh-CN' : 'en';
    }
  }, [prefs.adeLanguage]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontFamily: 'var(--po-font-sans)' }}>
      {/* Surface palette (5 Rust Sub-Themes) */}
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
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--po-text)' }}>
            Surface palette
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            Select an ADE surface sub-theme for light and dark modes.
          </div>
        </div>

        <div role="group" aria-label="Surface palette" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {SUB_THEMES.map(theme => {
            const active = prefs.adeSubTheme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                aria-pressed={active}
                title={theme.desc}
                onClick={() => setAdeSubTheme(theme.id)}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 6,
                  border: `1px solid ${active ? 'var(--po-ade-choice-border-active)' : 'var(--po-border-subtle)'}`,
                  background: active ? 'var(--po-selected)' : 'var(--po-control)',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 12,
                  fontWeight: active ? 500 : 400,
                  cursor: 'pointer',
                }}
              >
                {theme.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Text size (3 Rust UI scales) */}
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
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>Text size</div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            Adjust typography density across chat and inspector panels.
          </div>
        </div>

        <div
          role="group"
          aria-label="Text size"
          style={{
            padding: 2,
            borderRadius: 7,
            background: 'var(--po-control)',
            display: 'inline-flex',
            gap: 2,
          }}
        >
          {UI_SCALES.map(scale => {
            const active = prefs.adeUiScale === scale.id;
            return (
              <button
                key={scale.id}
                type="button"
                aria-pressed={active}
                onClick={() => setAdeUiScale(scale.id)}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 5,
                  border: 'none',
                  background: active ? 'var(--po-selected)' : 'transparent',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 12,
                  fontWeight: active ? 500 : 400,
                  cursor: 'pointer',
                }}
              >
                {scale.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Language switcher */}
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
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>Language</div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            Switch display language for ADE workspace labels.
          </div>
        </div>

        <div
          role="group"
          aria-label="Language"
          style={{
            padding: 2,
            borderRadius: 7,
            background: 'var(--po-control)',
            display: 'inline-flex',
            gap: 2,
          }}
        >
          {LANGUAGES.map(lang => {
            const active = prefs.adeLanguage === lang.id;
            return (
              <button
                key={lang.id}
                type="button"
                aria-pressed={active}
                onClick={() => setAdeLanguage(lang.id)}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 5,
                  border: 'none',
                  background: active ? 'var(--po-selected)' : 'transparent',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 12,
                  fontWeight: active ? 500 : 400,
                  cursor: 'pointer',
                }}
              >
                {lang.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Loading animation style (Rounded Gather/Relay vs Ordered Dither) */}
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
            Loading style
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            Choose smooth rounded motion or 8×8 Bayer ordered-dither lattice.
          </div>
        </div>

        <div
          role="group"
          aria-label="Loading style"
          style={{
            padding: 2,
            borderRadius: 7,
            background: 'var(--po-control)',
            display: 'inline-flex',
            gap: 2,
          }}
        >
          {LOADING_STYLES.map(styleOpt => {
            const active = prefs.adeLoadingStyle === styleOpt.id;
            return (
              <button
                key={styleOpt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setAdeLoadingStyle(styleOpt.id)}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 5,
                  border: 'none',
                  background: active ? 'var(--po-selected)' : 'transparent',
                  color: active ? 'var(--po-text)' : 'var(--po-text-muted)',
                  fontFamily: 'var(--po-font-sans)',
                  fontSize: 12,
                  fontWeight: active ? 500 : 400,
                  cursor: 'pointer',
                }}
              >
                {styleOpt.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
