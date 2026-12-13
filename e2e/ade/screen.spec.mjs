import { test, expect } from '@playwright/test';
import {
  collectPageErrors,
  ensureInspectorDrawerOpen,
  openAdeSession,
  requireStagingConfig,
} from './support.mjs';

async function openScreenTabAndEnsureAwake(drawer) {
  const screenTab = drawer.locator('.ade-drawer-tabs').getByRole('button', { name: 'Screen', exact: true });
  await expect(screenTab).toBeVisible({ timeout: 15_000 });
  await screenTab.click();

  const upgradeBtn = drawer.getByRole('button', { name: 'Upgrade / Top up', exact: true });
  const activateBtn = drawer.getByRole('button', { name: 'Activate Screen', exact: true });
  const wakeBtn = drawer.getByRole('button', { name: 'Wake it', exact: true });
  const wakeDisplayBtn = drawer.locator('.ade-screen-sleep-glass');
  const connectedLed = drawer.locator('.ade-screen-led[data-phase="connected"]');

  await expect
    .poll(
      async () => {
        if (await upgradeBtn.isVisible()) {
          throw new Error('Cloud Screen is plan-locked on the staging test account (desktop_plan_required).');
        }
        if (await activateBtn.isVisible()) {
          await activateBtn.click();
          return false;
        }
        if (await wakeBtn.isVisible()) {
          await wakeBtn.click();
          return false;
        }
        if (await wakeDisplayBtn.isVisible()) {
          await wakeDisplayBtn.click();
          return false;
        }
        return connectedLed.isVisible();
      },
      {
        timeout: 120_000,
        intervals: [500, 1000, 2000],
        message: 'Cloud Screen did not reach connected phase',
      },
    )
    .toBe(true);
}

async function expectPaintedScreenCanvas(drawer) {
  const canvas = drawer.locator('canvas.ade-screen-canvas');
  await expect(canvas).toBeVisible({ timeout: 30_000 });

  await expect
    .poll(
      async () => {
        return canvas.evaluate(el => {
          const style = window.getComputedStyle(el);
          if (Number.parseFloat(style.opacity || '0') < 0.9) {
            return { ready: false, reason: 'canvas-hidden' };
          }
          if (el.width <= 0 || el.height <= 0) {
            return { ready: false, reason: 'zero-size' };
          }
          const ctx = el.getContext('2d');
          if (!ctx) return { ready: false, reason: 'no-2d-context' };
          const { data } = ctx.getImageData(0, 0, el.width, el.height);
          let opaquePixels = 0;
          let nonBlackPixels = 0;
          const step = Math.max(4, Math.floor(data.length / 4 / 4096) * 4);
          for (let i = 0; i < data.length; i += step) {
            if (data[i + 3] > 0) opaquePixels += 1;
            if (data[i] > 0 || data[i + 1] > 0 || data[i + 2] > 0) nonBlackPixels += 1;
          }
          return {
            ready: opaquePixels > 0 && nonBlackPixels > 0,
            width: el.width,
            height: el.height,
            opaquePixels,
            nonBlackPixels,
          };
        });
      },
      {
        timeout: 45_000,
        intervals: [250, 500, 1000],
        message: 'Remote screen canvas should paint a non-blank frame',
      },
    )
    .toMatchObject({ ready: true });

  return canvas;
}

// Package 7.4 (a): Remote screen displays live picture.
test('7.4 displays a live remote screen frame on the Cloud Computer', async ({ page }) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  await openAdeSession(page, config);
  const drawer = await ensureInspectorDrawerOpen(page);

  await openScreenTabAndEnsureAwake(drawer);
  await expectPaintedScreenCanvas(drawer);

  const takeControlBtn = drawer
    .locator('.ade-screen-toolbar')
    .getByRole('button', { name: 'Take control', exact: true });
  await expect(takeControlBtn).toBeEnabled({ timeout: 15_000 });

  expect(pageErrors, 'Remote screen display should produce no uncaught page errors').toEqual([]);
});

// Package 7.4 (b): When WebRTC cannot connect, automatically fall back to RFB and still render picture.
test('7.4 automatically falls back from WebRTC to RFB when WebRTC signaling fails', async ({ page }) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  const sessionTickets = [];
  let webrtcSignalAttempts = 0;
  let rfbStreamAttempts = 0;

  page.on('response', async response => {
    if (
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/workbench/screen/session') &&
      response.status() >= 200 &&
      response.status() < 300
    ) {
      try {
        sessionTickets.push(await response.json());
      } catch {
        // Ignore unreadable responses.
      }
    }
  });

  page.on('websocket', ws => {
    const pathname = new URL(ws.url()).pathname;
    if (pathname.endsWith('/workbench/screen/stream')) {
      rfbStreamAttempts += 1;
    }
  });

  // Force WebRTC signaling to fail before the first frame so DrawerScreenPane must fall back to RFB.
  await page.routeWebSocket(/\/workbench\/screen\/signal(?:\?|$)/, ws => {
    webrtcSignalAttempts += 1;
    ws.send(
      JSON.stringify({
        type: 'error',
        code: 'webrtc_blocked',
        message: 'Simulated WebRTC failure for RFB fallback test',
      }),
    );
    ws.close({ code: 1011, reason: 'Simulated WebRTC failure' });
  });

  await openAdeSession(page, config);
  const drawer = await ensureInspectorDrawerOpen(page);

  await openScreenTabAndEnsureAwake(drawer);
  await expectPaintedScreenCanvas(drawer);

  expect(sessionTickets.length, 'Screen session endpoint should issue tickets').toBeGreaterThanOrEqual(2);
  const firstTicket = sessionTickets[0];
  expect(
    Array.isArray(firstTicket?.transports) && firstTicket.transports.includes('webrtc'),
    'Staging screen session must offer WebRTC to exercise WebRTC -> RFB fallback',
  ).toBe(true);
  expect(webrtcSignalAttempts, 'Browser should attempt WebRTC signaling first').toBeGreaterThanOrEqual(1);
  expect(rfbStreamAttempts, 'Browser should automatically fall back to RFB WebSocket stream').toBeGreaterThanOrEqual(1);

  // Open Display options and verify Diagnostics does not report WebRTC encoding.
  const optionsBtn = drawer.getByRole('button', { name: 'Display options', exact: true });
  await optionsBtn.click();
  const diagGrid = page.locator('.ade-screen-diag-grid');
  await expect(diagGrid).toBeVisible({ timeout: 10_000 });
  const diagText = await diagGrid.innerText();
  expect(diagText).not.toContain('WebRTC H.264');
  expect(diagText).toContain('RFB');

  expect(pageErrors, 'WebRTC -> RFB fallback should produce no uncaught page errors').toEqual([]);
});
