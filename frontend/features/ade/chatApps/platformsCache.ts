/**
 * The chat apps each Cloud Machine's Cloud offers, remembered for the
 * session so "Add to chat" can list them as a submenu (desktop
 * `ChatSessionIndex::platforms`). Unknown until read once.
 */
import { useEffect, useState } from 'react';
import { chatAppsApi, type ChatPlatform } from './api';

const known = new Map<string, ChatPlatform[]>();
const reading = new Map<string, Promise<ChatPlatform[]>>();

export function rememberPlatforms(projectId: string, platforms: ChatPlatform[]) {
  known.set(projectId, platforms);
}

export function forgetPlatformsForTest() {
  known.clear();
  reading.clear();
}

function readPlatforms(projectId: string): Promise<ChatPlatform[]> {
  let pending = reading.get(projectId);
  if (!pending) {
    pending = chatAppsApi
      .chats(projectId)
      .then(overview => {
        rememberPlatforms(projectId, overview.platforms);
        return overview.platforms;
      })
      .catch(() => [] as ChatPlatform[])
      .finally(() => reading.delete(projectId));
    reading.set(projectId, pending);
  }
  return pending;
}

/** The apps offered for `projectId`; `null` while not known. */
export function useChatPlatforms(projectId: string): ChatPlatform[] | null {
  const [platforms, setPlatforms] = useState<ChatPlatform[] | null>(() => known.get(projectId) ?? null);
  useEffect(() => {
    let live = true;
    const cached = known.get(projectId);
    if (cached) setPlatforms(cached);
    else void readPlatforms(projectId).then(list => live && setPlatforms(list));
    return () => {
      live = false;
    };
  }, [projectId]);
  return platforms;
}
