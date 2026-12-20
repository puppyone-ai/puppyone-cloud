'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** Animate only paragraphs appended during this stream. Restored history paints at full height. */
export function StreamingProse({ streaming, children }: { streaming: boolean; children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const parent = element.current;
    if (!parent || !streaming || typeof MutationObserver === 'undefined' ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const animations = new Set<Animation>();
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLParagraphElement) || !node.animate || !node.isConnected) continue;
          const height = node.offsetHeight;
          if (!height) continue;
          const animation = node.animate([
            { height: '0px', opacity: 0, overflow: 'hidden' },
            { height: height + 'px', opacity: 1, overflow: 'hidden' },
          ], { duration: 140, easing: 'ease-out' });
          animations.add(animation);
          animation.onfinish = () => animations.delete(animation);
        }
      }
    });
    observer.observe(parent, { childList: true });
    return () => {
      observer.disconnect();
      for (const animation of animations) animation.cancel();
    };
  }, [streaming]);
  return <div ref={element} className="ade-assistant-prose">{children}</div>;
}
