import type { RunArtifact } from '@/features/agent/runtime/types';
import { AdeFileChipCard } from './AdeArtifactCard';

/** Never infer executable markup from a title, path or blob. Inline HTML uses the existing sandboxed preview. */
export function HostArtifact({ artifact, dark, onOpenFile, onOpenUrl, onOpenHtmlArtifact }: {
  artifact: RunArtifact; dark: boolean; onOpenFile: (path: string) => void;
  onOpenUrl?: (url: string) => void; onOpenHtmlArtifact: (html: string, title: string) => void;
}) {
  const { source } = artifact;
  const title = artifact.title || artifact.kind;
  switch (source.type) {
    case 'workspace_path': {
      const path = source.relative_path;
      if (typeof path !== 'string' || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(s => ['', '.', '..', '.git'].includes(s))) return null;
      return <AdeFileChipCard path={path} dark={dark} onOpen={onOpenFile} />;
    }
    case 'inline_html':
      if (typeof source.html !== 'string' || !source.html) return null;
      return <button type="button" className="ade-inline-file-chip" onClick={() => onOpenHtmlArtifact(source.html, title)}>{title}</button>;
    case 'external_url': {
      if (typeof source.url !== 'string' || !URL.canParse(source.url)) return null;
      const url = new URL(source.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !onOpenUrl) return null;
      return <button className="ade-inline-file-chip" type="button" title={url.href} onClick={() => onOpenUrl(url.href)}>{title}</button>;
    }
    case 'inline_blob':
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(source.mime_type) || typeof source.data_base64 !== 'string') return null;
      return <img className="ade-host-image" loading="lazy" src={`data:${source.mime_type};base64,${source.data_base64}`} alt={title} />;
    default: return null;
  }
}
