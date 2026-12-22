/**
 * Aspect-fit screen geometry and DOM keyboard/mouse translation to X11 keysyms
 * and RFB button masks (`RFC 6143` §7.5.4–7.5.5). Exact port of Rust `screen/keys.rs`.
 */

export const XK_SHIFT_L = 0xffe1;
export const XK_CONTROL_L = 0xffe3;
export const XK_ALT_L = 0xffe9;
export const XK_SUPER_L = 0xffeb;

export type RfbCommand =
  | { kind: 'pointer'; mask: number; x: number; y: number }
  | { kind: 'key'; down: boolean; keysym: number }
  | { kind: 'resize'; width: number; height: number };

export interface FitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function fitRect(vw: number, vh: number, fw: number, fh: number): FitRect | null {
  if (vw <= 1 || vh <= 1 || fw <= 0 || fh <= 0) return null;
  const scale = Math.min(vw / fw, vh / fh);
  const width = Math.max(1, fw * scale);
  const height = Math.max(1, fh * scale);
  return {
    x: Math.max(0, (vw - width) * 0.5),
    y: Math.max(0, (vh - height) * 0.5),
    width,
    height,
  };
}

/**
 * Map a DOM pointer coordinate inside the viewport container to remote pixel
 * coordinates `[rx, ry]` ONLY when the pointer lands inside the aspect-fit
 * picture rectangle. Letterbox / black-bar areas return `null` so out-of-bounds
 * clicks, hovers and wheel events never clamp to remote screen edges (S08).
 */
export function mapPointer(
  bounds: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  clientX: number,
  clientY: number,
  fw: number,
  fh: number,
): [number, number] | null {
  const fit = fitRect(bounds.width, bounds.height, fw, fh);
  if (!fit) return null;
  const localX = clientX - bounds.left - fit.x;
  const localY = clientY - bounds.top - fit.y;
  if (localX < 0 || localY < 0 || localX > fit.width || localY > fit.height) {
    return null;
  }
  const rx = Math.max(0, Math.min(fw - 1, Math.round((localX / fit.width) * fw)));
  const ry = Math.max(0, Math.min(fh - 1, Math.round((localY / fit.height) * fh)));
  return [rx, ry];
}

export function domButtonBit(button: number): number | null {
  if (button === 0) return 1 << 0; // left
  if (button === 1) return 1 << 1; // middle
  if (button === 2) return 1 << 2; // right
  return null;
}

const NAMED_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift: XK_SHIFT_L,
  Control: XK_CONTROL_L,
  Alt: XK_ALT_L,
  Meta: XK_SUPER_L,
  ' ': 0x0020,
};

export function unicodeToKeysym(codePoint: number): number {
  if ((codePoint >= 0x20 && codePoint <= 0x7e) || (codePoint >= 0xa0 && codePoint <= 0xff)) {
    return codePoint;
  }
  return 0x0100_0000 | codePoint;
}

export function keyEventToKeysym(key: string): number | null {
  if (key in NAMED_KEYSYMS) return NAMED_KEYSYMS[key];
  const chars = Array.from(key);
  if (chars.length !== 1) return null;
  const cp = chars[0].codePointAt(0);
  if (cp === undefined || cp < 0x20) return null;
  return unicodeToKeysym(cp);
}

/** Tracks depressed keys/modifiers/buttons so focus loss cleanly releases everything. */
export class ScreenInputState {
  buttons = 0;
  lastPos: [number, number] = [0, 0];
  private shift = false;
  private control = false;
  private alt = false;
  private heldKeys = new Map<string, number>();

  private syncModifiers(
    mods: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean },
    out: RfbCommand[],
  ) {
    if (this.shift !== mods.shiftKey) {
      this.shift = mods.shiftKey;
      out.push({ kind: 'key', down: mods.shiftKey, keysym: XK_SHIFT_L });
    }
    if (this.control !== mods.ctrlKey) {
      this.control = mods.ctrlKey;
      out.push({ kind: 'key', down: mods.ctrlKey, keysym: XK_CONTROL_L });
    }
    if (this.alt !== mods.altKey) {
      this.alt = mods.altKey;
      out.push({ kind: 'key', down: mods.altKey, keysym: XK_ALT_L });
    }
  }

  keyDown(e: { key: string; code: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean }): RfbCommand[] {
    const out: RfbCommand[] = [];
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') {
      this.syncModifiers(e, out);
      return out;
    }
    this.syncModifiers(e, out);
    const sym = keyEventToKeysym(e.key);
    if (sym !== null) {
      this.heldKeys.set(e.code || e.key, sym);
      out.push({ kind: 'key', down: true, keysym: sym });
    }
    return out;
  }

  keyUp(e: { key: string; code: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean }): RfbCommand[] {
    const out: RfbCommand[] = [];
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') {
      this.syncModifiers(e, out);
      return out;
    }
    const lookup = e.code || e.key;
    const sym = this.heldKeys.get(lookup) ?? keyEventToKeysym(e.key);
    this.heldKeys.delete(lookup);
    if (sym !== null) {
      out.push({ kind: 'key', down: false, keysym: sym });
    }
    this.syncModifiers(e, out);
    return out;
  }

  releaseAll(): RfbCommand[] {
    const out: RfbCommand[] = [];
    const held = [...this.heldKeys.values()].reverse();
    this.heldKeys.clear();
    for (const sym of held) {
      out.push({ kind: 'key', down: false, keysym: sym });
    }
    this.syncModifiers({ shiftKey: false, ctrlKey: false, altKey: false }, out);
    if (this.buttons !== 0) {
      this.buttons = 0;
      out.push({ kind: 'pointer', mask: 0, x: this.lastPos[0], y: this.lastPos[1] });
    }
    return out;
  }
}
