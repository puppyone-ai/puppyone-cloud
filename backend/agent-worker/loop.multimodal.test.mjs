/** Unit tests for multimodal prompt image normalization & tool image preservation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MODEL_INPUT_MODALITIES,
  MAX_MODEL_REQUEST_BYTES,
  normalizePromptImages,
} from './attachments.mjs';
import { wrapTool } from './tool-execution.mjs';

test('managed model descriptor advertises text and image modalities with expanded payload cap', () => {
  assert.deepEqual(MODEL_INPUT_MODALITIES, ['text', 'image']);
  assert.ok(MAX_MODEL_REQUEST_BYTES >= 24 * 1024 * 1024);

  const loopSource = readFileSync(new URL('./loop.mjs', import.meta.url), 'utf8');
  assert.match(loopSource, /input:\s*MODEL_INPUT_MODALITIES/);
  assert.match(loopSource, /normalizePromptImages\(config\.attachments\)/);
});

test('normalizePromptImages converts wire attachments into Pi ImageContent blocks and drops invalid entries', () => {
  const sample = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const images = normalizePromptImages([
    {
      kind: 'image',
      name: 'shot.png',
      mime_type: 'image/png',
      data_base64: sample,
    },
    {
      kind: 'image',
      name: 'prefixed.webp',
      mimeType: 'image/webp',
      data: `data:image/webp;base64,${sample}`,
    },
    // Invalid / unsupported MIME must be dropped safely.
    {
      kind: 'image',
      name: 'vector.svg',
      mime_type: 'image/svg+xml',
      data_base64: sample,
    },
    // Non-image attachment is ignored.
    {
      kind: 'file',
      name: 'notes.txt',
      mime_type: 'text/plain',
      data_base64: sample,
    },
  ]);

  assert.deepEqual(images, [
    { type: 'image', mimeType: 'image/png', data: sample },
    { type: 'image', mimeType: 'image/webp', data: sample },
  ]);
  assert.deepEqual(normalizePromptImages(undefined), []);
});

test('wrapTool preserves image content blocks returned by tools through tool_end', async () => {
  const sample = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const seen = [];
  const wrapped = wrapTool(
    {
      name: 'browser_screenshot',
      execute: async () => ({
        content: [
          { type: 'text', text: 'Captured homepage' },
          { type: 'image', mimeType: 'image/png', data: sample },
        ],
      }),
    },
    {
      request: async (type, payload) => {
        seen.push({ type, payload });
        if (type === 'tool_start') return { allow: true };
        return {};
      },
      conversation: () => ({ entries: [] }),
      isStopped: () => false,
    },
  );

  const result = await wrapped.execute('call-img', {});
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[1], {
    type: 'image',
    mimeType: 'image/png',
    data: sample,
  });
  const endFrame = seen.find(item => item.type === 'tool_end');
  assert.ok(endFrame, 'expected tool_end frame');
  assert.deepEqual(endFrame.payload.result.content[1], {
    type: 'image',
    mimeType: 'image/png',
    data: sample,
  });
});
