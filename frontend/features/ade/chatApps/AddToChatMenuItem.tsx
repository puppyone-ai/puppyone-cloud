'use client';

/**
 * "Add to chat" in a Cloud Machine's menu (desktop `add_to_chat_item`): each
 * chat app this Cloud offers in a submenu, so one press lands on that app's
 * steps; a plain item while the apps are not known yet.
 */
import React, { useState } from 'react';
import { ChevronRight, MessageCircle } from 'lucide-react';
import { useAdeI18n } from '../i18n';
import type { ChatPlatform } from './api';
import { PlatformMark, usePlatformName } from './chatParts';
import { useChatPlatforms } from './platformsCache';

export function AddToChatMenuItem({
  projectId,
  onPick,
}: {
  projectId: string;
  onPick: (platform: ChatPlatform | null) => void;
}) {
  const { t } = useAdeI18n();
  const name = usePlatformName();
  const platforms = useChatPlatforms(projectId);
  const [open, setOpen] = useState(false);
  if (!platforms || platforms.length === 0) {
    return (
      <button type="button" role="menuitem" className="ade-menu-item" onClick={() => onPick(null)}>
        <MessageCircle size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('chat.addToChat')}</span>
      </button>
    );
  }
  return (
    <div className="ade-submenu-anchor" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className="ade-menu-item"
        onClick={() => setOpen(o => !o)}
      >
        <MessageCircle size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('chat.addToChat')}</span>
        <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)' }} />
      </button>
      {open && (
        <div className="ade-popover-menu ade-submenu-popover" role="menu">
          {platforms.map(platform => (
            <button
              key={platform}
              type="button"
              role="menuitem"
              className="ade-menu-item"
              onClick={() => onPick(platform)}
            >
              <PlatformMark platform={platform} size={14} />
              <span className="ade-menu-item-label">{name(platform)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
