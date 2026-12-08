'use client';

/**
 * The composer's Agent picker and the cloud-CLI status strip above it — the
 * web twin of the desktop's session menu + `agent_compute/setup_flow.rs`.
 *
 * The picker lists PuppyOne's hosted Agents and the member's own CLIs
 * (Codex, Claude Code, GitHub Copilot). A CLI that isn't ready yet shows the
 * one step the person takes — signing in — in the strip; installing and
 * waking the cloud computer happen on their own.
 */
import React, { useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, RefreshCw, X } from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import { useAdeI18n } from '../i18n';
import { CLI_CATALOG, cliEntry, type CliAgentId, type CloudCliModel, type DiscoveredCli } from '../byo/api';
import { byoStore, useByoProject } from '../byo/byoStore';
import { byoErrorText } from '../byo/errors';
import { cliReadiness, type ByoProjectState, type CliReadiness } from '../byo/readiness';
import { HOSTED_MODELS, HOSTED_REASONING_EFFORTS, type ProjectAgentConfig } from './hostedAgents';

type Translate = ReturnType<typeof useAdeI18n>['t'];

/** Desktop `AgentMark` assets for the three CLIs: [light, dark]. */
const CLI_MARKS: Record<CliAgentId, readonly [string, string]> = {
  codex: ['/icons/agents/codex-light.png', '/icons/agents/codex-dark.png'],
  claude: ['/icons/agents/claude-code.svg', '/icons/agents/claude-code.svg'],
  copilot: ['/icons/agents/github-copilot.svg', '/icons/agents/github-copilot-dark.svg'],
};

export function CliMark({ cli, dark, size = 15 }: { cli: CliAgentId; dark: boolean; size?: number }) {
  const src = CLI_MARKS[cli][dark ? 1 : 0];
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      draggable={false}
      className="ade-agent-brand-icon"
      style={{ width: size, height: size }}
    />
  );
}

function HostedMark({ dark, size = 17 }: { dark: boolean; size?: number }) {
  return (
    <img
      src={dark ? '/icons/agents/built-in-agent-dark.svg' : '/icons/agents/built-in-agent.svg'}
      alt=""
      width={size}
      height={size}
      draggable={false}
      className="ade-agent-brand-icon"
      style={{ width: size, height: size }}
    />
  );
}

/** The model a CLI runs when the person picked none ("Auto"). */
export function defaultCliModel(cli: DiscoveredCli | undefined): CloudCliModel | null {
  if (!cli || cli.models.length === 0) return null;
  return cli.models.find(m => m.isDefault) ?? cli.models[0];
}

function pillText(readiness: CliReadiness, t: Translate): string {
  switch (readiness.kind) {
    case 'ready':
      return t('picker.ready');
    case 'needs_sign_in':
    case 'failed':
      return t('picker.signIn');
    case 'not_offered':
      return t('picker.notOffered');
    case 'no_models':
      return t('picker.refresh');
    default:
      return t('picker.preparing');
  }
}

function cliSubtitle(cli: CliAgentId, project: ByoProjectState, t: Translate): string {
  const found = project.clis[cli];
  const account = found?.account;
  if (account?.plan) return t('picker.usesPlan', { plan: account.plan });
  if (account?.email || account?.label) return account.email || account.label;
  return cliEntry(cli).account;
}

function MenuCliRows({
  project,
  dark,
  activeCli,
  onSelect,
  onRefresh,
}: {
  project: ByoProjectState;
  dark: boolean;
  activeCli: CliAgentId | null;
  onSelect: (cli: CliAgentId) => void;
  onRefresh: () => void;
}) {
  const { t } = useAdeI18n();
  return (
    <>
      <div className="ade-session-popover-caption-row">
        <span className="ade-session-popover-caption">{t('picker.yourAgents')}</span>
        <button
          type="button"
          className="ade-row-icon-btn"
          title={t('picker.refresh')}
          aria-label={t('picker.refresh')}
          onClick={onRefresh}
        >
          <RefreshCw size={11} className={project.loading ? 'ade-spin' : undefined} />
        </button>
      </div>
      {CLI_CATALOG.map(entry => {
        const readiness = cliReadiness(project, entry.id);
        const active = activeCli === entry.id;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className="ade-session-model-row"
            data-active={active ? 'true' : 'false'}
            data-cli={entry.id}
            disabled={readiness.kind === 'not_offered'}
            onClick={() => onSelect(entry.id)}
          >
            <span className="ade-session-model-mark">
              <CliMark cli={entry.id} dark={dark} />
            </span>
            <div className="ade-session-model-info">
              <span className="ade-session-model-name">{entry.label}</span>
              <span className="ade-session-model-sub">{cliSubtitle(entry.id, project, t)}</span>
            </div>
            {active ? (
              <Check size={14} strokeWidth={2} />
            ) : (
              <span className="ade-byo-status-pill" data-ready={readiness.kind === 'ready' ? 'true' : 'false'}>
                {pillText(readiness, t)}
              </span>
            )}
          </button>
        );
      })}
    </>
  );
}

function MenuHostedRows({
  hostedAgents,
  dark,
  active,
  activeHostedId,
  onSelect,
}: {
  hostedAgents: readonly ProjectAgentConfig[];
  dark: boolean;
  active: boolean;
  activeHostedId: string | null;
  onSelect: (agentId: string | null) => void;
}) {
  const { t } = useAdeI18n();
  const rows: Array<{ id: string | null; name: string; sub: string }> =
    hostedAgents.length > 0
      ? hostedAgents.map(agent => ({ id: agent.id, name: agent.name, sub: agent.model || t('picker.puppyoneAgentSub') }))
      : [{ id: null, name: t('picker.puppyoneAgent'), sub: t('picker.puppyoneAgentSub') }];
  return (
    <>
      {rows.map(row => {
        const isActive = active && (row.id === null || row.id === activeHostedId);
        return (
          <button
            key={row.id ?? 'default'}
            type="button"
            role="menuitem"
            className="ade-session-model-row"
            data-active={isActive ? 'true' : 'false'}
            onClick={() => onSelect(row.id)}
          >
            <span className="ade-session-model-mark">
              <HostedMark dark={dark} size={15} />
            </span>
            <div className="ade-session-model-info">
              <span className="ade-session-model-name">{row.name}</span>
              <span className="ade-session-model-sub">{row.sub}</span>
            </div>
            {isActive && <Check size={14} strokeWidth={2} />}
          </button>
        );
      })}
    </>
  );
}

interface ModelChoice {
  id: string | null;
  label: string;
}

function MenuModelAndEffort({
  models,
  selectedModel,
  efforts,
  effort,
  onSelectModel,
  onSelectEffort,
}: {
  models: readonly ModelChoice[];
  selectedModel: string | null;
  efforts: readonly string[];
  effort: string | null;
  onSelectModel: (model: string | null) => void;
  onSelectEffort: (effort: string) => void;
}) {
  const { t } = useAdeI18n();
  return (
    <>
      <div className="ade-session-popover-caption">{t('picker.model')}</div>
      <div className="ade-session-model-chips">
        {models.map(model => (
          <button
            key={model.id ?? 'auto'}
            type="button"
            className="ade-session-chip-btn"
            data-active={(model.id ?? null) === selectedModel ? 'true' : 'false'}
            onClick={() => onSelectModel(model.id)}
          >
            {model.label}
          </button>
        ))}
      </div>
      {efforts.length > 0 && (
        <>
          <div className="ade-menu-divider" />
          <div className="ade-session-popover-caption">{t('picker.reasoning')}</div>
          <div
            className="ade-reasoning-bar"
            role="group"
            aria-label={t('picker.reasoning')}
            style={{ gridTemplateColumns: `repeat(${efforts.length}, 1fr)` }}
          >
            {efforts.map(value => (
              <button
                key={value}
                type="button"
                className="ade-reasoning-seg"
                aria-pressed={effort === value}
                data-active={effort === value ? 'true' : 'false'}
                onClick={() => onSelectEffort(value)}
              >
                {t(`effort.${value}` as Parameters<Translate>[0])}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** Models and reasoning levels the picker offers for the current Agent. */
export function pickerChoices(opts: {
  providerKind: 'hosted' | 'byo';
  cli: DiscoveredCli | undefined;
  selectedModel: string | null;
  reasoningEffort: string | null;
  autoLabel: string;
}): { models: ModelChoice[]; efforts: readonly string[]; effort: string | null; modelHint: string | null } {
  if (opts.providerKind === 'hosted') {
    return {
      models: [{ id: null, label: opts.autoLabel }, ...HOSTED_MODELS.map(id => ({ id, label: id }))],
      efforts: HOSTED_REASONING_EFFORTS,
      effort: opts.reasoningEffort ?? 'medium',
      modelHint: opts.selectedModel,
    };
  }
  const models = opts.cli?.models ?? [];
  const current = models.find(m => m.id === opts.selectedModel) ?? defaultCliModel(opts.cli);
  const efforts = current?.reasoning ?? [];
  const effort =
    opts.reasoningEffort && (efforts as readonly string[]).includes(opts.reasoningEffort)
      ? opts.reasoningEffort
      : current?.defaultReasoning ?? null;
  return {
    models: [{ id: null, label: opts.autoLabel }, ...models.map(m => ({ id: m.id, label: m.label || m.id }))],
    efforts,
    effort,
    modelHint: current?.label ?? opts.selectedModel,
  };
}

/** What the trigger and menu show for the current pick. */
function sessionMenuView(opts: {
  project: ByoProjectState;
  hostedAgents: readonly ProjectAgentConfig[];
  byo: CliAgentId | null;
  selectedAgentId: string | null;
  selectedModel: string | null;
  reasoningEffort: string | null;
  t: Translate;
}) {
  const { project, hostedAgents, byo, t } = opts;
  const activeHosted = hostedAgents.find(a => a.id === opts.selectedAgentId) ?? hostedAgents[0] ?? null;
  const choices = pickerChoices({
    providerKind: byo ? 'byo' : 'hosted',
    cli: byo ? project.clis[byo] : undefined,
    selectedModel: opts.selectedModel,
    reasoningEffort: opts.reasoningEffort,
    autoLabel: t('picker.auto'),
  });
  if (!byo) {
    return {
      byo,
      activeHosted,
      choices,
      triggerLabel: activeHosted?.name || t('picker.puppyoneAgent'),
      modelHint: choices.modelHint || activeHosted?.model || null,
      showModels: true,
    };
  }
  const ready = cliReadiness(project, byo).kind === 'ready';
  return {
    byo,
    activeHosted,
    choices,
    triggerLabel: cliEntry(byo).label,
    modelHint: ready ? choices.modelHint : null,
    showModels: ready,
  };
}

export function ComposerSessionMenu({
  projectId,
  dark,
  open,
  hostedAgents,
  providerKind,
  selectedAgentId,
  selectedCli,
  selectedModel,
  reasoningEffort,
  onToggle,
  onClose,
  onSelectHosted,
  onSelectCli,
  onSelectModel,
  onSelectReasoningEffort,
}: {
  projectId: string | undefined;
  dark: boolean;
  open: boolean;
  hostedAgents: readonly ProjectAgentConfig[];
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  selectedCli: CliAgentId | null;
  selectedModel: string | null;
  reasoningEffort: string | null;
  onToggle: () => void;
  onClose: () => void;
  onSelectHosted: (agentId: string | null) => void;
  onSelectCli: (cli: CliAgentId) => void;
  onSelectModel: (model: string | null) => void;
  onSelectReasoningEffort: (effort: string) => void;
}) {
  const { t } = useAdeI18n();
  const project = useByoProject(projectId, open || providerKind === 'byo');
  const view = sessionMenuView({
    project,
    hostedAgents,
    byo: providerKind === 'byo' ? selectedCli : null,
    selectedAgentId,
    selectedModel,
    reasoningEffort,
    t,
  });
  const { byo, activeHosted, choices, triggerLabel, modelHint, showModels } = view;

  return (
    <div className="ade-session-menu-anchor">
      <button
        type="button"
        className="ade-session-trigger"
        data-open={open ? 'true' : 'false'}
        onClick={onToggle}
      >
        {byo ? <CliMark cli={byo} dark={dark} size={15} /> : <HostedMark dark={dark} />}
        <span className="ade-session-trigger-label">{triggerLabel}</span>
        {modelHint && <span className="ade-session-trigger-model">{modelHint}</span>}
        <ChevronDown size={12} strokeWidth={2} />
      </button>

      {open && (
        <div className="ade-session-popover ade-session-popover-wide" role="menu">
          <MenuHostedRows
            hostedAgents={hostedAgents}
            dark={dark}
            active={!byo}
            activeHostedId={activeHosted?.id ?? null}
            onSelect={id => {
              onSelectHosted(id);
              onClose();
            }}
          />
          <div className="ade-menu-divider" />
          <MenuCliRows
            project={project}
            dark={dark}
            activeCli={byo}
            onSelect={next => {
              onSelectCli(next);
              if (cliReadiness(project, next).kind !== 'ready') onClose();
            }}
            onRefresh={() => {
              if (projectId) void byoStore.refresh(projectId, { force: true });
            }}
          />
          {showModels && (
            <>
              <div className="ade-menu-divider" />
              <MenuModelAndEffort
                models={choices.models}
                selectedModel={selectedModel}
                efforts={choices.efforts}
                effort={choices.effort}
                onSelectModel={onSelectModel}
                onSelectEffort={onSelectReasoningEffort}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Opens a blank tab inside the click (so the browser doesn't block it) and
 * points it at the sign-in page once the cloud computer hands one back.
 */
function preopenedPage() {
  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  if (win) win.opener = null;
  let used = false;
  return {
    open(url: string) {
      used = true;
      if (win && !win.closed) win.location.href = url;
      else window.open(url, '_blank', 'noopener,noreferrer');
    },
    closeIfUnused() {
      if (!used && win && !win.closed) win.close();
    },
  };
}

export function startCliSignIn(projectId: string, cli: CliAgentId) {
  const page = preopenedPage();
  void byoStore.signIn(projectId, cli, url => page.open(url)).finally(() => page.closeIfUnused());
}

function StripLine({ busy, children }: { busy?: boolean; children: React.ReactNode }) {
  return (
    <div className="ade-byo-strip-line">
      {busy && <AdeSpinner size={11} ariaLabel="" />}
      <span>{children}</span>
    </div>
  );
}

function DeviceCodeBox({ code, url, onCancel }: { code: string; url: string | null; onCancel: () => void }) {
  const { t } = useAdeI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="ade-byo-auth-box">
      <p className="ade-byo-auth-note">{t('byo.status.pasteCode')}</p>
      <div className="ade-byo-code-row">
        <code className="ade-byo-user-code">{code}</code>
        <button
          type="button"
          className="ade-btn ade-btn-secondary"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
        >
          <Copy size={12} />
          <span>{copied ? t('copied') : t('copy')}</span>
        </button>
        {url && (
          <a href={url} target="_blank" rel="noopener noreferrer" className="ade-byo-auth-link">
            <ExternalLink size={12} />
            <span>{t('byo.status.reopen')}</span>
          </a>
        )}
        <span className="ade-byo-strip-spacer" />
        <button type="button" className="ade-btn ade-btn-quiet" onClick={onCancel}>
          {t('cancel')}
        </button>
      </div>
    </div>
  );
}

function RedirectPasteBox({
  url,
  onSubmit,
  onCancel,
}: {
  url: string | null;
  onSubmit: (value: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useAdeI18n();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="ade-byo-auth-box">
      <p className="ade-byo-auth-note">
        {t('byo.status.authorize')} {t('byo.status.pasteRedirect')}
      </p>
      <div className="ade-byo-callback-row">
        <input
          type="text"
          className="ade-collab-email-input"
          aria-label={t('byo.status.pasteRedirectPlaceholder')}
          placeholder={t('byo.status.pasteRedirectPlaceholder')}
          value={value}
          onChange={e => setValue(e.target.value)}
        />
        <button
          type="button"
          className="ade-btn ade-btn-primary"
          disabled={busy || !value.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              await onSubmit(value);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <AdeSpinner size={11} ariaLabel="" /> : null}
          <span>{t('byo.status.finish')}</span>
        </button>
      </div>
      <div className="ade-byo-code-row">
        {url && (
          <a href={url} target="_blank" rel="noopener noreferrer" className="ade-byo-auth-link">
            <ExternalLink size={12} />
            <span>{t('byo.status.reopen')}</span>
          </a>
        )}
        <span className="ade-byo-strip-spacer" />
        <button type="button" className="ade-btn ade-btn-quiet" onClick={onCancel}>
          {t('cancel')}
        </button>
      </div>
    </div>
  );
}

interface StripContext {
  projectId: string;
  cli: CliAgentId;
  project: ByoProjectState;
  params: { agent: string; account: string; computer: string };
  queued: boolean;
  error: string | null;
  t: Translate;
}

function RetryButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="ade-btn ade-btn-secondary" onClick={onClick}>
      <RefreshCw size={12} />
      <span>{label}</span>
    </button>
  );
}

function SignInCard({ ctx, expired }: { ctx: StripContext; expired: boolean }) {
  const { t, params, cli, projectId } = ctx;
  let body = t('byo.firstUseBody', params);
  if (expired) body = t('byo.signedOutBody', params);
  else if (ctx.project.clis[cli]?.installed) body = t('byo.anotherComputerBody', params);
  return (
    <>
      <div className="ade-byo-setup-title">
        <CliMark cli={cli} dark={false} size={14} />
        <span>{expired ? t('byo.signedOutTitle', params) : t('byo.firstUseTitle', params)}</span>
      </div>
      <p className="ade-byo-auth-note">{body}</p>
      <div className="ade-byo-code-row">
        <button type="button" className="ade-btn ade-btn-primary" onClick={() => startCliSignIn(projectId, cli)}>
          <span>{expired ? t('byo.signInAgain', params) : t('byo.signIn', params)}</span>
        </button>
        {ctx.queued && <span className="ade-byo-auth-note">{t('byo.status.thenSend')}</span>}
      </div>
    </>
  );
}

function SigningIn({ ctx, readiness }: { ctx: StripContext; readiness: Extract<CliReadiness, { kind: 'signing_in' }> }) {
  const { t, params, projectId } = ctx;
  const cancel = () => byoStore.cancelSignIn(projectId);
  if (!readiness.url && !readiness.code) return <StripLine busy>{t('byo.status.openingSignIn', params)}</StripLine>;
  if (readiness.mode !== 'device_code') {
    return (
      <RedirectPasteBox
        url={readiness.url}
        onSubmit={value => byoStore.submitCallback(projectId, value)}
        onCancel={cancel}
      />
    );
  }
  if (!readiness.code) return <StripLine busy>{t('byo.status.authorize')}</StripLine>;
  return <DeviceCodeBox code={readiness.code} url={readiness.url} onCancel={cancel} />;
}

function StripBody({ ctx, readiness }: { ctx: StripContext; readiness: CliReadiness }) {
  const { t, params, projectId } = ctx;
  const thenSend = ctx.queued ? ` · ${t('byo.status.thenSend')}` : '';
  switch (readiness.kind) {
    case 'preparing': {
      const key = ctx.project.vmRunning ? 'byo.status.preparing' : 'byo.status.waking';
      return <StripLine busy>{t(key, params) + thenSend}</StripLine>;
    }
    case 'checking_sign_in':
      return <StripLine busy>{t('byo.status.checkingSignIn', params) + thenSend}</StripLine>;
    case 'signing_out':
      return <StripLine busy>{t('byo.status.signingOut', params)}</StripLine>;
    case 'not_offered':
      return <StripLine>{t('byo.status.notOffered', params)}</StripLine>;
    case 'no_models':
      return (
        <div className="ade-byo-strip-row">
          <StripLine>{t('byo.status.noModels', params)}</StripLine>
          <RetryButton label={t('picker.refresh')} onClick={() => void byoStore.refresh(projectId, { force: true })} />
        </div>
      );
    case 'failed':
      return (
        <div className="ade-byo-strip-row">
          <StripLine>{t('byo.status.failed', { ...params, reason: ctx.error ?? readiness.message })}</StripLine>
          <RetryButton
            label={t('retry')}
            onClick={() => {
              byoStore.clearError(projectId);
              void byoStore.refresh(projectId, { force: true });
            }}
          />
        </div>
      );
    case 'needs_sign_in':
      return <SignInCard ctx={ctx} expired={readiness.expired} />;
    case 'signing_in':
      return <SigningIn ctx={ctx} readiness={readiness} />;
    default:
      return null;
  }
}

/**
 * The strip above the composer while the picked CLI isn't ready: what's
 * happening, or the one sign-in step. Nothing once it's ready.
 */
export function ByoStatusStrip({
  projectId,
  cli,
  computerName,
  queued,
  onDismissQueued,
}: {
  projectId: string;
  cli: CliAgentId;
  computerName: string | null;
  queued: boolean;
  onDismissQueued?: () => void;
}) {
  const { t, lang } = useAdeI18n();
  const project = useByoProject(projectId, true);
  const readiness = cliReadiness(project, cli);
  if (readiness.kind === 'ready') return null;
  const entry = cliEntry(cli);
  const ctx: StripContext = {
    projectId,
    cli,
    project,
    queued,
    t,
    error: project.lastError ? byoErrorText(project.lastError, lang) : null,
    params: { agent: entry.label, account: entry.account, computer: computerName?.trim() || t('byo.thisComputer') },
  };
  const dismissable = queued && onDismissQueued && (readiness.kind === 'failed' || readiness.kind === 'not_offered');
  return (
    <div className="ade-byo-setup-card" role="status" data-readiness={readiness.kind}>
      <StripBody ctx={ctx} readiness={readiness} />
      {ctx.error && readiness.kind === 'signing_in' && <div className="ade-boot-error">{ctx.error}</div>}
      {dismissable && (
        <button type="button" className="ade-icon-close-22 ade-byo-strip-close" aria-label={t('close')} onClick={onDismissQueued}>
          <X size={12} />
        </button>
      )}
    </div>
  );
}
