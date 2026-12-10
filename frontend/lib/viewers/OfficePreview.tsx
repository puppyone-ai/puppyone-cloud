'use client';

// Legacy editor styles; removed with the legacy editors (the Desktop editor ships its own).
import '@/shared-ui/src/styles/editor.css';
import React, { useEffect, useMemo, useState } from 'react';
import { getInlinePreviewUrl } from '@/lib/contentTreeApi';
import { resolveFormat } from '@/lib/fileFormats';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { OfficeViewer } from '@/shared-ui/src/editor/viewers/OfficeViewer';
import type { EditorViewerContext } from '@/shared-ui/src/editor/viewerTypes';

interface OfficePreviewProps {
  projectId: string;
  filePath: string;
  pathBytes?: string;
  nodeName: string;
}

/**
 * Lightweight Office document preview (.docx, .xlsx, .pptx, .ods, .odt, .odp)
 * powered by shared-ui's OfficeViewer. Lives in lib/viewers/ so registry.tsx
 * keeps strict layered dependencies without importing application components.
 */
export function OfficePreview({
  projectId,
  filePath,
  pathBytes,
  nodeName,
}: OfficePreviewProps) {
  const { files, identity, revision, workspace, ready } = useWorkspaceFiles();
  const live = Boolean(workspace);
  const key = JSON.stringify([projectId, pathBytes ?? filePath, identity, revision]);
  const [urlState, setUrlState] = useState<{ key: string; url?: string; error?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const options = { pathBytes, signal: controller.signal };
    const load = async () => {
      try {
        if (!ready) return;
        const value = live
          ? await files.fetchRawBlob(projectId, filePath, options)
          : await getInlinePreviewUrl(projectId, filePath, options);
        if (controller.signal.aborted) return;
        const url = typeof value === 'string' ? value : (objectUrl = URL.createObjectURL(value));
        setUrlState({ key, url });
      } catch (error) {
        if (!controller.signal.aborted) {
          setUrlState({
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key, projectId, filePath, pathBytes, files, live, ready]);

  const current = urlState?.key === key ? urlState : undefined;
  const fileUrl = current?.url ?? null;
  const fileUrlError = current?.error ?? null;

  const context = useMemo<EditorViewerContext>(() => {
    const format = resolveFormat({ name: nodeName, mimeType: null });
    return {
      document: {
        path: filePath,
        name: nodeName,
        type: 'document',
        content: '',
        url: fileUrl,
      },
      format,
      content: '',
      fileUrl,
      fileUrlLoading: !fileUrl && !fileUrlError,
      fileUrlError,
      loading: false,
      error: fileUrlError,
      canEdit: false,
      hideSourceView: true,
      fileIconTheme: 'default',
      saveMode: 'manual',
      htmlTrustMode: 'safe',
    };
  }, [filePath, fileUrl, fileUrlError, nodeName]);

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'auto',
        background: 'var(--po-editor-bg)',
      }}
    >
      <OfficeViewer {...context} />
    </div>
  );
}
