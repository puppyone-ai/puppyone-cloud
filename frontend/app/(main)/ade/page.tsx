'use client';

import React, { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';

export default function AdePage() {
  const router = useRouter();
  const { workspaceView } = useWorkspacePreferences();

  useEffect(() => {
    if (workspaceView === 'ide') {
      router.replace('/home');
    }
  }, [router, workspaceView]);

  if (workspaceView === 'ide') {
    return null;
  }

  return <AdeWorkspaceShell initialView="home" />;
}
