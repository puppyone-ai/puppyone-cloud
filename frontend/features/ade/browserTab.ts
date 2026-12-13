/**
 * A browser tab opened on the person's click, before any request: a page
 * opened after an `await` is blocked as a pop-up. Navigate it once the URL
 * is known; close it if no URL came.
 */
export function preopenedPage() {
  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  if (win) win.opener = null;
  let used = false;
  return {
    open(url: string) {
      used = true;
      if (win && !win.closed) win.location.href = url;
      else window.open(url, '_blank', 'noopener,noreferrer');
    },
    closeIfUnused() {
      if (!used && win && !win.closed) win.close();
    },
  };
}
