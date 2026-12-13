import crypto from 'node:crypto';
import { test, expect } from '@playwright/test';
import {
  collectPageErrors,
  ensureInspectorDrawerOpen,
  openAdeSession,
  requireStagingConfig,
} from './support.mjs';

async function openFilesDrawerAndFindMarkdown(drawer, preferredPath) {
  const filesTab = drawer.locator('.ade-drawer-tabs').getByRole('button', { name: 'Files', exact: true });
  await expect(filesTab).toBeVisible({ timeout: 15_000 });
  await filesTab.click();
  await expect(drawer.locator('.ade-files-browser')).toBeVisible({ timeout: 20_000 });

  // Wait for directory entries to finish loading (avoid matching the skeleton).
  const fileItems = drawer.locator('button.ade-icon-tile, button.ade-list-row, button.ade-outline-row');
  await expect
    .poll(async () => fileItems.count(), {
      timeout: 60_000,
      message: 'Files drawer should list at least one entry in the Cloud Computer',
    })
    .toBeGreaterThan(0);

  const count = await fileItems.count();
  const preferredName = preferredPath ? preferredPath.split('/').pop() : '';

  for (let i = 0; i < count; i += 1) {
    const item = fileItems.nth(i);
    const title = (await item.getAttribute('title')) ?? (await item.innerText());
    const name = title.trim();
    if (preferredName && name.toLowerCase() === preferredName.toLowerCase()) {
      return { locator: item, name };
    }
  }

  if (preferredName) {
    throw new Error(`WEB_ADE_MARKDOWN_PATH="${preferredPath}" was not found in the Files drawer.`);
  }

  for (let i = 0; i < count; i += 1) {
    const item = fileItems.nth(i);
    const title = (await item.getAttribute('title')) ?? (await item.innerText());
    const name = title.trim();
    if (/\.md$/i.test(name)) {
      return { locator: item, name };
    }
  }

  throw new Error('No .md file found in the Cloud Computer root directory for 7.2.');
}

async function openMarkdownAndEnableEdit(drawer, fileLocator) {
  await fileLocator.click();
  const previewPane = drawer.locator('.ade-preview-pane');
  await expect(previewPane).toBeVisible({ timeout: 30_000 });

  const editorContent = previewPane.locator('.ade-preview-editor .cm-content').first();
  await expect(editorContent).toBeVisible({ timeout: 60_000 });

  const editToggle = previewPane.locator('button[data-control="document-editing"]');
  await expect(editToggle).toBeVisible({ timeout: 30_000 });
  if ((await editToggle.getAttribute('aria-pressed')) !== 'true') {
    await editToggle.click();
  }
  await expect(editToggle).toHaveAttribute('aria-pressed', 'true');

  const editableContent = previewPane.locator('.ade-preview-editor .cm-content[contenteditable="true"]').first();
  await expect(editableContent).toBeVisible({ timeout: 15_000 });
  return { previewPane, editableContent };
}

function waitForAutosavePut(page, projectId) {
  return page.waitForResponse(
    response => {
      if (response.request().method() !== 'PUT') return false;
      const pathname = new URL(response.url()).pathname;
      return pathname.includes(`/projects/${encodeURIComponent(projectId)}/workbench/file`);
    },
    { timeout: 30_000 },
  );
}

// Package 7.2: Open Cloud Computer -> Files drawer lists files -> open Markdown -> edit -> autosave -> reload keeps edit.
test('7.2 opens a Markdown file from the Files drawer, auto-saves an edit, and keeps it after reload', async ({
  page,
}) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  const { projectId } = await openAdeSession(page, config);
  const drawer = await ensureInspectorDrawerOpen(page);

  const target = await openFilesDrawerAndFindMarkdown(drawer, config.markdownPath);
  const marker = `e2e${crypto.randomBytes(3).toString('hex')}`;
  const appendedText = ` ${marker}`;

  const { editableContent } = await openMarkdownAndEnableEdit(drawer, target.locator);

  let savedToRemote = false;
  try {
    const saveResponsePromise = waitForAutosavePut(page, projectId);
    await editableContent.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.press('End');
    await page.keyboard.type(appendedText, { delay: 15 });

    // Auto-save fires automatically after the idle debounce without clicking Save or pressing Cmd+S.
    const saveResponse = await saveResponsePromise;
    expect(saveResponse.status(), 'Markdown auto-save PUT should succeed').toBeGreaterThanOrEqual(200);
    expect(saveResponse.status(), 'Markdown auto-save PUT should succeed').toBeLessThan(300);
    savedToRemote = true;

    await expect(editableContent).toContainText(marker, { timeout: 10_000 });

    // Reload the whole page and verify the edited Markdown persisted on the Cloud Computer.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.ade-shell[data-workspace-view="ade"]')).toBeVisible({ timeout: 30_000 });

    const reloadedDrawer = await ensureInspectorDrawerOpen(page);
    const reloadedTarget = await openFilesDrawerAndFindMarkdown(reloadedDrawer, target.name);
    await reloadedTarget.locator.click();

    const reloadedPreview = reloadedDrawer.locator('.ade-preview-pane');
    await expect(reloadedPreview).toBeVisible({ timeout: 30_000 });
    const reloadedContent = reloadedPreview.locator('.ade-preview-editor .cm-content').first();
    await expect(reloadedContent).toBeVisible({ timeout: 60_000 });
    await expect(reloadedContent).toContainText(marker, { timeout: 20_000 });
  } finally {
    // Keep the staging Markdown file tidy across nightly runs by reverting our appended marker.
    if (savedToRemote) {
      try {
        const cleanupDrawer = await ensureInspectorDrawerOpen(page);
        const editToggle = cleanupDrawer.locator('.ade-preview-pane button[data-control="document-editing"]');
        if (await editToggle.isVisible()) {
          if ((await editToggle.getAttribute('aria-pressed')) !== 'true') {
            await editToggle.click();
          }
          const editable = cleanupDrawer.locator('.ade-preview-editor .cm-content[contenteditable="true"]').first();
          if (await editable.isVisible()) {
            const text = await editable.innerText();
            if (text.includes(marker)) {
              const cleanupSave = waitForAutosavePut(page, projectId);
              await editable.click();
              await page.keyboard.press('ControlOrMeta+End');
              await page.keyboard.press('End');
              for (let i = 0; i < appendedText.length; i += 1) {
                await page.keyboard.press('Backspace');
              }
              await cleanupSave;
            }
          }
        }
      } catch {
        // Cleanup is best-effort and must not mask test results.
      }
    }
  }

  expect(pageErrors, 'Files drawer edit/autosave flow should produce no uncaught page errors').toEqual([]);
});
