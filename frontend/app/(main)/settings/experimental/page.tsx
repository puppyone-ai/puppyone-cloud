'use client';

import React from 'react';
import { ExperimentalViewSettings } from '@/components/settings/ExperimentalViewSettings';

export default function ExperimentalSettingsPage() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <header
        style={{
          height: 46,
          padding: '0 24px',
          borderBottom: '1px solid var(--po-border)',
          display: 'flex',
          alignItems: 'center',
          fontSize: 13,
          fontWeight: 500,
          color: 'var(--po-text)',
          fontFamily: 'var(--po-font-sans)',
          flexShrink: 0,
        }}
      >
        Experimental
      </header>
      <div style={{ flex: 1, overflowY: 'auto', padding: 24, maxWidth: 680 }}>
        <ExperimentalViewSettings />
      </div>
    </div>
  );
}
