'use client';

/**
 * Database files in the drawer. The Desktop editor reads SQLite and DuckDB
 * through a native preview service in Electron Main, which the browser does
 * not have; the web shows what the file header says and offers the download.
 */
import React, { useEffect, useState } from 'react';
import { Database, Download } from 'lucide-react';
import { AdeLoadingArea } from '../loading/AdeLoadingMark';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { adeT, useAdeI18n } from '../i18n';

const DATABASE_EXTENSIONS = ['.sqlite', '.sqlite3', '.db', '.duckdb'];

export function isDatabaseFile(name: string): boolean {
  const lower = name.toLowerCase();
  return DATABASE_EXTENSIONS.some(extension => lower.endsWith(extension));
}

export function DrawerDatabaseInspector({
  projectId,
  filePath,
  nodeName,
}: {
  projectId: string;
  filePath: string;
  nodeName: string;
}) {
  const { t } = useAdeI18n();
  const { files } = useWorkspaceFiles();
  const [info, setInfo] = useState<{
    engine: string;
    sizeBytes: number;
    pageSize?: number;
    tables: string[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void files
      .fetchRawBlob(projectId, filePath, { signal: ctrl.signal })
      .then(async blob => {
        if (ctrl.signal.aborted) return;
        const headBuf = await blob.slice(0, Math.min(blob.size, 262_144)).arrayBuffer();
        const bytes = new Uint8Array(headBuf);
        const headerStr = new TextDecoder('latin1').decode(bytes.subarray(0, 16));
        const isSqlite = headerStr.startsWith('SQLite format 3');
        const isDuck = headerStr.includes('DUCK') || nodeName.toLowerCase().endsWith('.duckdb');
        let pageSize: number | undefined;
        if (isSqlite && bytes.length >= 18) {
          const rawPs = (bytes[16] << 8) | bytes[17];
          pageSize = rawPs === 1 ? 65536 : rawPs;
        }
        const scanText = new TextDecoder('latin1').decode(bytes);
        const tableMatches = scanText.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z0-9_.-]+)["`\]]?/gi) ?? [];
        const tables = [...new Set(tableMatches.map(m => m.replace(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i, '').replace(/["`[\]]/g, '')))].slice(0, 40);
        let engine = adeT('dr.dbFile');
        if (isSqlite) engine = 'SQLite 3';
        else if (isDuck) engine = 'DuckDB';
        setInfo({
          engine,
          sizeBytes: blob.size,
          pageSize,
          tables,
        });
      })
      .catch(err => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : adeT('dr.inspectDbFailed'));
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [filePath, files, nodeName, projectId]);

  if (loading) {
    return (
      <div className="ade-drawer-empty">
        <AdeLoadingArea label={t('dr.inspectingDb')} size="sm" />
      </div>
    );
  }
  if (error || !info) {
    return <div className="ade-drawer-empty">{error || t('dr.inspectDbFailed')}</div>;
  }

  return (
    <div className="ade-custom-viewer-cards">
      <div className="ade-custom-viewer-title-row">
        <Database size={15} />
        <strong>{nodeName}</strong>
        <span className="ade-flow-step-type">{info.engine}</span>
      </div>
      <div className="ade-db-meta-row">
        <span>{t('dr.fileSize')}</span>
        <span>{Math.max(1, Math.round(info.sizeBytes / 1024))} KB</span>
      </div>
      {info.pageSize && (
        <div className="ade-db-meta-row">
          <span>{t('dr.pageSize')}</span>
          <span>{info.pageSize} bytes</span>
        </div>
      )}
      <div className="ade-db-schema-section">
        <div className="ade-db-schema-heading">Detected tables ({info.tables.length})</div>
        {info.tables.length === 0 ? (
          <div className="ade-db-schema-empty">{t('dr.noDdl')}</div>
        ) : (
          <div className="ade-db-table-chips">
            {info.tables.map(t => (
              <span key={t} className="ade-db-table-chip">
                {t}
              </span>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        className="ade-btn ade-btn-secondary"
        onClick={() => void files.downloadNode(projectId, filePath)}
      >
        <Download size={13} />
        <span>{t('dr.downloadDb')}</span>
      </button>
    </div>
  );
}
