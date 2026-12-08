'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FileText, LockKeyhole, Plus, Users, X } from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import type { ImageAttachmentMime, SessionVisibility } from '@/features/agent/runtime/types';
import type { StagedImageAttachment } from '../types';
import { useAdeI18n, adeT } from '../i18n';
import type { CliAgentId } from '../byo/api';
import { listProjectAgentConfigs, type ProjectAgentConfig } from './hostedAgents';
import { ByoStatusStrip, ComposerSessionMenu } from './AdeAgentPicker';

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
    reader.onerror = () => reject(reader.error ?? new Error(adeT('composer.readImageFailed')));
    reader.readAsDataURL(file);
  });
}

type Translate = ReturnType<typeof useAdeI18n>['t'];

async function processImageFiles(
  files: File[],
  existingCount: number,
  t: Translate,
): Promise<{
  accepted: StagedImageAttachment[];
  rejectedReason: string | null;
}> {
  const accepted: StagedImageAttachment[] = [];
  const errors: string[] = [];
  let remaining = Math.max(0, MAX_ATTACHMENTS - existingCount);

  for (const file of files) {
    if (!ALLOWED_IMAGE_MIMES.has(file.type as ImageAttachmentMime)) {
      errors.push(t('composer.imageType', { name: file.name }));
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      errors.push(t('composer.imageTooBig', { name: file.name }));
      continue;
    }
    if (remaining <= 0) {
      errors.push(t('composer.imageLimit', { count: MAX_ATTACHMENTS }));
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
  const { t } = useAdeI18n();
  if (isRunning) {
    return (
      <button
        type="button"
        className="ade-composer-primary-btn"
        data-active="true"
        data-stopping={isStopping ? 'true' : 'false'}
        aria-label={t('composer.stop')}
        title={t('composer.stop')}
        disabled={isStopping}
        onClick={onStop}
      >
        {isStopping ? <AdeSpinner size={13} ariaLabel={t('composer.stopping')} /> : <span className="ade-stop-square" />}
      </button>
    );
  }
  if (isBusy) {
    return (
      <button
        type="button"
        className="ade-composer-primary-btn"
        data-active="true"
        aria-label={t('composer.starting')}
        disabled
      >
        <AdeSpinner size={13} ariaLabel={t('composer.starting')} />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="ade-composer-primary-btn"
      data-active={canSend ? 'true' : 'false'}
      aria-label={t('composer.send')}
      title={t('composer.sendHint')}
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
  const { t } = useAdeI18n();
  return (
    <div className="ade-visibility-toggle" role="group" aria-label={t('composer.visibility')}>
      <button
        type="button"
        className="ade-visibility-seg"
        data-active={visibility === 'project' ? 'true' : 'false'}
        onClick={() => onChange('project')}
      >
        <Users size={12} strokeWidth={1.8} />
        <span>{t('composer.teamVisible')}</span>
      </button>
      <button
        type="button"
        className="ade-visibility-seg"
        data-active={visibility === 'private' ? 'true' : 'false'}
        onClick={() => onChange('private')}
      >
        <LockKeyhole size={12} strokeWidth={1.8} />
        <span>{t('composer.onlyMe')}</span>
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
  const { t } = useAdeI18n();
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
            aria-label={t('composer.remove', { name: `@${relPath}` })}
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
            aria-label={t('composer.remove', { name: att.name })}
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
  /** Each new value puts the caret in the input (Desktop `focus_active`: a new chat is ready to type). */
  focusKey?: string | null;
  selectedAgentId?: string | null;
  providerKind?: 'hosted' | 'byo';
  selectedPersonalAgentId?: CliAgentId | null;
  selectedModel?: string | null;
  reasoningEffort?: string | null;
  /** The cloud computer's name, for the CLI status strip. */
  computerName?: string | null;
  /** A message waits for the picked CLI to be ready. */
  byoQueued?: boolean;
  onDismissByoQueued?: () => void;
  onSelectHostedAgent?: (agentId: string | null) => void;
  onSelectByoAgent?: (agentId: CliAgentId) => void;
  onSelectModel?: (model: string | null) => void;
  onSelectReasoningEffort?: (effort: string) => void;
  onNoticeChange?: (notice: string | null) => void;
  onDraftChange: (value: string) => void;
  onVisibilityChange: (visibility: SessionVisibility) => void;
  onAddAttachments: (files: StagedImageAttachment[]) => void;
  onRemoveAttachment: (id: string) => void;
  onSubmit: () => void;
  onStop: () => void;
}

function useHostedAgents(projectId: string | undefined, open: boolean) {
  const [hostedAgents, setHostedAgents] = useState<ProjectAgentConfig[]>([]);
  useEffect(() => {
    if (!open || !projectId) return;
    let cancelled = false;
    void listProjectAgentConfigs(projectId)
      .catch(() => [] as ProjectAgentConfig[])
      .then(list => {
        if (!cancelled) setHostedAgents(list);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId]);
  return hostedAgents;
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
  projectId,
  hostedAgents,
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
  projectId: string | undefined;
  hostedAgents: readonly ProjectAgentConfig[];
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  selectedPersonalAgentId: CliAgentId | null;
  selectedModel: string | null;
  reasoningEffort: string | null;
  isRunning: boolean;
  isStopping: boolean;
  isBusy: boolean;
  canSend: boolean;
  onFilesPicked: (files: FileList) => void;
  onVisibilityChange: (visibility: SessionVisibility) => void;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onSelectHosted: (agentId: string | null) => void;
  onSelectByo: (cli: CliAgentId) => void;
  onSelectModel: (model: string | null) => void;
  onSelectReasoningEffort: (effort: string) => void;
  onSubmit: () => void;
  onStop: () => void;
}) {
  const { t } = useAdeI18n();
  const attachTitle = atAttachmentLimit
    ? t('composer.attachLimit', { count: MAX_ATTACHMENTS })
    : t('composer.attachHint');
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
          aria-label={t('composer.attach')}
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
          projectId={projectId}
          dark={dark}
          open={sessionMenuOpen}
          hostedAgents={hostedAgents}
          providerKind={providerKind}
          selectedAgentId={selectedAgentId}
          selectedCli={selectedPersonalAgentId}
          selectedModel={selectedModel}
          reasoningEffort={reasoningEffort}
          onToggle={onToggleMenu}
          onClose={onCloseMenu}
          onSelectHosted={onSelectHosted}
          onSelectCli={onSelectByo}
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
    placeholder: props.placeholder ?? null,
    selectedAgentId: props.selectedAgentId ?? null,
    providerKind: props.providerKind ?? ('hosted' as const),
    selectedPersonalAgentId: props.selectedPersonalAgentId ?? null,
    selectedModel: props.selectedModel ?? null,
    reasoningEffort: props.reasoningEffort ?? null,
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
    computerName,
    byoQueued,
    onDismissByoQueued,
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
    focusKey,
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
  const { t } = useAdeI18n();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusKey) textareaRef.current?.focus({ preventScroll: true });
  }, [focusKey]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const hostedAgents = useHostedAgents(projectId, sessionMenuOpen);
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
        t,
      );
      setNotice(rejectedReason);
      onNoticeChange?.(rejectedReason);
      if (accepted.length > 0) onAddAttachments(accepted);
    },
    [attachments.length, onAddAttachments, onNoticeChange, t],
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
      {providerKind === 'byo' && selectedPersonalAgentId && projectId && (
        <ByoStatusStrip
          projectId={projectId}
          cli={selectedPersonalAgentId}
          computerName={computerName ?? null}
          queued={byoQueued ?? false}
          onDismissQueued={onDismissByoQueued}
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
          placeholder={placeholder ?? t('askPlaceholder')}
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
          projectId={projectId}
          hostedAgents={hostedAgents}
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
          onSelectHosted={agentId => onSelectHostedAgent?.(agentId)}
          onSelectByo={cli => onSelectByoAgent?.(cli)}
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
