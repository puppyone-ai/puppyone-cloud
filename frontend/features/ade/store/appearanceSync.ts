'use client';

/**
 * Keeps each Cloud Machine's look in step with `projects.appearance`, like
 * the desktop's `sync_cloud_appearances` + `set_computer_identity`:
 * - the cloud copy, when present, replaces the local one;
 * - a look the person changes here is saved back (`PUT /projects/{id}`) by
 *   members who may manage the machine; keys newer clients added survive.
 */
import { useEffect, useRef } from 'react';
import { projectAllows, updateProject, type ProjectAppearance, type ProjectInfo } from '@/lib/projectsApi';
import { identityFromAppearance, identityToAppearance, sameLook } from '../computer/cloudAppearance';
import type { AdeLibraryStore } from './libraryStore';

export function useCloudAppearanceSync(library: AdeLibraryStore, projects: readonly ProjectInfo[]) {
  const latest = useRef(new Map<string, ProjectInfo>());
  /** Saves in flight per machine: a stale list must not undo the person's change. */
  const saving = useRef(new Map<string, number>());

  useEffect(() => {
    latest.current = new Map(projects.map(p => [p.id, p]));
    for (const project of projects) {
      if (!project.appearance || saving.current.has(project.id)) continue;
      const existing = library.getSnapshot().identities[project.id] ?? null;
      const next = identityFromAppearance(project.id, project.appearance, existing);
      if (!sameLook(existing, next)) library.storeIdentity(project.id, next);
    }
  }, [library, projects]);

  useEffect(
    () =>
      library.onIdentityEdited((projectId, identity) => {
        const project = latest.current.get(projectId);
        if (!project || !projectAllows(project, 'project.settings.manage')) return;
        const appearance = identityToAppearance(identity, project.appearance);
        latest.current.set(projectId, { ...project, appearance });
        saving.current.set(projectId, (saving.current.get(projectId) ?? 0) + 1);
        void updateProject(projectId, { appearance })
          .then(updated => {
            const current = latest.current.get(projectId);
            if (current && updated?.appearance) {
              latest.current.set(projectId, { ...current, appearance: updated.appearance as ProjectAppearance });
            }
          })
          .catch(() => {
            // The look stays on this device; the next change tries again.
          })
          .finally(() => {
            const left = (saving.current.get(projectId) ?? 1) - 1;
            if (left > 0) saving.current.set(projectId, left);
            else saving.current.delete(projectId);
          });
      }),
    [library],
  );
}
