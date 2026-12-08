'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FileText, LockKeyhole, Plus, Users, X } from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import type { ImageAttachmentMime, SessionVisibility } from '@/features/agent/runtime/types';
import type { StagedImageAttachment } from '../types';
import {
  discoverPersonalAgents,
  listProjectAgentConfigs,
  type PersonalAgentDiscoveryItem,
  type PersonalAgentId,
  type ProjectAgentConfig,
  type ReasoningEffort,
} from './personalAgentApi';
import { AdeByoSetupCard, ComposerSessionMenu } from './AdeByoSetupCard';

const ALLOWED_IMAGE_MIMES = new Set<ImageAttachmentMime>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 4;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

async function processImageFiles(
  files: File[],
  existingCount: number,
): Promise<{
  accepted: StagedImageAttachment[];
  rejectedReason: string | null;
}> {
  const accepted: StagedImageAttachment[] = [];
  const errors: string[] = [];
  let remaining = Math.max(0, MAX_ATTACHMENTS - existingCount);

  for (const file of files) {
    if (!ALLOWED_IMAGE_MIMES.has(file.type as ImageAttachmentMime)) {
      errors.push(`${file.name}: only PNG, JPEG, GIF, and WebP images are supported.`);
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      errors.push(`${file.name} exceeds the 10 MB image limit.`);
      continue;
    }
    if (remaining <= 0) {
      errors.push(`Maximum ${MAX_ATTACHMENTS} images per message.`);
      break;
    }
    const dataBase64 = await readFileAsBase64(file);
    accepted.push({
      id: crypto.randomUUID(),
      name: file.name,
      mimeType: file.type as ImageAttachmentMime,
      dataBase64,
      previewUrl: URL.createObjectURL(file),
      sizeBytes: file.size,
    });
    remaining -= 1;
  }
  return { accepted, rejectedReason: errors.length > 0 ? errors[0] : null };
}

function extractFileMentions(draft: string): string[] {
  const matches = draft.matchAll(/(?:^|\s)@([A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12})/g);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of matches) {
    const rel = match[1];
    if (rel && !seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }
  return out;
}

function removeFileMention(draft: string, relPath: string): string {
  const escaped = relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return draft.replace(new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`, 'g'), '$1').replace(/\s{2,}/g, ' ').trimStart();
}

function ComposerPrimaryButton({
  isRunning,
  isStopping,
  isBusy,
  canSend,
  onSubmit,
  onStop,
}: {
  isRunning: boolean;
  isStopping: boolean;
  isBusy: boolean;
  canSend: boolean;
  onSubmit: () => void;
  onStop: () => void;
}) {
  if (isRunning) {
    return (
      <button
        type="button"
        className="ade-composer-primary-btn"
        data-active="true"
        data-stopping={isStopping ? 'true' : 'false'}
        aria-label="Stop agent"
        title="Stop"
        disabled={isStopping}
        onClick={onStop}
      >
        {isStopping ? <AdeSpinner size={13} ariaLabel="Stopping" /> : <span className="ade-stop-square" />}
      </button>
    );
  }
  if (isBusy) {
    return (
      <button
        type="button"
        className="ade-composer-primary-btn"
        data-active="true"
        aria-label="Starting"
        disabled
      >
        <AdeSpinner size={13} ariaLabel="Starting" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="ade-composer-primary-btn"
      data-active={canSend ? 'true' : 'false'}
      aria-label="Send message"
      title="Send (Enter or ⌘Enter)"
      disabled={!canSend}
      onClick={onSubmit}
    >
      <ArrowUp size={14} strokeWidth={2} />
    </button>
  );
}

function VisibilityToggle({
  visibility,
  onChange,
}: {
  visibility: SessionVisibility;
  onChange: (next: SessionVisibility) => void;
}) {
  return (
    <div className="ade-visibility-toggle" role="group" aria-label="Task visibility">
      <button
        type="button"
        className="ade-visibility-seg"
        data-active={visibility === 'project' ? 'true' : 'false'}
        onClick={() => onChange('project')}
      >
        <Users size={12} strokeWidth={1.8} />
        <span>Team visible</span>
      </button>
      <button
        type="button"
        className="ade-visibility-seg"
        data-active={visibility === 'private' ? 'true' : 'false'}
        onClick={() => onChange('private')}
      >
        <LockKeyhole size={12} strokeWidth={1.8} />
        <span>Only me</span>
      </button>
    </div>
  );
}

function ComposerAttachmentShelf({
  attachments,
  mentions,
  onRemoveAttachment,
  onRemoveMention,
}: {
  attachments: readonly StagedImageAttachment[];
  mentions: readonly string[];
  onRemoveAttachment: (id: string) => void;
  onRemoveMention: (path: string) => void;
}) {
  if (attachments.length === 0 && mentions.length === 0) return null;
  return (
    <div className="ade-attachment-shelf">
      {mentions.map(relPath => (
        <span key={relPath} className="ade-mention-chip" title={relPath}>
          <FileText size={11} strokeWidth={1.8} />
          <span className="ade-mention-chip-label">{relPath.split('/').pop() || relPath}</span>
          <button
            type="button"
            className="ade-mention-chip-remove"
            aria-label={`Remove @${relPath}`}
            onClick={() => onRemoveMention(relPath)}
          >
            <X size={10} strokeWidth={2} />
          </button>
        </span>
      ))}
      {attachments.map(att => (
        <div key={att.id} className="ade-attachment-thumb">
          <img src={att.previewUrl} alt={att.name} className="ade-attachment-img" />
          <button
            type="button"
            className="ade-attachment-remove"
            aria-label={`Remove ${att.name}`}
            onClick={() => onRemoveAttachment(att.id)}
          >
            <X size={12} strokeWidth={2} />
          </button>
        </div>
      ))}
    </div>
  );
}

export interface AdeComposerProps {
  projectId?: string;
  draft: string;
  attachments: readonly StagedImageAttachment[];
  dark?: boolean;
  isEmptyTeamDraft: boolean;
  visibility: SessionVisibility;
  isRunning: boolean;
  isStopping: boolean;
  isBusy: boolean;
  disabled?: boolean;
  tucked?: boolean;
  hideInlineNotice?: boolean;
  placeholder?: string;
  selectedAgentId?: string | null;
  providerKind?: 'hosted' | 'byo';
  selectedPersonalAgentId?: PersonalAgentId | null;
  selectedModel?: string | null;
  reasoningEffort?: ReasoningEffort;
  onSelectHostedAgent?: (agentId: string | null) => void;
  onSelectByoAgent?: (agentId: PersonalAgentId) => void;
  onSelectModel?: (model: string | null) => void;
  onSelectReasoningEffort?: (effort: ReasoningEffort) => void;
  onNoticeChange?: (notice: string | null) => void;
  onDraftChange: (value: string) => void;
  onVisibilityChange: (visibility: SessionVisibility) => void;
  onAddAttachments: (files: StagedImageAttachment[]) => void;
  onRemoveAttachment: (id: string) => void;
  onSubmit: () => void;
  onStop: () => void;
}

function useComposerProviders(projectId: string | undefined, open: boolean) {
  const [hostedAgents, setHostedAgents] = useState<ProjectAgentConfig[]>([]);
  const [byoAgents, setByoAgents] = useState<PersonalAgentDiscoveryItem[]>([]);
  const [byoLoading, setByoLoading] = useState(false);

  const refreshProviders = useCallback(async () => {
    if (!projectId) return;
    setByoLoading(true);
    try {
      const [hosted, byo] = await Promise.all([
        listProjectAgentConfigs(projectId).catch(() => [] as ProjectAgentConfig[]),
        discoverPersonalAgents(projectId).catch(() => [] as PersonalAgentDiscoveryItem[]),
      ]);
      setHostedAgents(hosted);
      setByoAgents(byo);
    } finally {
      setByoLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (open && projectId) void refreshProviders();
  }, [open, projectId, refreshProviders]);

  return { hostedAgents, byoAgents, byoLoading, refreshProviders };
}

function useDismissOnOutsideOrEsc(
  open: boolean,
  ref: React.RefObject<HTMLDivElement>,
  onDismiss: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onDismiss();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onDismiss, open, ref]);
}

function shouldSubmitTextarea(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
  return e.key === 'Enter' && (!e.shiftKey || e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing;
}

function ComposerToolbarRow({
  fileInputRef,
  menuRef,
  disabled,
  atAttachmentLimit,
  isEmptyTeamDraft,
  visibility,
  dark,
  sessionMenuOpen,
  hostedAgents,
  byoAgents,
  byoLoading,
  providerKind,
  selectedAgentId,
  selectedPersonalAgentId,
  selectedModel,
  reasoningEffort,
  isRunning,
  isStopping,
  isBusy,
  canSend,
  onFilesPicked,
  onVisibilityChange,
  onToggleMenu,
  onCloseMenu,
  onRefreshByo,
  onSelectHosted,
  onSelectByo,
  onSelectModel,
  onSelectReasoningEffort,
  onSubmit,
  onStop,
}: {
  fileInputRef: React.RefObject<HTMLInputElement>;
  menuRef: React.RefObject<HTMLDivElement>;
  disabled: boolean;
  atAttachmentLimit: boolean;
  isEmptyTeamDraft: boolean;
  visibility: SessionVisibility;
  dark: boolean;
  sessionMenuOpen: boolean;
  hostedAgents: readonly ProjectAgentConfig[];
  byoAgents: readonly PersonalAgentDiscoveryItem[];
  byoLoading: boolean;
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  selectedPersonalAgentId: PersonalAgentId | null;
  selectedModel: string | null;
  reasoningEffort: ReasoningEffort;
  isRunning: boolean;
  isStopping: boolean;
  isBusy: boolean;
  canSend: boolean;
  onFilesPicked: (files: FileList) => void;
  onVisibilityChange: (visibility: SessionVisibility) => void;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onRefreshByo: () => void;
  onSelectHosted: (agentId: string | null) => void;
  onSelectByo: (agent: PersonalAgentDiscoveryItem) => void;
  onSelectModel: (model: string | null) => void;
  onSelectReasoningEffort: (effort: ReasoningEffort) => void;
  onSubmit: () => void;
  onStop: () => void;
}) {
  const attachTitle = atAttachmentLimit
    ? `Maximum ${MAX_ATTACHMENTS} images attached`
    : 'Attach image (PNG, JPEG, GIF, WebP)';
  return (
    <div className="ade-composer-toolbar">
      <div className="ade-composer-toolbar-left">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={e => {
            if (e.target.files?.length) onFilesPicked(e.target.files);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="ade-composer-icon-btn"
          aria-label="Attach image"
          title={attachTitle}
          disabled={disabled || atAttachmentLimit}
          onClick={() => fileInputRef.current?.click()}
        >
          <Plus size={16} strokeWidth={1.75} />
        </button>

        {isEmptyTeamDraft && (
          <VisibilityToggle visibility={visibility} onChange={onVisibilityChange} />
        )}
      </div>

      <div className="ade-composer-toolbar-right" ref={menuRef}>
        <ComposerSessionMenu
          dark={dark}
          open={sessionMenuOpen}
          hostedAgents={hostedAgents}
          byoAgents={byoAgents}
          byoLoading={byoLoading}
          providerKind={providerKind}
          selectedAgentId={selectedAgentId}
          selectedPersonalAgentId={selectedPersonalAgentId}
          selectedModel={selectedModel}
          reasoningEffort={reasoningEffort}
          onToggle={onToggleMenu}
          onClose={onCloseMenu}
          onRefreshByo={onRefreshByo}
          onSelectHosted={onSelectHosted}
          onSelectByo={onSelectByo}
          onSelectModel={onSelectModel}
          onSelectReasoningEffort={onSelectReasoningEffort}
        />

        <ComposerPrimaryButton
          isRunning={isRunning}
          isStopping={isStopping}
          isBusy={isBusy}
          canSend={canSend}
          onSubmit={onSubmit}
          onStop={onStop}
        />
      </div>
    </div>
  );
}

function normalizeComposerProps(props: AdeComposerProps) {
  return {
    dark: props.dark ?? false,
    disabled: props.disabled ?? false,
    tucked: props.tucked ?? false,
    hideInlineNotice: props.hideInlineNotice ?? false,
    placeholder: props.placeholder ?? 'Ask PuppyOne…',
    selectedAgentId: props.selectedAgentId ?? null,
    providerKind: props.providerKind ?? ('hosted' as const),
    selectedPersonalAgentId: props.selectedPersonalAgentId ?? null,
    selectedModel: props.selectedModel ?? null,
    reasoningEffort: props.reasoningEffort ?? ('medium' as const),
  };
}

/** Exact port of Rust `composer_frame` + `composer_prompt` + `composer_toolbar`. */
export function AdeComposer(props: AdeComposerProps) {
  const {
    projectId,
    draft,
    attachments,
    isEmptyTeamDraft,
    visibility,
    isRunning,
    isStopping,
    isBusy,
    onSelectHostedAgent,
    onSelectByoAgent,
    onSelectModel,
    onSelectReasoningEffort,
    onNoticeChange,
    onDraftChange,
    onVisibilityChange,
    onAddAttachments,
    onRemoveAttachment,
    onSubmit,
    onStop,
  } = props;
  const {
    dark,
    disabled,
    tucked,
    hideInlineNotice,
    placeholder,
    selectedAgentId,
    providerKind,
    selectedPersonalAgentId,
    selectedModel,
    reasoningEffort,
  } = normalizeComposerProps(props);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [setupTarget, setSetupTarget] = useState<PersonalAgentDiscoveryItem | null>(null);
  const { hostedAgents, byoAgents, byoLoading, refreshProviders } = useComposerProviders(
    projectId,
    sessionMenuOpen,
  );
  const closeSessionMenu = useCallback(() => setSessionMenuOpen(false), []);
  useDismissOnOutsideOrEsc(sessionMenuOpen, menuRef, closeSessionMenu);

  const mentions = useMemo(() => extractFileMentions(draft), [draft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.round(19.5 * 7), Math.max(39, el.scrollHeight))}px`;
  }, [draft]);

  const ingestImageFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const { accepted, rejectedReason } = await processImageFiles(
        Array.from(fileList),
        attachments.length,
      );
      setNotice(rejectedReason);
      onNoticeChange?.(rejectedReason);
      if (accepted.length > 0) onAddAttachments(accepted);
    },
    [attachments.length, onAddAttachments, onNoticeChange],
  );

  const insertWorkspaceMention = useCallback(
    (relPath: string) => {
      const clean = relPath.replace(/^\/+/, '');
      if (!clean) return;
      if (mentions.includes(clean)) {
        textareaRef.current?.focus();
        return;
      }
      const prefix = draft.length > 0 && !/\s$/.test(draft) ? `${draft} ` : draft;
      onDraftChange(`${prefix}@${clean} `);
      textareaRef.current?.focus();
    },
    [draft, mentions, onDraftChange],
  );

  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragOver(false);
      const workspacePath = event.dataTransfer.getData('application/x-puppyone-ade-file');
      if (workspacePath) {
        insertWorkspaceMention(workspacePath);
        return;
      }
      if (event.dataTransfer.files?.length) void ingestImageFiles(event.dataTransfer.files);
    },
    [ingestImageFiles, insertWorkspaceMention],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      void ingestImageFiles(files);
    },
    [ingestImageFiles],
  );

  const canSend = !disabled && !isBusy && (draft.trim().length > 0 || attachments.length > 0);
  const hasShelfItems = attachments.length > 0 || mentions.length > 0;

  return (
    <div className="ade-composer-outer" data-tucked={tucked ? 'true' : 'false'}>
      {setupTarget && projectId && (
        <AdeByoSetupCard
          projectId={projectId}
          agent={setupTarget}
          onCompleted={() => void refreshProviders()}
          onClose={() => setSetupTarget(null)}
        />
      )}

      <div
        className="ade-composer-frame"
        data-drag-over={dragOver ? 'true' : 'false'}
        data-disabled={disabled ? 'true' : 'false'}
        onDragOver={e => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
      >
        <ComposerAttachmentShelf
          attachments={attachments}
          mentions={mentions}
          onRemoveAttachment={onRemoveAttachment}
          onRemoveMention={relPath => onDraftChange(removeFileMention(draft, relPath))}
        />

        <textarea
          ref={textareaRef}
          rows={2}
          className="ade-composer-textarea"
          data-has-attachments={hasShelfItems ? 'true' : 'false'}
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          onChange={e => onDraftChange(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={e => {
            if (!shouldSubmitTextarea(e)) return;
            e.preventDefault();
            if (canSend) onSubmit();
          }}
        />

        <ComposerToolbarRow
          fileInputRef={fileInputRef}
          menuRef={menuRef}
          disabled={disabled}
          atAttachmentLimit={attachments.length >= MAX_ATTACHMENTS}
          isEmptyTeamDraft={isEmptyTeamDraft}
          visibility={visibility}
          dark={dark}
          sessionMenuOpen={sessionMenuOpen}
          hostedAgents={hostedAgents}
          byoAgents={byoAgents}
          byoLoading={byoLoading}
          providerKind={providerKind}
          selectedAgentId={selectedAgentId}
          selectedPersonalAgentId={selectedPersonalAgentId}
          selectedModel={selectedModel}
          reasoningEffort={reasoningEffort}
          isRunning={isRunning}
          isStopping={isStopping}
          isBusy={isBusy}
          canSend={canSend}
          onFilesPicked={list => void ingestImageFiles(list)}
          onVisibilityChange={onVisibilityChange}
          onToggleMenu={() => setSessionMenuOpen(o => !o)}
          onCloseMenu={closeSessionMenu}
          onRefreshByo={() => void refreshProviders()}
          onSelectHosted={agentId => {
            setSetupTarget(null);
            onSelectHostedAgent?.(agentId);
          }}
          onSelectByo={agent => {
            setSetupTarget(!agent.installed || !agent.authenticated ? agent : null);
            onSelectByoAgent?.(agent.id);
          }}
          onSelectModel={m => onSelectModel?.(m)}
          onSelectReasoningEffort={eff => onSelectReasoningEffort?.(eff)}
          onSubmit={onSubmit}
          onStop={onStop}
        />
      </div>

      {!hideInlineNotice && notice && <div className="ade-composer-notice">{notice}</div>}
    </div>
  );
}
