import { describe, expect, it } from 'vitest';
import {
  RfbFramebuffer,
  encodeFramebufferUpdateRequest,
  encodeSetDesktopSize,
} from '@/features/ade/screen/rfbDecoder';
import {
  ScreenInputState,
  XK_SHIFT_L,
  fitRect,
  keyEventToKeysym,
  mapPointer,
} from '@/features/ade/screen/keys';
import { buildScreenWebSocketUrl } from '@/features/ade/screen/rfbClient';

describe('Cloud Screen RFB 3.8 Decoder & Input Parity', () => {
  it('computes exact aspect-fit geometry and pointer coordinate mapping', () => {
    const fit = fitRect(1000, 1000, 1920, 1080);
    expect(fit).not.toBeNull();
    expect(fit!.width).toBeCloseTo(1000, 2);
    expect(fit!.height).toBeCloseTo(562.5, 2);
    expect(fit!.y).toBeCloseTo(218.75, 2);

    const mapped = mapPointer(
      { left: 100, top: 50, width: 1000, height: 1000 },
      600,
      550,
      1920,
      1080,
    );
    expect(mapped).toEqual([960, 540]);

    // S08: corners inside the fitted picture map within 1 remote pixel.
    expect(
      mapPointer({ left: 100, top: 50, width: 1000, height: 1000 }, 100, 50 + 219, 1920, 1080),
    ).toEqual([0, 0]);
    expect(
      mapPointer({ left: 100, top: 50, width: 1000, height: 1000 }, 1100, 50 + 218.75 + 562.5, 1920, 1080),
    ).toEqual([1919, 1079]);

    // S08: letterbox black bars (top/bottom or left/right) return null instead of clamping to edges.
    expect(
      mapPointer({ left: 100, top: 50, width: 1000, height: 1000 }, 600, 100, 1920, 1080),
    ).toBeNull();
    expect(
      mapPointer({ left: 100, top: 50, width: 1000, height: 1000 }, 600, 950, 1920, 1080),
    ).toBeNull();
    // 4:3 picture inside wide 16:9 container -> left & right pillarbox bars return null.
    expect(
      mapPointer({ left: 0, top: 0, width: 1600, height: 900 }, 50, 450, 1024, 768),
    ).toBeNull();
    expect(
      mapPointer({ left: 0, top: 0, width: 1600, height: 900 }, 1550, 450, 1024, 768),
    ).toBeNull();
    expect(
      mapPointer({ left: 0, top: 0, width: 1600, height: 900 }, 800, 450, 1024, 768),
    ).toEqual([512, 384]);
  });

  it('handles overlapping CopyRect shifts and RGBA blitting without corruption', () => {
    const fb = new RfbFramebuffer(4, 3);
    fb.putPixel(0, 0, 1, 2, 3);
    fb.putPixel(1, 0, 4, 5, 6);
    fb.putPixel(0, 1, 7, 8, 9);
    fb.putPixel(1, 1, 10, 11, 12);

    // Overlapping downward + rightward shift: (0,0,2,2) -> (1,1,2,2)
    fb.copyRect({ x: 1, y: 1, w: 2, h: 2 }, { x: 0, y: 0 });
    const idx11 = (4 + 1) * 4;
    expect(Array.from(fb.pixels.slice(idx11, idx11 + 4))).toEqual([1, 2, 3, 255]);
    const idx22 = (2 * 4 + 2) * 4;
    expect(Array.from(fb.pixels.slice(idx22, idx22 + 4))).toEqual([10, 11, 12, 255]);
  });

  it('encodes ExtendedDesktopSize (251) and FramebufferUpdateRequest (3) packets per RFC 6143', () => {
    const resize = encodeSetDesktopSize(1281, 721, 7, 0);
    expect(resize.length).toBe(24);
    expect(resize[0]).toBe(251);
    const view = new DataView(resize.buffer);
    // Clamped & even-aligned
    expect(view.getUint16(2, false)).toBe(1280);
    expect(view.getUint16(4, false)).toBe(720);
    expect(view.getUint32(8, false)).toBe(7);

    const req = encodeFramebufferUpdateRequest(true, 1024, 768);
    expect(Array.from(req)).toEqual([3, 1, 0, 0, 0, 0, 4, 0, 3, 0]);
  });

  it('maps keyboard strokes to X11 keysyms and releases all held state on blur', () => {
    expect(keyEventToKeysym('Enter')).toBe(0xff0d);
    expect(keyEventToKeysym('Escape')).toBe(0xff1b);
    expect(keyEventToKeysym('A')).toBe(0x41);
    expect(keyEventToKeysym('中')).toBe(0x0100_0000 | '中'.codePointAt(0)!);

    const input = new ScreenInputState();
    const down = input.keyDown({
      key: 'A',
      code: 'KeyA',
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
    });
    expect(down).toEqual([
      { kind: 'key', down: true, keysym: XK_SHIFT_L },
      { kind: 'key', down: true, keysym: 0x41 },
    ]);

    input.buttons = 1;
    input.lastPos = [10, 20];
    expect(input.releaseAll()).toEqual([
      { kind: 'key', down: false, keysym: 0x41 },
      { kind: 'key', down: false, keysym: XK_SHIFT_L },
      { kind: 'pointer', mask: 0, x: 10, y: 20 },
    ]);
  });

  it('derives ws:// / wss:// Cloud Screen stream URL from API_BASE_URL', () => {
    const url = buildScreenWebSocketUrl('proj-123');
    expect(url).toMatch(/^wss?:\/\/.*\/api\/v1\/projects\/proj-123\/workbench\/screen\/stream$/);
  });
});
