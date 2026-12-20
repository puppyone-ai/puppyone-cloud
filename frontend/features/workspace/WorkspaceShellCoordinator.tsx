'use client';

import React, { Suspense, useMemo } from 'react';
import { useSearchParams, useSelectedLayoutSegments } from 'next/navigation';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import { AdeLoadingArea } from '@/features/ade/loading/AdeLoadingMark';

const ADE_OWNED_TOP_SEGMENTS = new Set(['home', 'projects', 'ade']);

function CoordinatorInner({ ideShell }: { ideShell: React.ReactNode }) {
  const { workspaceView } = useWorkspacePreferences();
  const selectedSegments = useSelectedLayoutSegments();
  const searchParams = useSearchParams();

  const segments = useMemo(
    () => (selectedSegments ?? []).filter(segment => !segment.startsWith('(')),
    [selectedSegments],
  );

  const topSegment = segments[0] ?? 'home';
  const routeProjectId = topSegment === 'projects' && segments[1] ? segments[1] : null;
  const routeSessionId = searchParams?.get('session') ?? null;
  const routeView = topSegment === 'projects' && routeProjectId ? 'computer' : 'home';

  if (workspaceView === 'ade' && ADE_OWNED_TOP_SEGMENTS.has(topSegment)) {
    return (
      <AdeWorkspaceShell
        initialView={routeView}
        initialProjectId={routeProjectId}
        initialSessionId={routeSessionId}
      />
    );
  }

  return <>{ideShell}</>;
}

/**
 * Unified Dual-Core Outer Shell Coordinator (mirrors Rust `src/app/views.rs`).
 *
 * Cleanly switches between:
 * - `ADE View` (`workspaceView === 'ade'`, the default like the desktop): mounts the standalone
 *   Space-scoped `AdeWorkspaceShell` directly on `/home` and `/projects/*`
 *   without touching or remounting the legacy IDE shell.
 * - `IDE View` (`workspaceView === 'ide'`, selectable under Settings › Experimental): renders the classic file-first
 *   IDE shell (`ideShell`) 100% untouched.
 *
 * Management routes (`/team`, `/billing`, `/templates`, `/settings/*`) always
 * render inside the classic chrome so links stay directly accessible.
 */
export function WorkspaceShellCoordinator({
  ideShell,
}: {
  ideShell: React.ReactNode;
}) {
  return (
    <Suspense
      fallback={
        <div
          aria-busy="true"
          style={{
            width: '100%',
            height: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--po-canvas)',
          }}
        >
          <AdeLoadingArea size="md" />
        </div>
      }
    >
      <CoordinatorInner ideShell={ideShell} />
    </Suspense>
  );
}
