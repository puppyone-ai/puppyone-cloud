import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentRun } from '@/features/agent/runtime/types';

/** Per-pane stickiness. A layout change isn't an explicit request to leave the live edge. */
export function useTranscriptScroll(tail: AgentRun | undefined) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const previousTail = useRef(tail);
  const viewport = useRef<{ width: number; height: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = useState(false);
  const [fadeOpacity, setFadeOpacity] = useState(0);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    setUnreadWhileScrolled(false);
  }, []);

  useEffect(() => {
    const previous = previousTail.current;
    previousTail.current = tail;
    if (atBottom) scrollToBottom();
    else if (tail && (tail.id !== previous?.id || tail.snapshot.text !== previous.snapshot.text)) {
      setUnreadWhileScrolled(true);
    }
  }, [atBottom, scrollToBottom, tail]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      viewport.current = { width: el.clientWidth, height: el.clientHeight };
      if (atBottom) scrollToBottom();
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [atBottom, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // Browser scroll anchoring can fire before ResizeObserver on a viewport change.
    const size = viewport.current;
    if (atBottom && size && (size.width !== el.clientWidth || size.height !== el.clientHeight)) {
      scrollToBottom();
      return;
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance < (atBottom ? 96 : 24);
    if (pinned) setUnreadWhileScrolled(false);
    setAtBottom(pinned);
    setFadeOpacity(Math.min(1, Math.max(0, el.scrollTop / 24)));
  };
  return { scrollRef, handleScroll, scrollToBottom, atBottom, unreadWhileScrolled, fadeOpacity };
}
