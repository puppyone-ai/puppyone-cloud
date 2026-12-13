/** Run inside the rendered fixture. Check actual painted positions, not jsdom dimensions. */
export async function checkLayout() {
  await document.fonts.ready;
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const failures: string[] = [];
  const params = new URLSearchParams(location.search);
  const panes = [...document.querySelectorAll<HTMLElement>('.ade-pane')];
  const count = params.has('split') ? 2 : 1;
  if (panes.length !== count) failures.push(`Expected ${count} panes, found ${panes.length}`);
  const theme = getComputedStyle(document.querySelector('.ade-shell')!);
  const red = (color: string) => Number(color.match(/\d+/)?.[0]);
  const contrast = red(theme.color) - red(theme.backgroundColor);
  if ((params.has('dark') ? contrast : -contrast) < 100) failures.push('Theme foreground/background reversed or too faint');
  for (const [index, pane] of panes.entries()) {
    const name = index ? 'Bravo' : 'Alpha';
    const check = (ok: boolean, what: string) => { if (!ok) failures.push(`${name}: ${what}`); };
    const bounds = pane.getBoundingClientRect();
    const scroll = pane.querySelector<HTMLElement>('.ade-transcript-scroll')!;
    const reply = pane.querySelector<HTMLElement>('.ade-assistant-prose strong')!;
    const composer = pane.querySelector('.ade-composer-frame')!.getBoundingClientRect();
    const send = pane.querySelector('.ade-composer-primary-btn')!.getBoundingClientRect();
    const input = pane.querySelector('textarea')!;
    const end = reply.getBoundingClientRect();
    check(reply.textContent === `${name} 完成`, 'wrong reply');
    check(input.placeholder.includes(params.has('zh') ? '提问' : 'Ask'), 'incorrect locale');
    check(scroll.scrollHeight > scroll.clientHeight, 'fixture should be scrollable');
    check(scroll.scrollWidth <= scroll.clientWidth + 1, 'code or table overflows chat');
    check(Math.abs(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) < 2, 'not pinned to latest');
    check(end.height > 0 && end.top >= scroll.getBoundingClientRect().top && end.bottom <= composer.top, 'reply clipped');
    check(composer.bottom <= innerHeight && composer.width > 0 && send.width > 0 &&
      send.left >= bounds.left && send.right <= bounds.right && send.bottom <= composer.bottom, 'composer clipped');
    check(Boolean(pane.querySelector('.ade-md-table') && pane.querySelector('.ade-code-pre')), 'missing table/code block');
    const hit = document.elementFromPoint(end.x + end.width / 2, end.y + end.height / 2);
    check(Boolean(hit && reply.contains(hit)), 'last line covered by another layer');
    if (index) check(panes[index - 1]!.getBoundingClientRect().right <= bounds.left + 1, 'panes overlap');
  }
  return failures;
}
