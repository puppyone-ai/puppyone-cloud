'use client';

import React, { Suspense, useMemo } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { parseWorkspaceLocation } from './navigation/routes';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import { AdeLoadingArea } from '@/features/ade/loading/AdeLoadingMark';

const ADE_OWNED_TOP_SEGMENTS = new Set(['home', 'projects', 'ade']);

function CoordinatorInner({ ideShell }: { ideShell: React.ReactNode }) {
  const { workspaceView } = useWorkspacePreferences();
  const pathname = usePathname() ?? '/home';
  const searchParams = useSearchParams();
  const search = searchParams?.toString() ?? '';
  const location = useMemo(() => parseWorkspaceLocation(pathname, search), [pathname, search]);
  const [, topSegment, , surface] = pathname.split('/');
  const routeProjectId = location?.projectId ?? null;
  const management = topSegment === 'projects' && surface && surface !== 'data';
  const routeSessionId = searchParams?.get('session') ?? null;
  const routeView = topSegment === 'projects' && routeProjectId ? 'computer' : 'home';

  if (workspaceView === 'ade' && !management && ADE_OWNED_TOP_SEGMENTS.has(topSegment || 'home')) {
    return (
      <AdeWorkspaceShell
        initialLocation={location}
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
 *   Space-scoped `AdeWorkspaceShell` directly on `/home` and `/projects/:id/data/*`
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
