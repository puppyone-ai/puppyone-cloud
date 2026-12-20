'use client';

import { useSettingsLabels, type SettingsKey } from './workspaceLabels';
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

const SUB_THEMES: readonly { id: AdeSubTheme; label: SettingsKey; desc: SettingsKey }[] = [
  { id: 'neutral', label: 'settings.neutral', desc: 'settings.neutralHint' },
  { id: 'warm', label: 'settings.warm', desc: 'settings.warmHint' },
  { id: 'graphite', label: 'settings.graphite', desc: 'settings.graphiteHint' },
  { id: 'github', label: 'settings.github', desc: 'settings.githubHint' },
  { id: 'newspaper', label: 'settings.newspaper', desc: 'settings.newspaperHint' },
];

const UI_SCALES: readonly { id: AdeUiScale; label: SettingsKey }[] = [
  { id: 'small', label: 'settings.small' },
  { id: 'medium', label: 'settings.medium' },
  { id: 'large', label: 'settings.large' },
];

const LANGUAGES: readonly { id: AdeLanguage; label: string }[] = [
  { id: 'system', label: 'System · 跟随系统' },
  { id: 'en', label: 'English' },
  { id: 'zh', label: '简体中文' },
];

const LOADING_STYLES: readonly { id: AdeLoadingStyle; label: SettingsKey }[] = [
  { id: 'rounded', label: 'settings.rounded' },
  { id: 'dither', label: 'settings.dither' },
];

export function AdeAppearanceSettings() {
  const prefs = useWorkspacePreferences();
  const t = useSettingsLabels();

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
            {t('settings.palette')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.paletteHint')}
          </div>
        </div>

        <div role="group" aria-label={t('settings.palette')} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {SUB_THEMES.map(theme => {
            const active = prefs.adeSubTheme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                aria-pressed={active}
                title={t(theme.desc)}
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
                {t(theme.label)}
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
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>{t('settings.size')}</div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.sizeHint')}
          </div>
        </div>

        <div
          role="group"
          aria-label={t('settings.size')}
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
                {t(scale.label)}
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
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--po-text)' }}>{t('settings.language')}</div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.languageHint')}
          </div>
        </div>

        <div
          role="group"
          aria-label={t('settings.language')}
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
            {t('settings.loading')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--po-text-muted)' }}>
            {t('settings.loadingHint')}
          </div>
        </div>

        <div
          role="group"
          aria-label={t('settings.loading')}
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
                {t(styleOpt.label)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
